// SPDX-License-Identifier: WTFPL
//! Desktop shell (Tauri 2). Opens the app window; the UI is the v0 interface (ADR-0010) and data tables run
//! on the native Rust engine ([`engine`]: io-csv import and the model column store).
//!
//! Files reach the app from the command line (`Kanakku <file>...`), from Finder (Open With, double-click) and
//! from the Dock: they are queued until the UI has restored the previous session, then opened. Quitting asks
//! the UI to finish its autosave first (bounded wait), so a quick quit-and-reopen restores the session.
//!
//! `KANAKKU_BENCH=1 Kanakku <file.csv>` also prints import and read timings to stdout; `KANAKKU_DIAG=1`
//! forwards page errors to stdout. Both are for measuring/diagnosing the installed app from a terminal.
//!
//! `KANAKKU_TEST_PROFILE=<dir>` runs the app on a separate profile for automated checks: data tables live in
//! `<dir>/tables`, and the page's storage (session, journal, settings) is private to the run and discarded
//! at exit, so the user's session and tables are never seen or changed. Test scripts (`KANAKKU_DIAG_JS`)
//! only run on a test profile.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
// Tauri command signatures take State/AppHandle by value.
#![allow(clippy::needless_pass_by_value)]

mod engine;
mod fileio;
mod files;
mod recent;
mod calc;
mod datatools;
mod shadow;
mod spell;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager, RunEvent, WindowEvent};

static START: OnceLock<Instant> = OnceLock::new();

fn elapsed() -> f64 {
    START.get_or_init(Instant::now).elapsed().as_secs_f64()
}

/// Prints a line from the page (progress, timings) with the time since launch.
#[tauri::command]
fn bench_log(msg: &str) {
    println!("[{:8.1}s] {msg}", elapsed());
}

/// The script that imports the command-line file once the UI is ready, logging timings to stdout.
fn open_script(path: &str) -> String {
    let p = serde_json::to_string(path).unwrap_or_else(|_| "\"\"".into());
    format!(
        r"(async () => {{
  const log = m => window.__TAURI_INTERNALS__.invoke('bench_log', {{ msg: String(m) }});
  while (!(window.OX && OX.app && OX.BigUI && OX.BigUI.importPath)) await new Promise(r => setTimeout(r, 50));
  try {{
    const t0 = performance.now();
    const sh = await OX.BigUI.importPath(OX.app, {p});
    if (!sh) {{ log('import did not finish: ' + ((document.querySelector('.dialog') || {{}}).textContent || '').slice(0, 300)); return; }}
    log('IMPORT DONE: ' + sh.info.rows + ' rows x ' + sh.info.cols.length + ' cols in ' + ((performance.now() - t0) / 1000).toFixed(2) + ' s; columns: ' + sh.info.cols.map(c => c.name + ':' + c.kind).join(', '));
    const n = sh.info.rows, nc = sh.info.cols.length, ms = [];
    for (let i = 0; i < 30; i++) {{ const r = Math.floor(Math.random() * Math.max(1, n - 256)); const a = performance.now(); await sh.t.getRows(r, 256, 0, nc - 1); ms.push(performance.now() - a); }}
    ms.sort((a, b) => a - b);
    log('screen fetch (256 rows x ' + nc + ' cols over IPC, 30 random positions): median ' + ms[15].toFixed(1) + ' ms, max ' + ms[29].toFixed(1) + ' ms');
    const last = await sh.t.getRows(n - 1, 1, 0, nc - 1);
    log('last row: ' + JSON.stringify(last.values[0]));
    const a0 = performance.now(); const ag = await sh.t.aggregate(nc - 3, 0, n - 1);
    log('aggregate over all rows of column ' + (nc - 3) + ': ' + JSON.stringify(ag) + ' in ' + (performance.now() - a0).toFixed(0) + ' ms');
  }} catch (e) {{ log('ERROR: ' + (e && e.stack || e)); }}
}})();"
    )
}

/// The test profile folder (`KANAKKU_TEST_PROFILE`), created if needed.
pub(crate) fn test_profile() -> Option<PathBuf> {
    let p = PathBuf::from(std::env::var_os("KANAKKU_TEST_PROFILE")?);
    (!p.as_os_str().is_empty() && std::fs::create_dir_all(&p).is_ok()).then_some(p)
}

/// Files to open once the UI is ready.
#[derive(Default)]
struct PendingOpens(Mutex<Vec<String>>);

