// SPDX-License-Identifier: MIT OR Apache-2.0
//! Desktop shell (Tauri 2). Opens the app window; the UI is the v0 interface (ADR-0010), the Rust core is
//! linked natively (its version is shown in the window title until the EngineClient bridge lands).
//!
//! `desktop <file.csv>` opens that file as a data table on launch. The file is streamed to the page through
//! the `instinctfile` scheme in ranges (`?off=&len=`), so files of any size are read from disk in place.
//! Only the file named on the command line is served. Progress and timings are printed to stdout.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Instant;

use tauri::http::{Response, StatusCode};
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

/// Reads `len` bytes at `off` from the served file.
fn read_range(path: &PathBuf, query: &str) -> Result<Vec<u8>, String> {
    let mut off = 0u64;
    let mut len = 0u64;
    for kv in query.split('&') {
        match kv.split_once('=') {
            Some(("off", v)) => off = v.parse().map_err(|_| "bad off")?,
            Some(("len", v)) => len = v.parse().map_err(|_| "bad len")?,
            _ => {}
        }
    }
    if len > 64 * 1024 * 1024 {
        return Err("range too large".into());
    }
    let mut f = File::open(path).map_err(|e| e.to_string())?;
    let size = f.metadata().map_err(|e| e.to_string())?.len();
    let len = len.min(size.saturating_sub(off));
    f.seek(SeekFrom::Start(off)).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; usize::try_from(len).map_err(|e| e.to_string())?];
    f.read_exact(&mut buf).map_err(|e| e.to_string())?;
    Ok(buf)
}

fn respond(status: StatusCode, body: Vec<u8>) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header("Access-Control-Allow-Origin", "*")
        .header("Content-Type", "application/octet-stream")
        .body(body)
        .unwrap_or_default()
}

/// The script that imports the command-line file once the UI is ready, logging progress to stdout.
fn open_script(url: &str, size: u64, name: &str) -> String {
    let src = serde_json::json!({ "url": url, "size": size, "name": name });
    format!(
        r"(async () => {{
  const log = m => window.__TAURI_INTERNALS__.invoke('bench_log', {{ msg: String(m) }});
  while (!(window.OX && OX.app && OX.BigUI)) await new Promise(r => setTimeout(r, 50));
  try {{
    const store = await OX.BigUI.store();
    log('storage backend: ' + store.backend);
    const t0 = performance.now();
    const iv = setInterval(() => {{ const l = document.querySelector('.progress-label'); log('importing: ' + (l ? l.textContent : '-')); }}, 5000);
    const sh = await OX.BigUI.importCSV(OX.app, {src});
    clearInterval(iv);
    if (!sh) {{ log('import did not finish: ' + ((document.querySelector('.dialog') || {{}}).textContent || '').slice(0, 300)); return; }}
    log('IMPORT DONE: ' + sh.info.rows + ' rows x ' + sh.info.cols.length + ' cols in ' + ((performance.now() - t0) / 1000).toFixed(1) + ' s');
    const n = sh.info.rows, nc = sh.info.cols.length, ms = [];
    for (let i = 0; i < 30; i++) {{ const r = Math.floor(Math.random() * Math.max(1, n - 50)); const a = performance.now(); await sh.t.getRows(r, 50, 0, nc - 1); ms.push(performance.now() - a); }}
    ms.sort((a, b) => a - b);
    log('screen fetch (50 rows x ' + nc + ' cols, 30 random positions): median ' + ms[15].toFixed(1) + ' ms, max ' + ms[29].toFixed(1) + ' ms');
  }} catch (e) {{ log('ERROR: ' + (e && e.stack || e)); }}
}})();"
    )
}

fn main() {
    let start = elapsed();
    let core = model::version();
    let file: Option<PathBuf> = std::env::args_os().nth(1).map(PathBuf::from).filter(|p| p.is_file());
    let served = Arc::new(file.clone());
    let opened = Arc::new(AtomicBool::new(false));

    let mut builder = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![bench_log])
        .register_asynchronous_uri_scheme_protocol("instinctfile", move |_ctx, request, responder| {
            let served = Arc::clone(&served);
            std::thread::spawn(move || {
                let res = match served.as_ref() {
                    Some(path) if request.uri().path() == "/f1" => {
                        match read_range(path, request.uri().query().unwrap_or("")) {
                            Ok(body) => respond(StatusCode::OK, body),
                            Err(e) => respond(StatusCode::BAD_REQUEST, e.into_bytes()),
                        }
                    }
                    _ => respond(StatusCode::NOT_FOUND, Vec::new()),
                };
                responder.respond(res);
            });
        })
        .setup(move |app| {
            use tauri::Manager;
            if let Some(win) = app.get_webview_window("main") {
                win.set_title(&format!("Instinct (preview) — core {core}"))?;
            }
            Ok(())
        });

    if let Some(path) = file {
        let size = path.metadata().map_or(0, |m| m.len());
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let url = if cfg!(windows) { "http://instinctfile.localhost/f1" } else { "instinctfile://localhost/f1" };
        let script = open_script(url, size, &name);
        println!("[{start:8.1}s] opening {} ({} MB)", path.display(), size / 1_000_000);
        builder = builder.on_page_load(move |webview, payload| {
            if payload.event() == PageLoadEvent::Finished && !opened.swap(true, Ordering::SeqCst) {
                bench_log("page loaded; starting import");
                let _ = webview.eval(&script);
            }
        });
    }

    builder.run(tauri::generate_context!()).expect("failed to start the desktop app");
}
