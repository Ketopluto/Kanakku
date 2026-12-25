// SPDX-License-Identifier: WTFPL
//! Desktop shell (Tauri 2). Opens the app window; the UI is the v0 interface (ADR-0010) and data tables run
//! on the native Rust engine ([`engine`]: io-csv import and the model column store).
//!
//! Each workbook has a window of its own, as in Excel ([`books`]). Files reach the app from the command line
//! (`Kanakku <file>...`), from Explorer or Finder (Open With, double-click), from the Dock and from a second start
//! of the app, which hands them to the running one and ends: they are queued until the UI has restored the
//! previous session, then opened. Quitting asks every window to finish its autosave first (bounded wait), so a
//! quick quit-and-reopen brings every window back.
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

mod books;
mod engine;
mod fileio;
mod files;
mod recent;
mod release;
mod calc;
mod datatools;
mod shadow;
mod spell;
mod update;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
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

/// Set when this start follows a restart for an update: `{from, to}` (see update.rs).
pub(crate) static AFTER_UPDATE: OnceLock<serde_json::Value> = OnceLock::new();
/// Set while quitting, so the quit handshake runs once.
pub(crate) static QUITTING: AtomicBool = AtomicBool::new(false);
/// Counts quits begun, so the fallback timer of a quit that was called off (a restart for an update that failed)
/// doesn't end a later session.
static QUIT_SEQ: AtomicU64 = AtomicU64::new(0);
/// Set once the app is ending (exit or restart), so it ends once.
static QUIT_DONE: AtomicBool = AtomicBool::new(false);
/// Set by Restart now: once every window has saved its session, the update is installed and the app opens again.
static RESTART: AtomicBool = AtomicBool::new(false);

/// A window's UI has saved its session for quitting: once every window has, the app quits.
#[tauri::command]
fn app_quit_ready(app: AppHandle, webview: tauri::Webview) {
    if QUITTING.load(Ordering::SeqCst) && app.state::<books::Books>().quit_answered(webview.label()) {
        quit_now(&app);
    }
}

/// Restart now (update.rs): every window saves its session as for quitting, then the update is installed and the
/// app opens again with them.
pub(crate) fn restart_for_update(app: &AppHandle) {
    RESTART.store(true, Ordering::SeqCst);
    begin_quit(app);
}

/// Quits, installing a downloaded update first if one is waiting (so the new version opens next time); or, after
/// Restart now, installs it and opens again. If that fails the app keeps running and the windows say why.
fn quit_now(app: &AppHandle) {
    if QUIT_DONE.swap(true, Ordering::SeqCst) {
        return;
    }
    if RESTART.swap(false, Ordering::SeqCst) {
        // returns only if the update could not be installed
        let msg = update::restart(app);
        QUITTING.store(false, Ordering::SeqCst);
        QUIT_DONE.store(false, Ordering::SeqCst);
        let js = serde_json::to_string(&msg).unwrap_or_else(|_| "\"\"".into());
        for w in app.webview_windows().values() {
            let _ = w.eval(format!("window.__kanakkuUpdateFailed && window.__kanakkuUpdateFailed({js})"));
        }
        return;
    }
    update::install_on_quit(app);
    app.exit(0);
}

/// Lets a new start of the app run as the only one (before a restart for an update).
pub(crate) fn release_single_instance(app: &AppHandle) {
    #[cfg(any(windows, target_os = "linux"))]
    tauri_plugin_single_instance::destroy(app);
    #[cfg(not(any(windows, target_os = "linux")))]
    let _ = app;
}