/// Set once the page has loaded: later file-open events go straight to the UI.
static PAGE_READY: AtomicBool = AtomicBool::new(false);
/// Set once quitting has started, so the quit handshake runs once.
static QUITTING: AtomicBool = AtomicBool::new(false);

/// The UI takes the files that arrived before it was ready.
#[tauri::command]
fn take_pending_opens(pending: tauri::State<'_, PendingOpens>) -> Vec<String> {
    pending.0.lock().map(|mut v| std::mem::take(&mut *v)).unwrap_or_default()
}

/// The UI has saved its session: quit now.
#[tauri::command]
fn app_quit_ready(app: AppHandle) {
    app.exit(0);
}

/// Window commands from keyboard shortcuts: `fullscreen` (toggle), `minimize`, `maximize` (toggle with restore).
#[tauri::command]
fn window_control(win: tauri::WebviewWindow, action: &str) -> Result<(), String> {
    let r = match action {
        "fullscreen" => win.is_fullscreen().and_then(|f| win.set_fullscreen(!f)),
        "minimize" => win.minimize(),
        "maximize" => win.is_maximized().and_then(|m| if m { win.unmaximize() } else { win.maximize() }),
        _ => return Err(format!("unknown window action: {action}")),
    };
    r.map_err(|e| e.to_string())
}

/// The macOS menu bar: Tauri's default one, except that ⌘W closes the workbook (as in Excel) rather than the
/// window, which would quit the app. The page handles ⌘W itself when the grid has focus (keymap.ts); the menu
/// item runs the same command when it doesn't. ⇧⌘W closes the window.
#[cfg(target_os = "macos")]
fn app_menu(h: &AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem as P, Submenu};
    let sep = || P::separator(h);
    let app = Submenu::with_items(
        h,
        "Kanakku",
        true,
        &[
            &P::about(h, None, Some(AboutMetadata::default()))?,
            &sep()?,
            &P::services(h, None)?,
            &sep()?,
            &P::hide(h, None)?,
            &P::hide_others(h, None)?,
            &P::show_all(h, None)?,
            &sep()?,
            &P::quit(h, None)?,
        ],
    )?;
    let file = Submenu::with_items(
        h,
        "File",
        true,
        &[
            &MenuItem::with_id(h, "close_workbook", "Close Workbook", true, Some("CmdOrCtrl+W"))?,
            &MenuItem::with_id(h, "close_window", "Close Window", true, Some("CmdOrCtrl+Shift+W"))?,
        ],
    )?;
    let edit = Submenu::with_items(
        h,
        "Edit",
        true,
        &[
            &P::undo(h, None)?,
            &P::redo(h, None)?,
            &sep()?,
            &P::cut(h, None)?,
            &P::copy(h, None)?,
            &P::paste(h, None)?,
            &P::select_all(h, None)?,
        ],
    )?;
    let view = Submenu::with_items(h, "View", true, &[&P::fullscreen(h, None)?])?;
    let window = Submenu::with_items(h, "Window", true, &[&P::minimize(h, None)?, &P::maximize(h, None)?])?;
    Menu::with_items(h, &[&app, &file, &edit, &view, &window])
}

/// Menu commands that act on the page or the window.
#[allow(clippy::needless_pass_by_value)] // the signature Tauri expects
fn menu_event(app: &AppHandle, ev: tauri::menu::MenuEvent) {
    let Some(win) = app.get_webview_window("main") else { return };
    match ev.id().as_ref() {
        "close_workbook" => {
            let _ = win.eval("window.OX && OX.app && OX.app.cmd('new')");
        }
        "close_window" => {
            let _ = win.close();
        }
        _ => {}
    }
}

/// Opens files in the UI, or queues them until it is ready.
fn deliver_paths(app: &AppHandle, paths: Vec<String>) {
    if paths.is_empty() {
        return;
    }
    for p in &paths {
        files::grant(app, std::path::Path::new(p));
    }
    if PAGE_READY.load(Ordering::SeqCst) {
        if let Some(win) = app.get_webview_window("main") {
            let js = serde_json::to_string(&paths).unwrap_or_else(|_| "[]".into());
            let _ = win.eval(format!("window.__kanakkuOpenPaths && window.__kanakkuOpenPaths({js})"));
            let _ = win.set_focus();
            return;
        }
    }
    if let Ok(mut v) = app.state::<PendingOpens>().0.lock() {
        v.extend(paths);
    }
}

