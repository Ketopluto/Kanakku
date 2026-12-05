// SPDX-License-Identifier: MIT OR Apache-2.0
//! Desktop shell (Tauri 2). Opens the app window; the UI is the v0 interface (ADR-0010), the Rust core is
//! linked natively (its version is shown in the window title until the EngineClient bridge lands).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let core = model::version();
    tauri::Builder::default()
        .setup(move |app| {
            use tauri::Manager;
            if let Some(win) = app.get_webview_window("main") {
                win.set_title(&format!("Spreadsheet (preview) — core {core}"))?;
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("failed to start the desktop app");
}
