// SPDX-License-Identifier: WTFPL
//! Workbook files read and written in Rust (crates/io-json, io-csv, io-ods) instead of the page's JavaScript.
//!
//! Opening: [`io_open`] reads a granted path itself and gives the page the workbook as an `.osheet` document
//! (the page's lossless format), so the file's bytes never pass through the page. Saving: the page sends its
//! workbook ([`io_prepare`], an `.osheet` document plus the values it calculated, see `OX.FilePayload`), Rust
//! builds the file and checks it, and [`io_commit`] writes it to a granted path the way `native_write_*` do.
//! The page keeps the JavaScript readers and writers as a fallback, used only when these fail inside (never
//! for errors in the file, which the user sees exactly as before); see legacy/ts/ui/rustio.ts.
//!
//! Errors start with `access: ` (the file can't be read), `user: ` (a message for the user: the file is malformed, can't be
//! written) or `internal: ` (a bug here; the page falls back to JavaScript).

// sizes, counts and milliseconds cross to the page as JSON numbers
#![allow(clippy::cast_precision_loss, clippy::cast_possible_truncation, clippy::cast_sign_loss)]

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Instant;

use io_native::json::J;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

use crate::files::{self, FileAccess};

type Res<T> = Result<T, String>;

fn user(e: impl std::fmt::Display) -> String {
    format!("user: {e}")
}

/// The file couldn't be read (not granted, missing, too large): the page says "Could not open <name>: ...".
fn access(e: impl std::fmt::Display) -> String {
    format!("access: {e}")
}

fn internal(e: impl std::fmt::Display) -> String {
    format!("internal: {e}")
}

/// Runs `f`, turning a panic into an internal error (the page then uses its JavaScript instead).
fn guarded<T>(f: impl FnOnce() -> Res<T>) -> Res<T> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).unwrap_or_else(|p| {
        let msg = p
            .downcast_ref::<&str>()
            .map(|s| (*s).to_string())
            .or_else(|| p.downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "panic".into());
        Err(internal(msg))
    })
}

fn ms(t: Instant) -> f64 {
    (t.elapsed().as_secs_f64() * 10_000.0).round() / 10.0
}

/// The file built by each window's last [`io_prepare`], until it is written or dropped. Only a window's newest is
/// kept: a save the user abandons (a failed check they didn't confirm) never comes back for its file. Windows
/// keep theirs apart, so saves in two windows at once don't replace each other.
#[derive(Default)]
pub struct Prepared {
    slots: Mutex<HashMap<String, (u64, Vec<u8>)>>,
    next: AtomicU64,
}

/// Drops what a closed window prepared.
pub fn window_closed(prepared: &Prepared, label: &str) {
    if let Ok(mut slots) = prepared.slots.lock() {
        slots.remove(label);
    }
}

/// What a reader gives the page: the `.osheet` document and facts about it.
struct Opened {
    osheet: Vec<u8>,
    /// The format the page records for the workbook (`osheet` when a .json file was a saved workbook).
    kind: &'static str,
    notes: Vec<String>,
    rows: usize,
}

fn open_bytes(fmt: &str, bytes: &[u8], name: &str) -> Res<Opened> {
    match fmt {
        // File › Open: a .json file may be a saved workbook
        "json" => {
            let o = io_json::open(bytes, name).map_err(user)?;
            Ok(Opened { osheet: o.osheet, kind: if o.native { "osheet" } else { "json" }, notes: o.notes, rows: o.rows })
        }
        // Data › From JSON: always records
        "json-records" => {
            let parsed = io_json::parse(bytes).map_err(user)?;
            let (book, rows) = io_json::to_book(&parsed, &io_native::text::sheet_name_from(name));
            Ok(Opened { osheet: book.emit(), kind: "json", notes: parsed.notes, rows })
        }
        // File › Open of an OpenDocument spreadsheet (js/ui/import.js openFile: a zip, else this message)
        "ods" => {
            if !bytes.starts_with(b"PK") {
                return Err(user("This file is not a valid .ods spreadsheet."));
            }
            let (osheet, notes) = io_ods::open(bytes).map_err(user)?;
            Ok(Opened { osheet, kind: "ods", notes, rows: 0 })
        }
        _ => Err(internal(format!("no Rust reader for {fmt}"))),
    }
}