/// Asks the UI to save its session, then quits (after at most 4 s even if the UI doesn't answer).
fn begin_quit(app: &AppHandle) {
    if QUITTING.swap(true, Ordering::SeqCst) {
        return;
    }
    let answered = app.get_webview_window("main").is_some_and(|w| {
        w.eval("(window.__kanakkuBeforeQuit ? window.__kanakkuBeforeQuit() : window.__TAURI_INTERNALS__.invoke('app_quit_ready')).catch(() => window.__TAURI_INTERNALS__.invoke('app_quit_ready'))")
            .is_ok()
    });
    if !answered {
        app.exit(0);
        return;
    }
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(4));
        handle.exit(0);
    });
}

/// KANAKKU_DIAG=1: a script that forwards the page's errors and warnings to stdout and runs KANAKKU_DIAG_JS
/// (if set) once the UI is ready. For diagnosing the installed app from a terminal; off by default.
fn diag_script() -> Option<String> {
    std::env::var_os("KANAKKU_DIAG")?;
    // scripts drive the UI: never on the user's own profile
    let extra =
        if test_profile().is_some() { std::env::var("KANAKKU_DIAG_JS").unwrap_or_default() } else { String::new() };
    let diag = format!(
        r"(() => {{
  const log = m => window.__TAURI_INTERNALS__.invoke('bench_log', {{ msg: String(m) }});
  for (const k of ['error', 'warn']) {{ const o = console[k]; console[k] = function () {{ log(k + ': ' + Array.from(arguments).map(a => a instanceof Error ? a.name + ': ' + a.message : (typeof a === 'object' ? JSON.stringify(a) : a)).join(' ')); return o.apply(console, arguments); }}; }}
  window.addEventListener('error', e => log('uncaught: ' + (e.error && e.error.stack || e.message)));
  window.addEventListener('unhandledrejection', e => log('unhandled rejection: ' + (e.reason && e.reason.stack || e.reason)));
  (async () => {{ while (!(window.OX && OX.app)) await new Promise(r => setTimeout(r, 50)); log('ui ready'); (window.__kanakkuLog || []).forEach(m => log('early ' + m)); {extra} }})().catch(e => log('diag script failed: ' + (e && e.stack || e)));
}})();"
    );
    Some(diag)
}

/// Whether a window of this content size (logical pixels), with its title bar and borders, fits the usable part
/// of the main screen (the taskbar or Dock left out). One that doesn't opens maximized, as Excel does, so the sheet
/// tabs and status bar are never under the taskbar: 1400 x 900 is too tall for a 1920 x 1080 screen at 125%.
fn fits_screen(app: &tauri::App, w: f64, h: f64) -> bool {
    app.primary_monitor().ok().flatten().is_none_or(|m| {
        let area = m.work_area().size.to_logical::<f64>(m.scale_factor());
        area.width >= w + 16.0 && area.height >= h + 48.0
    })
}

/// Opens the main window; a test-profile run gets private, throwaway page storage (no session restore,
/// nothing saved) and says so in its title. Its web view also keeps its data in the test profile: on Windows,
/// private mode still uses the app's own WebView2 folder, which one running copy locks, so a test run beside the
/// user's Kanakku (or right after another test run) would otherwise get an empty window or none.
fn open_main_window(app: &tauri::App, core: &str) -> tauri::Result<()> {
    let profile = test_profile();
    let test = profile.is_some();
    let title =
        if test { format!("Kanakku — core {core} — TEST PROFILE") } else { format!("Kanakku — core {core}") };
    let builder = tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::App("index.html".into()))
        .title(title)
        .inner_size(1400.0, 900.0)
        .min_inner_size(720.0, 480.0)
        .center()
        .maximized(!fits_screen(app, 1400.0, 900.0))
        .incognito(test);
    let builder = match profile {
        Some(p) => builder.data_directory(p.join("webview")),
        None => builder,
    };
    builder.build()?;
    Ok(())
}

/// Closing the window quits (after saving the session); files dropped on it open like files from Finder.
fn window_event(win: &tauri::Window, ev: &WindowEvent) {
    match ev {
        WindowEvent::CloseRequested { api, .. } => {
            if !QUITTING.load(Ordering::SeqCst) {
                api.prevent_close();
                begin_quit(win.app_handle());
            }
        }
        WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) => {
            deliver_paths(win.app_handle(), paths.iter().map(|p| p.display().to_string()).collect());
        }
        WindowEvent::Destroyed => {
            if let Some(c) = win.try_state::<calc::Calc>() {
                calc::window_closed(&c, win.label());
            }
        }
        _ => {}
    }
}

