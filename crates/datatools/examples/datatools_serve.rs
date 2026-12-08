// SPDX-License-Identifier: MIT OR Apache-2.0
//! Serves the data tools engines on stdin/stdout, one JSON request per line (`{"cmd", "args"}`) and one
//! JSON answer per line (`{"ok": result}` or `{"err": text}`): the Rust side of the differential tests
//! (`legacy/tests/tools/datatools_diff.js`), which calls it as the page calls the desktop backend.
//! `--time` adds the milliseconds each request took (`"ms"`).

use std::io::{BufRead, Write};

use serde_json::{json, Value as J};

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
        let t0 = std::time::Instant::now();
        let answer = match serde_json::from_str::<J>(&line) {
            Ok(req) => {
                let cmd = req["cmd"].as_str().unwrap_or("");
                match datatools::api::call(&mut store, cmd, &req["args"]) {
                    Ok(v) => json!({ "ok": v }),
                    Err(e) => json!({ "err": e }),
                }
            }
            Err(e) => json!({ "err": format!("bad request: {e}") }),
        };
        let mut answer = answer;
        if time {
            answer["ms"] = json!(t0.elapsed().as_secs_f64() * 1000.0);
        }
        let _ = writeln!(out, "{answer}");
        let _ = out.flush();
    }
}