/// A built file and, for workbook formats, the read-back check (`OX.Persistence.validateExport`).
fn build(fmt: &str, payload: &[u8], check: bool) -> Res<(Vec<u8>, Option<J>)> {
    let (book, computed) = io_native::parse_payload(payload).map_err(internal)?;
    if book.sheets.is_empty() {
        return Err(internal("the workbook has no sheets"));
    }
    match fmt {
        "json" => Ok((io_json::from_sheet(&book.view(0, &computed)).into_bytes(), None)),
        "csv" | "tsv" => {
            let rows = io_csv::export::sheet_to_rows(&book.view(0, &computed), false);
            Ok((io_csv::export::to_bytes(&rows, if fmt == "tsv" { "\t" } else { "," }, true), None))
        }
        // the whole workbook; then read back and compared, as the page checks a file before writing it
        "ods" => {
            let bytes = io_ods::write::write(&book, &computed, &io_ods::write::now_iso()).map_err(internal)?;
            let report = check.then(|| io_ods::write::validate(&book, &bytes));
            Ok((bytes, report))
        }
        _ => Err(internal(format!("no Rust writer for {fmt}"))),
    }
}

/// Opens a granted file: `meta JSON`, a NUL byte, then the `.osheet` document. `fmt` is the reader (the
/// file's extension, or `json-records` for Data › From JSON).
#[tauri::command]
pub async fn io_open(files: State<'_, FileAccess>, path: String, fmt: String) -> Res<tauri::ipc::Response> {
    let t = Instant::now();
    let bytes = files::read_granted(&files, &path).map_err(access)?;
    let read_ms = ms(t);
    let name = std::path::Path::new(&path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let t = Instant::now();
    let o = guarded(|| open_bytes(&fmt, &bytes, &name))?;
    let meta = J::Obj(vec![
        ("kind".into(), J::Str(o.kind.into())),
        ("notes".into(), J::Arr(o.notes.into_iter().map(J::Str).collect())),
        ("rows".into(), J::Num(o.rows as f64)),
        ("bytes".into(), J::Num(bytes.len() as f64)),
        ("readMs".into(), J::Num(read_ms)),
        ("parseMs".into(), J::Num(ms(t))),
    ]);
    let mut out = meta.to_json().into_bytes();
    out.push(0);
    out.extend_from_slice(&o.osheet);
    Ok(tauri::ipc::Response::new(out))
}

/// Builds a file from the page's workbook (raw body: `OX.FilePayload.build`; header `x-format`, and `x-check: 1`
/// to read it back and compare). Returns `{token, size, ms, check}`; the file waits for [`io_commit`].
#[tauri::command]
pub fn io_prepare(
    prepared: State<'_, Prepared>,
    webview: tauri::Webview,
    request: tauri::ipc::Request<'_>,
) -> Res<serde_json::Value> {
    let header = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let fmt = header("x-format");
    let check = header("x-check") == "1";
    let tauri::ipc::InvokeBody::Raw(payload) = request.body() else { return Err(internal("expected raw bytes")) };
    let t = Instant::now();
    let (bytes, report) = guarded(|| build(&fmt, payload, check))?;
    let took = ms(t);
    let token = prepared.next.fetch_add(1, Ordering::Relaxed) + 1;
    let size = bytes.len();
    prepared.slots.lock().map_err(internal)?.insert(webview.label().to_string(), (token, bytes));
    let out = J::Obj(vec![
        ("token".into(), J::Num(token as f64)),
        ("size".into(), J::Num(size as f64)),
        ("ms".into(), J::Num(took)),
        ("check".into(), report.unwrap_or(J::Null)),
    ]);
    serde_json::from_str(&out.to_json()).map_err(internal)
}

/// Writes the prepared file to a granted path (atomically: the target is replaced only once it is complete).
#[tauri::command]
pub async fn io_commit(
    files: State<'_, FileAccess>,
    prepared: State<'_, Prepared>,
    webview: tauri::Webview,
    token: u64,
    path: String,
) -> Res<f64> {
    let target = files.check(&path).map_err(user)?;
    let bytes = {
        let mut slots = prepared.slots.lock().map_err(internal)?;
        match slots.remove(webview.label()) {
            Some((t, b)) if t == token => b,
            other => {
                if let Some(o) = other {
                    slots.insert(webview.label().to_string(), o);
                }
                return Err(internal("this save was replaced by a newer one"));
            }
        }
    };
    let t = Instant::now();
    files::write_atomic(&target, &bytes).map_err(user)?;
    Ok(ms(t))
}

/// Drops a prepared file (the save was cancelled).
#[tauri::command]
pub fn io_discard(prepared: State<'_, Prepared>, webview: tauri::Webview, token: u64) -> Res<()> {
    let mut slots = prepared.slots.lock().map_err(internal)?;
    if matches!(slots.get(webview.label()), Some((t, _)) if *t == token) {
        slots.remove(webview.label());
    }
    Ok(())
}

/// What the Import Text wizard previews (js/ui/import.js `textDialog`, opts.head): `{size, sniff}` JSON, a NUL
/// byte, then the file's first megabyte. The encoding guess looks at the first 4 MB, as the page's does.
#[tauri::command]
pub async fn io_text_head(files: State<'_, FileAccess>, path: String) -> Res<tauri::ipc::Response> {
    use std::io::Read;
    const PREVIEW: usize = 1 << 20;
    const SNIFF: u64 = (4 << 20) + 16;
    let p = files.check(&path).map_err(access)?;
    let size = std::fs::metadata(&p).map_err(access)?.len();
    let mut head = Vec::new();
    std::fs::File::open(&p).and_then(|f| f.take(SNIFF).read_to_end(&mut head)).map_err(access)?;
    let sn = io_csv::text::sniff(&head);
    let meta = J::Obj(vec![
        ("size".into(), J::Num(size as f64)),
        (
            "sniff".into(),
            J::Obj(vec![
                ("encoding".into(), J::Str(sn.encoding.into())),
                ("bom".into(), J::Num(sn.bom as f64)),
                ("note".into(), sn.note.map_or(J::Null, |s| J::Str(s.into()))),
            ]),
        ),
    ]);
    let mut out = meta.to_json().into_bytes();
    out.push(0);
    out.extend_from_slice(&head[..head.len().min(PREVIEW)]);
    Ok(tauri::ipc::Response::new(out))
}

/// The wizard's Load for File › Open: `settings` as the wizard holds them (`{encoding, parse: {delimiter,
/// consecutive, qualifier, startRow}, conv: {dateOrder, decimal, thousands}, hasHeader, columns: [type]}`).
/// Gives what [`io_open`] gives, or meta `{tooMany: rows}` alone when the file has more rows than a sheet holds.
#[tauri::command]
pub async fn io_text_load(files: State<'_, FileAccess>, path: String, settings: serde_json::Value) -> Res<tauri::ipc::Response> {
    let t = Instant::now();
    let bytes = files::read_granted(&files, &path).map_err(access)?;
    let read_ms = ms(t);
    let name = std::path::Path::new(&path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let t = Instant::now();
    let res = guarded(|| {
        let s = io_native::json::parse(&settings.to_string()).map_err(|e| internal(e.msg))?;
        let (p, o) = text_settings(&s);
        io_csv::text::open_text(&bytes, s.get("encoding").and_then(J::str).unwrap_or("utf-8"), &p, &o, &io_native::text::sheet_name_from(&name))
            .map_err(user)
    })?;
    let (meta, doc) = match res {
        Ok((doc, loaded)) => (
            J::Obj(vec![
                ("kind".into(), J::Str("csv".into())),
                ("notes".into(), J::Arr(loaded.notes.into_iter().map(J::Str).collect())),
                ("rows".into(), J::Num(loaded.rows as f64)),
                ("bytes".into(), J::Num(bytes.len() as f64)),
                ("readMs".into(), J::Num(read_ms)),
                ("parseMs".into(), J::Num(ms(t))),
            ]),
            doc,
        ),
        Err(rows) => (J::Obj(vec![("tooMany".into(), J::Num(rows as f64))]), Vec::new()),
    };
    let mut out = meta.to_json().into_bytes();
    out.push(0);
    out.extend_from_slice(&doc);
    Ok(tauri::ipc::Response::new(out))
}

fn text_settings(s: &J) -> (io_csv::text::ParseOpts, io_csv::text::LoadOpts) {
    let st = |o: Option<&J>, k: &str| o.and_then(|o| o.get(k)).and_then(J::str).map(str::to_string);
    let p = s.get("parse");
    let mut po = io_csv::text::ParseOpts::default();
    if let Some(d) = st(p, "delimiter") {
        po.delimiter = d;
    }
    po.consecutive = p.and_then(|p| p.get("consecutive")).is_some_and(J::truthy);
    if let Some(q) = p.and_then(|p| p.get("qualifier")) {
        po.qualifier = q.str().and_then(|s| s.bytes().next());
    }
    po.start_row = p.and_then(|p| p.get("startRow")).and_then(J::num).map_or(0, |n| if n > 0.0 { n as usize } else { 0 });
    let c = s.get("conv");
    let mut lo = io_csv::text::LoadOpts::default();
    if let Some(v) = st(c, "dateOrder") {
        lo.conv.date_order = v;
    }
    if let Some(v) = st(c, "decimal") {
        lo.conv.decimal = v;
    }
    if let Some(v) = st(c, "thousands") {
        lo.conv.thousands = v;
    }
    lo.has_header = s.get("hasHeader").is_some_and(J::truthy);
    lo.columns = s.get("columns").and_then(J::arr).map_or(Vec::new(), |a| a.iter().filter_map(J::str).map(str::to_string).collect());
    (po, lo)
}

/// Open panel for Data › Get Data (`kind`: `json` or `text`); the chosen path is granted.
#[tauri::command]
pub async fn io_pick(app: AppHandle, kind: String) -> Option<String> {
    let (label, exts): (&str, &[&str]) = match kind.as_str() {
        "json" => ("JSON", &["json"]),
        _ => ("Text files", &["csv", "tsv", "txt", "prn", "tab"]),
    };
    let path = app.dialog().file().add_filter(label, exts).blocking_pick_file()?.into_path().ok()?;
    files::grant(&app, &path);
    Some(path.display().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_round_trip_through_dispatch() {
        let o = open_bytes("json", br#"[{"a":1,"b":"x"},{"a":2}]"#, "data.json").unwrap();
        assert_eq!(o.kind, "json");
        assert_eq!(o.rows, 3);
        let mut payload = o.osheet;
        payload.push(0);
        payload.extend_from_slice(b"{}");
        let (bytes, check) = build("json", &payload, true).unwrap();
        assert!(check.is_none());
        assert_eq!(String::from_utf8(bytes).unwrap(), "[\n  {\n    \"a\": 1,\n    \"b\": \"x\"\n  },\n  {\n    \"a\": 2,\n    \"b\": null\n  }\n]");
    }

    #[test]
    fn errors_say_whose_they_are() {
        assert!(open_bytes("json", b"[1,", "x.json").err().unwrap().starts_with("user: Invalid JSON"));
        assert!(open_bytes("xyz", b"", "x").err().unwrap().starts_with("internal: "));
        assert!(guarded::<()>(|| panic!("boom")).err().unwrap().starts_with("internal: boom"));
    }
}