/// The general-purpose allocator: much faster than the system one when many threads allocate (formula
/// evaluation creates and frees small values per row).
#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

// long mainly because of the list of commands the UI may call
#[allow(clippy::too_many_lines)]
fn main() {
    let start = elapsed();
    let core = model::version();
    // files named on the command line: each is opened (and so may be read and saved)
    let files_arg: Vec<PathBuf> = std::env::args_os().skip(1).map(PathBuf::from).filter(|p| p.is_file()).collect();
    let opened = Arc::new(AtomicBool::new(false));

    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(engine::Engine::default())
        .manage(PendingOpens::default())
        .manage(files::FileAccess::default())
        .manage(fileio::Prepared::default())
        .manage(shadow::Shadow::default())
        .manage(calc::Calc::default())
        .manage(recent::Recent::default())
        .manage(datatools::DataTools::default())
        .invoke_handler(tauri::generate_handler![
            bench_log,
            shadow::shadow_enabled,
            shadow::shadow_mode,
            shadow::shadow_load,
            shadow::shadow_apply,
            calc::calc_load,
            calc::calc_apply,
            calc::calc_drop,
            calc::calc_query,
            recent::recent_list,
            recent::recent_note,
            recent::recent_open,
            recent::recent_remove,
            recent::recent_clear,
            spell::spell_check,
            spell::spell_add,
            datatools::datatools_ready,
            datatools::datatools,
            take_pending_opens,
            app_quit_ready,
            window_control,
            files::native_pick_file,
            files::native_pick_any,
            files::native_save_dialog,
            files::native_file_size,
            files::native_read_file,
            files::native_write_open,
            files::native_write_chunk,
            files::native_write_close,
            files::native_write_abort,
            fileio::io_open,
            fileio::io_prepare,
            fileio::io_commit,
            fileio::io_discard,
            fileio::io_pick,
            fileio::io_text_head,
            fileio::io_text_load,
            engine::native_import_start,
            engine::native_import_poll,
            engine::native_import_cancel,
            engine::native_sort_start,
            engine::native_formula_start,
            engine::native_filter_needs,
            engine::native_filter_start,
            engine::native_distinct,
            engine::native_display_needs,
            engine::native_find_start,
            engine::native_replace_start,
            engine::native_export_start,
            engine::native_set_cells,
            engine::native_insert_rows,
            engine::native_delete_rows,
            engine::native_add_column,
            engine::native_delete_columns,
            engine::native_list,
            engine::native_info,
            engine::native_rows,
            engine::native_aggregate,
            engine::native_set_column_props,
            engine::native_delete,
        ])
        .setup(move |app| {
            open_main_window(app, core)?;
            Ok(())
        })
        .on_window_event(window_event)
        .on_menu_event(menu_event);
    #[cfg(target_os = "macos")]
    {
        builder = builder.menu(app_menu);
    }

    let mut scripts: Vec<String> = Vec::new();
    if let Some(d) = diag_script() {
        scripts.push(d);
    }

    let mut initial: Vec<String> = Vec::new();
    for (k, path) in files_arg.iter().enumerate() {
        println!("[{start:8.1}s] opening {}", path.display());
        if k == 0 && std::env::var_os("KANAKKU_BENCH").is_some() {
            scripts.push(open_script(&path.display().to_string()));
        } else {
            initial.push(path.display().to_string());
        }
    }
    // one handler: a later on_page_load call would replace an earlier one
    builder = builder.on_page_load(move |webview, payload| {
        if payload.event() == PageLoadEvent::Finished && !opened.swap(true, Ordering::SeqCst) {
            PAGE_READY.store(true, Ordering::SeqCst);
            for s in &scripts {
                let _ = webview.eval(s);
            }
        }
    });

    let app = builder.build(tauri::generate_context!()).expect("failed to start the desktop app");
    for p in &files_arg {
        files::grant(app.handle(), p);
    }
    if let Ok(mut v) = app.state::<PendingOpens>().0.lock() {
        v.extend(initial);
    }
    app.run(|handle, event| match event {
        RunEvent::ExitRequested { api, code, .. } => {
            // user-initiated quit (Cmd+Q, last window closed): save the session first
            if code.is_none() && !QUITTING.load(Ordering::SeqCst) {
                api.prevent_exit();
                begin_quit(handle);
            }
        }
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        RunEvent::Opened { urls } => {
            let paths = urls.iter().filter_map(|u| u.to_file_path().ok()).map(|p| p.display().to_string()).collect();
            deliver_paths(handle, paths);
        }
        _ => {}
    });
}
