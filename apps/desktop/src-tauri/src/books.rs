// SPDX-License-Identifier: WTFPL
//! Workbook windows. As in Excel, each workbook has a window of its own: File › New and Ctrl+N open a new one, and
//! a file opened while a workbook is showing (File › Open, Open Recent, dropped on a window, from Explorer or
//! Finder, or a second start of the app) opens in a new window too. Only an untouched blank workbook is replaced
//! by the file, and a file that is open already brings its window to the front (the page decides: native.js).
//! One copy of the app runs: a second start hands its files to this one and ends (main.rs).
//!
//! Each window's page keeps its own autosave session (persistence.js). Quitting keeps them all, and the next
//! start brings every window back: the first window restores the latest session and asks for a window for each
//! of the others (`window_open` with `restore`). Closing one of several windows closes its workbook: the page
//! asks to save unsaved changes first, then drops its session and lets the window go (`window_close_ready`).

// Tauri command signatures take State/AppHandle by value.
#![allow(clippy::needless_pass_by_value)]

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;

use serde_json::{json, Value};
use tauri::{AppHandle, Manager, State, WebviewWindow};

/// The default size of a first window, in logical pixels.
const WIDTH: f64 = 1400.0;
const HEIGHT: f64 = 900.0;
/// How far each new window sits from the one it was opened from.
const STEP: f64 = 26.0;

/// What the shell knows about the windows.
#[derive(Default)]
pub struct Books(Mutex<Inner>);

#[derive(Default)]
struct Inner {
    /// How each window's page starts (`window_start`). Taken by the page's first start, so a reload starts plain.
    start: HashMap<String, Value>,
    /// Files waiting for a window's page to load.
    pending: HashMap<String, Vec<String>>,
    /// Windows whose page has loaded: files go straight to them.
    ready: HashSet<String>,
    /// The file each window shows (as [`key`] gives it).
    files: HashMap<String, PathBuf>,
    /// The window last in front.
    front: Option<String>,
    /// While quitting: the windows asked to save their session that haven't answered yet.
    quitting: HashSet<String>,
}

/// Labels of the windows after the first ("main"): book-2, book-3, …
static NEXT_WINDOW: AtomicU32 = AtomicU32::new(2);
/// Numbers of new blank workbooks: the first window's is Book1, then Book2, Book3, …
static NEXT_BOOK: AtomicU32 = AtomicU32::new(2);

impl Books {
    fn with<T>(&self, f: impl FnOnce(&mut Inner) -> T) -> Option<T> {
        self.0.lock().ok().map(|mut g| f(&mut g))
    }

    /// How the page of the window `label` starts (see [`window_start`]).
    pub fn set_start(&self, label: &str, start: Value) {
        self.with(|b| b.start.insert(label.to_string(), start));
    }

    /// Files for the page of `label` once it has loaded.
    pub fn queue(&self, label: &str, paths: Vec<String>) {
        if !paths.is_empty() {
            self.with(|b| b.pending.entry(label.to_string()).or_default().extend(paths));
        }
    }

    pub fn page_loaded(&self, label: &str) {
        self.with(|b| b.ready.insert(label.to_string()));
    }

    pub fn focused(&self, label: &str) {
        self.with(|b| b.front = Some(label.to_string()));
    }

    /// A window was closed: forgets it. True when quitting waited only for that window.
    pub fn forget(&self, label: &str) -> bool {
        self.with(|b| {
            b.start.remove(label);
            b.pending.remove(label);
            b.ready.remove(label);
            b.files.remove(label);
            if b.front.as_deref() == Some(label) {
                b.front = None;
            }
            b.quitting.remove(label) && b.quitting.is_empty()
        })
        .unwrap_or(false)
    }

    /// Quitting: every window in `labels` is asked to save its session.
    pub fn quit_asked(&self, labels: HashSet<String>) {
        self.with(|b| b.quitting = labels);
    }

