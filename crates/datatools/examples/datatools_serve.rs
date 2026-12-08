// SPDX-License-Identifier: MIT OR Apache-2.0
//! Serves the data tools engines on stdin/stdout, one JSON request per line (`{"cmd", "args"}`) and one
//! JSON answer per line (`{"ok": result}` or `{"err": text}`): the Rust side of the differential tests
//! (`legacy/tests/tools/datatools_diff.js`), which calls it as the page calls the desktop backend.
//! `--time` adds the milliseconds each request took (`"ms"`).

use std::io::{BufRead, Write};

use serde_json::{json, Value as J};

// the app's allocator (apps/desktop/src-tauri/src/main.rs)
#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

fn main() {
    let time = std::env::args().any(|a| a == "--time");
    let mut store = datatools::api::Store::default();
    let stdin = std::io::stdin();
    let mut out = std::io::BufWriter::new(std::io::stdout());
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        // as the app answers: the request decoded, the answer as text (api::call_text)
        let t0 = std::time::Instant::now();
        let answer = match serde_json::from_str::<J>(&line) {
            Ok(req) => datatools::api::call_text(&mut store, req["cmd"].as_str().unwrap_or(""), &req["args"]),
            Err(e) => Err(format!("bad request: {e}")),
        };
        let ms = if time { format!(",\"ms\":{}", t0.elapsed().as_secs_f64() * 1000.0) } else { String::new() };
        let _ = match answer {
            Ok(text) => writeln!(out, "{{\"ok\":{text}{ms}}}"),
            Err(e) => writeln!(out, "{{\"err\":{}{ms}}}", json!(e)),
        };
        let _ = out.flush();
    }
}