/// Window commands from keyboard shortcuts: `fullscreen` (toggle), `minimize`, `maximize` (toggle with restore),
/// `next` and `previous` (the other workbook windows, in the order they were opened).
#[tauri::command]
fn window_control(win: tauri::WebviewWindow, action: &str) -> Result<(), String> {
    let r = match action {
        "fullscreen" => win.is_fullscreen().and_then(|f| win.set_fullscreen(!f)),
        "minimize" => win.minimize(),
        "maximize" => win.is_maximized().and_then(|m| if m { win.unmaximize() } else { win.maximize() }),
        "next" | "previous" => {
            books::show_neighbour(&win, action == "next");
            Ok(())
        }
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

/// Menu commands that act on the page or the window in front.
#[allow(clippy::needless_pass_by_value)] // the signature Tauri expects
fn menu_event(app: &AppHandle, ev: tauri::menu::MenuEvent) {
    let Some(win) = books::front(app) else { return };
    match ev.id().as_ref() {
        "close_workbook" => {
            let _ = win.eval("window.OX && OX.app && OX.app.cmd('closeWorkbook')");
        }
        "close_window" => {
            let _ = win.close();
        }
        _ => {}
    }
}

/// Asks every window's UI to save its session, then quits (after at most 4 s even if a UI doesn't answer).
fn begin_quit(app: &AppHandle) {
    if QUITTING.swap(true, Ordering::SeqCst) {
        return;
    }
    let seq = QUIT_SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    let wins = app.webview_windows();
    let books = app.state::<books::Books>();
    books.quit_asked(wins.keys().cloned().collect());
    let mut left = !wins.is_empty();
    for (label, w) in &wins {
        let asked = w
            .eval("(window.__kanakkuBeforeQuit ? window.__kanakkuBeforeQuit() : window.__TAURI_INTERNALS__.invoke('app_quit_ready')).catch(() => window.__TAURI_INTERNALS__.invoke('app_quit_ready'))")
            .is_ok();
        if !asked && books.quit_answered(label) {
            left = false;
        }
    }
    if !left {
        quit_now(app);
        return;
    }
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(4));
        if QUITTING.load(Ordering::SeqCst) && QUIT_SEQ.load(Ordering::SeqCst) == seq {
            quit_now(&handle);
        }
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

/// Closing the last window quits (after saving the session); closing one of several closes its workbook, after
/// the page has asked to save unsaved changes. Files dropped on a window open like files from Explorer.
fn window_event(win: &tauri::Window, ev: &WindowEvent) {
    let app = win.app_handle();
    match ev {
        WindowEvent::CloseRequested { api, .. } => {
            if QUITTING.load(Ordering::SeqCst) {
                return;
            }
            api.prevent_close();
            if app.webview_windows().len() <= 1 {
                begin_quit(app);
                return;
            }
            let asked = app.get_webview_window(win.label()).is_some_and(|w| {
                w.eval("window.__kanakkuBeforeClose ? window.__kanakkuBeforeClose() : window.__TAURI_INTERNALS__.invoke('window_close_ready')")
                    .is_ok()
            });
            if !asked {
                let _ = win.destroy();
            }
        }
        WindowEvent::Focused(true) => app.state::<books::Books>().focused(win.label()),
        WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) => {
            books::deliver(app, paths.iter().map(|p| p.display().to_string()).collect(), Some(win.label()));
        }
        WindowEvent::Destroyed => {
            if let Some(c) = win.try_state::<calc::Calc>() {
                calc::window_closed(&c, win.label());
            }
            if let Some(d) = win.try_state::<datatools::DataTools>() {
                datatools::window_closed(&d, win.label());
            }
            if let Some(f) = win.try_state::<fileio::Prepared>() {
                fileio::window_closed(&f, win.label());
            }
            // quitting waited for this window only
            if app.state::<books::Books>().forget(win.label()) && QUITTING.load(Ordering::SeqCst) {
                quit_now(app);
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
    println!("[{start:8.1}s] Kanakku, core {}", model::version());
    // files named on the command line: each is opened (and so may be read and saved)
    let files_arg: Vec<PathBuf> = std::env::args_os().skip(1).map(PathBuf::from).filter(|p| p.is_file()).collect();
    let opened = Arc::new(AtomicBool::new(false));

    let mut builder = tauri::Builder::default();
    // one copy runs: a second start hands its files to this one and ends (a test-profile run is apart from the
    // user's Kanakku, and from other test runs)
    #[cfg(any(windows, target_os = "linux"))]
    if test_profile().is_none() {
        builder = builder.plugin(tauri_plugin_single_instance::init(books::second_start));
    }
    builder = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(update::Pending::default())
        .manage(engine::Engine::default())
        .manage(books::Books::default())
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
            books::take_pending_opens,
            books::window_start,
            books::window_open,
            books::window_file,
            books::window_show_file,
            books::window_title,
            books::window_count,
            books::window_close_ready,
            books::book_number,
            update::update_pending,
            update::update_restart,
            update::update_later,
            update::update_download,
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
            if let Some(m) = update::take_marker(app.handle()) {
                let _ = AFTER_UPDATE.set(m);
            }
            // the first window brings back the last run's windows (persistence.js)
            app.state::<books::Books>().set_start("main", serde_json::json!({ "restore": "all", "book": 1 }));
            books::build(app.handle(), "main", None, true, true)?;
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
        if payload.event() != PageLoadEvent::Finished {
            return;
        }
        webview.app_handle().state::<books::Books>().page_loaded(webview.label());
        if webview.label() == "main" && !opened.swap(true, Ordering::SeqCst) {
            update::start(webview.app_handle());
            for s in &scripts {
                let _ = webview.eval(s);
            }
        }
    });

    let app = builder.build(tauri::generate_context!()).expect("failed to start the desktop app");
    for p in &files_arg {
        files::grant(app.handle(), p);
    }
    // after a restart for an update the installer passes the first start's arguments again: the restored
    // session already holds what they opened
    if AFTER_UPDATE.get().is_some() {
        initial.clear();
    }
    app.state::<books::Books>().queue("main", initial);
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
            books::deliver(handle, paths, None);
        }
        _ => {}
    });
}
