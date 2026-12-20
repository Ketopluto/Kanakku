// SPDX-License-Identifier: WTFPL
//! The data tools engines for the page (crates/datatools): PivotTables, Flash Fill, Advanced Filter
//! matching, cleanup and split parsing. The page reads the sheet, sends what it read, and writes the answer
//! (legacy/ts/ui/rustdata.ts); it calls these synchronously, with a blocking request on the app's own IPC
//! channel (`ipc://`, the channel `invoke` uses), because these operations are synchronous in the page.
//!
//! Each window keeps the PivotTable sources it sent (a bounded number, least recently used dropped first), so
//! drill-down, filter lists and refreshes don't send the rows again. Nothing leaves the machine and nothing
//! here touches the disk. On by default; `KANAKKU_RUST_DATA=0` turns it off (the page's JavaScript engines
//! answer instead).

// Tauri command signatures take their arguments by value.
#![allow(clippy::needless_pass_by_value)]

use std::collections::HashMap;
use std::sync::Mutex;

use serde_json::Value;
use tauri::ipc::Response;
use tauri::State;

/// Each window's PivotTable sources, by window label.
#[derive(Default)]
pub struct DataTools(Mutex<HashMap<String, datatools::api::Store>>);

fn enabled() -> bool {
    std::env::var("KANAKKU_RUST_DATA").map_or(true, |v| v != "0")
}

/// Whether the Rust engines answer the page's data tools.
#[tauri::command]
pub fn datatools_ready() -> bool {
    enabled()
}

/// Answers one request of the page (`datatools::api::call_text`: the answer is sent as the JSON text the
/// engine wrote).
#[tauri::command]
pub fn datatools(state: State<'_, DataTools>, webview: tauri::Webview, cmd: String, args: Value) -> Result<Response, String> {
    if !enabled() {
        return Err("the Rust data tools are off".into());
    }
    let mut all = state.0.lock().map_err(|_| "datatools: state poisoned".to_string())?;
    let store = all.entry(webview.label().to_string()).or_default();
    datatools::api::call_text(store, &cmd, &args).map(Response::new)
}

/// Forgets a closed window's PivotTable sources.
pub fn window_closed(state: &DataTools, label: &str) {
    if let Ok(mut all) = state.0.lock() {
        all.remove(label);
    }
}