    /// The window `label` saved its session (or couldn't be asked). True when no window is left to wait for.
    pub fn quit_answered(&self, label: &str) -> bool {
        self.with(|b| {
            b.quitting.remove(label);
            b.quitting.is_empty()
        })
        .unwrap_or(true)
    }
}

/// A path as compared between windows: the file itself (links resolved), and on Windows without regard to case.
fn key(p: &str) -> PathBuf {
    let p = Path::new(p);
    let c = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    if cfg!(windows) {
        PathBuf::from(c.to_string_lossy().to_lowercase())
    } else {
        c
    }
}

/// The window in front, or the one last in front, or any.
pub fn front(app: &AppHandle) -> Option<WebviewWindow> {
    let last = app.state::<Books>().with(|b| b.front.clone()).flatten();
    last.and_then(|l| app.get_webview_window(&l)).or_else(|| app.webview_windows().into_values().next())
}

/// A window's place in the order the windows were opened: main, book-2, book-3, …
fn opened(label: &str) -> u32 {
    label.strip_prefix("book-").and_then(|n| n.parse().ok()).unwrap_or(1)
}

/// The label after `from` (or before it) in the order the windows were opened, going round at the ends; none
/// when `from` is the only one.
fn neighbour(mut labels: Vec<String>, from: &str, next: bool) -> Option<String> {
    labels.sort_by_key(|l| opened(l));
    let n = labels.len();
    let i = labels.iter().position(|l| l == from)?;
    let to = if next { i + 1 } else { i + n - 1 } % n;
    (to != i).then(|| labels.swap_remove(to))
}

