// SPDX-License-Identifier: MIT OR Apache-2.0
//! Desktop shell (Tauri 2). Opens the app window; the UI is the v0 interface (ADR-0010) and data tables run
//! on the native Rust engine ([`engine`]: io-csv import and the model column store).
//!
//! `Kanakku <file.csv>` imports that file as a data table on launch, and prints timings to stdout (import
//! time and screen-read latency over IPC), so the release app can be measured from a script.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod engine;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Instant;

use tauri::webview::PageLoadEvent;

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

fn main() {
    let start = elapsed();
    let core = model::version();
    let file: Option<PathBuf> = std::env::args_os().nth(1).map(PathBuf::from).filter(|p| p.is_file());
    let opened = Arc::new(AtomicBool::new(false));

    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(engine::Engine::default())
        .invoke_handler(tauri::generate_handler![
            bench_log,
            engine::native_pick_file,
            engine::native_pick_any,
            engine::native_file_size,
            engine::native_read_file,
            engine::native_import_start,
            engine::native_import_poll,
            engine::native_import_cancel,
            engine::native_list,
            engine::native_info,
            engine::native_rows,
            engine::native_aggregate,
            engine::native_set_column_props,
            engine::native_delete,
        ])
        .setup(move |app| {
            use tauri::Manager;
            if let Some(win) = app.get_webview_window("main") {
                win.set_title(&format!("Kanakku — core {core}"))?;
            }
            Ok(())
        });

    if let Some(path) = file {
        let script = open_script(&path.display().to_string());
        println!("[{start:8.1}s] opening {}", path.display());
        builder = builder.on_page_load(move |webview, payload| {
            if payload.event() == PageLoadEvent::Finished && !opened.swap(true, Ordering::SeqCst) {
                bench_log("page loaded; starting import");
                let _ = webview.eval(&script);
            }
        });
    }

    builder.run(tauri::generate_context!()).expect("failed to start the desktop app");
}