/// Ctrl+F6 and Ctrl+Shift+F6: brings the next or previous workbook window to the front.
pub fn show_neighbour(from: &WebviewWindow, next: bool) {
    let wins = from.app_handle().webview_windows();
    let to = neighbour(wins.keys().cloned().collect(), from.label(), next);
    if let Some(w) = to.and_then(|l| wins.get(&l)) {
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// Where a new window goes: a step down and to the right of `from` (back to the top left of the screen when it
/// would leave it), as large as `from` and maximized when `from` is.
struct Spot {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

fn spot_after(from: &WebviewWindow) -> Option<Spot> {
    let scale = from.scale_factor().ok()?;
    let pos = from.outer_position().ok()?.to_logical::<f64>(scale);
    let size = from.inner_size().ok()?.to_logical::<f64>(scale);
    let (mut x, mut y) = (pos.x + STEP, pos.y + STEP);
    if let Some(m) = from.current_monitor().ok().flatten() {
        let s = m.scale_factor();
        let origin = m.work_area().position.to_logical::<f64>(s);
        let area = m.work_area().size.to_logical::<f64>(s);
        // the title bar and borders take about 16 x 48 logical pixels beyond the content
        if x + size.width + 16.0 > origin.x + area.width || y + size.height + 48.0 > origin.y + area.height {
            x = origin.x;
            y = origin.y;
        }
    }
    Some(Spot { x, y, w: size.width, h: size.height })
}

/// Whether a window of this content size (logical pixels), with its title bar and borders, fits the usable part
/// of the main screen (the taskbar or Dock left out). One that doesn't opens maximized, as Excel does, so the sheet
/// tabs and status bar are never under the taskbar: 1400 x 900 is too tall for a 1920 x 1080 screen at 125%.
fn fits_screen(app: &AppHandle, w: f64, h: f64) -> bool {
    app.primary_monitor().ok().flatten().is_none_or(|m| {
        let area = m.work_area().size.to_logical::<f64>(m.scale_factor());
        area.width >= w + 16.0 && area.height >= h + 48.0
    })
}

/// Makes a workbook window: the first one (`from` none) centred, the others placed after `from`. A test-profile
/// run gets private, throwaway page storage (no session restore, nothing saved) and says so in its titles. Its
/// web view also keeps its data in the test profile: on Windows, private mode still uses the app's own WebView2
/// folder, which one running copy locks, so a test run beside the user's Kanakku (or right after another test
/// run) would otherwise get an empty window or none. `after_update`: the page restores its session without asking,
/// as after a restart for an update (persistence.js).
pub fn build(
    app: &AppHandle,
    label: &str,
    from: Option<&WebviewWindow>,
    focus: bool,
    after_update: bool,
) -> tauri::Result<WebviewWindow> {
    let profile = crate::test_profile();
    let title = if profile.is_some() { "Kanakku — TEST PROFILE" } else { "Kanakku" };
    let mut b = tauri::WebviewWindowBuilder::new(app, label, tauri::WebviewUrl::App("index.html".into()))
        .title(title)
        .min_inner_size(720.0, 480.0)
        .focused(focus)
        .incognito(profile.is_some());
    let maximized = from.is_some_and(|w| w.is_maximized().unwrap_or(false));
    b = match from.filter(|_| !maximized).and_then(spot_after) {
        Some(s) => b.inner_size(s.w, s.h).position(s.x, s.y),
        None => b.inner_size(WIDTH, HEIGHT).center().maximized(maximized || !fits_screen(app, WIDTH, HEIGHT)),
    };
    if let Some(p) = profile {
        b = b.data_directory(p.join("webview"));
    }
    if after_update {
        if let Some(m) = crate::AFTER_UPDATE.get() {
            b = b.initialization_script(format!("window.__kanakkuAfterUpdate = {m};"));
        }
    }
    b.build()
}

/// Opens a workbook window after `from`: with `paths`, those files (already granted: the user chose them); with
/// `restore`, the autosave session of a window of the last run, behind the window in front; else a new blank
/// workbook.
pub fn open(
    app: &AppHandle,
    from: Option<&WebviewWindow>,
    paths: Vec<String>,
    restore: Option<String>,
) -> tauri::Result<WebviewWindow> {
    let label = format!("book-{}", NEXT_WINDOW.fetch_add(1, Ordering::SeqCst));
    let books = app.state::<Books>();
    let start = match &restore {
        Some(sid) => json!({ "restore": sid }),
        None if paths.is_empty() => json!({ "book": NEXT_BOOK.fetch_add(1, Ordering::SeqCst) }),
        None => json!({}),
    };
    books.set_start(&label, start);
    books.queue(&label, paths);
    let restoring = restore.is_some();
    build(app, &label, from, !restoring, restoring)
}

/// Files from outside: Explorer or Finder, a second start of the app, the command line, or dropped on the window
/// `to`. They go to the page of `to` (else of the window in front), which opens each where it belongs.
pub fn deliver(app: &AppHandle, paths: Vec<String>, to: Option<&str>) {
    if paths.is_empty() {
        return;
    }
    for p in &paths {
        crate::files::grant(app, Path::new(p));
    }
    let books = app.state::<Books>();
    let win = to.and_then(|l| app.get_webview_window(l)).or_else(|| front(app));
    let Some(win) = win else {
        books.queue("main", paths);
        return;
    };
    if books.with(|b| b.ready.contains(win.label())).unwrap_or(false) {
        let js = serde_json::to_string(&paths).unwrap_or_else(|_| "[]".into());
        let _ = win.eval(format!("window.__kanakkuOpenPaths && window.__kanakkuOpenPaths({js})"));
        let _ = win.unminimize();
        let _ = win.set_focus();
    } else {
        books.queue(win.label(), paths);
    }
}

/// The app was started again while running (Windows, Linux): its files open here, as from Explorer. Started
/// with none, it opens a new blank workbook, as Excel does.
pub fn second_start(app: &AppHandle, args: Vec<String>, cwd: String) {
    let paths: Vec<String> = args
        .iter()
        .skip(1)
        .map(|a| Path::new(&cwd).join(a))
        .filter(|p| p.is_file())
        .map(|p| p.display().to_string())
        .collect();
    if !paths.is_empty() {
        deliver(app, paths, None);
        return;
    }
    // a window made on the event loop's own thread waits for that thread: it deadlocks on Windows
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let from = front(&app);
        if let Err(e) = open(&app, from.as_ref(), Vec::new(), None) {
            eprintln!("new window: {e}");
        }
    });
}

/// How this window's page starts, once: `{restore: "all", book: 1}` for the first window (bring back the last
/// run's windows), `{restore: sid}` for a window opened for one of them, `{book: n}` for a new blank workbook
/// (Book<n>), `{}` for a window opened for files, and for any reload.
#[tauri::command]
pub fn window_start(webview: tauri::Webview, books: State<'_, Books>) -> Value {
    books.with(|b| b.start.remove(webview.label())).flatten().unwrap_or_else(|| json!({}))
}

/// Opens a workbook window after this one (see [`open`]). `paths` must be files the user chose (open dialog,
/// drop, Explorer): a window opened for them reads them through the same checks as this one. Async, because a
/// window can't be made from a synchronous command on Windows.
#[tauri::command]
pub async fn window_open(
    app: AppHandle,
    webview: tauri::Webview,
    paths: Option<Vec<String>>,
    restore: Option<String>,
) -> Result<(), String> {
    let from = app.get_webview_window(webview.label());
    open(&app, from.as_ref(), paths.unwrap_or_default(), restore).map(|_| ()).map_err(|e| e.to_string())
}

/// The files that reached this window before its page was ready.
#[tauri::command]
pub fn take_pending_opens(webview: tauri::Webview, books: State<'_, Books>) -> Vec<String> {
    books.with(|b| b.pending.remove(webview.label())).flatten().unwrap_or_default()
}

/// The file this window shows (none: a new workbook, or one not saved to a file), so opening it again brings
/// this window to the front.
#[tauri::command]
pub fn window_file(webview: tauri::Webview, books: State<'_, Books>, path: Option<String>) {
    let label = webview.label().to_string();
    books.with(|b| match path {
        Some(p) => {
            b.files.insert(label, key(&p));
        }
        None => {
            b.files.remove(&label);
        }
    });
}

/// Brings the window that shows `path` to the front: false if no window does.
#[tauri::command]
pub fn window_show_file(app: AppHandle, books: State<'_, Books>, path: String) -> bool {
    let k = key(&path);
    let label = books.with(|b| b.files.iter().find(|(_, f)| **f == k).map(|(l, _)| l.clone())).flatten();
    let Some(win) = label.and_then(|l| app.get_webview_window(&l)) else { return false };
    let _ = win.unminimize();
    let _ = win.show();
    let _ = win.set_focus();
    true
}

/// The window's title: the page's (the workbook's name), and on a test profile a note saying so.
#[tauri::command]
pub fn window_title(window: tauri::Window, title: String) -> Result<(), String> {
    let t = if crate::test_profile().is_some() { format!("{title} — TEST PROFILE") } else { title };
    window.set_title(&t).map_err(|e| e.to_string())
}

/// How many workbook windows are open.
#[tauri::command]
pub fn window_count(app: AppHandle) -> usize {
    app.webview_windows().len()
}

/// The number for the next new blank workbook (Book<n>).
#[tauri::command]
pub fn book_number() -> u32 {
    NEXT_BOOK.fetch_add(1, Ordering::SeqCst)
}

/// The page has closed its workbook (saved, or the user chose not to, or nothing to save) and dropped its session:
/// the window goes.
#[tauri::command]
pub fn window_close_ready(window: tauri::Window) -> Result<(), String> {
    window.destroy().map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::neighbour;

    #[test]
    fn windows_go_round_in_the_order_opened() {
        let all = || ["book-10", "main", "book-2"].map(String::from).to_vec();
        assert_eq!(neighbour(all(), "main", true).as_deref(), Some("book-2"));
        assert_eq!(neighbour(all(), "book-2", true).as_deref(), Some("book-10"));
        assert_eq!(neighbour(all(), "book-10", true).as_deref(), Some("main"));
        assert_eq!(neighbour(all(), "main", false).as_deref(), Some("book-10"));
        assert_eq!(neighbour(vec!["main".into()], "main", true), None);
    }
}
