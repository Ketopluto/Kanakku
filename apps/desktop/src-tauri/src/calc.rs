// SPDX-License-Identifier: MIT OR Apache-2.0
//! The Rust engine calculating for the page (ADR-0011 step 5, calculation authority).
//!
//! Each workbook open in a window has a Rust workbook here, keyed by the window and the page's id for it.
//! The page sends what each edit did, as steps (`model::book::steps`), or a snapshot of the workbook when it
//! can't; this workbook applies them, recalculates, and answers with what changed in values
//! (`model::book::mirror`), which the page writes into the cells it shows. The page's v0 engine no longer
//! calculates for these workbooks.
//!
//! The page calls these synchronously (a blocking request on the app's own IPC channel, `ipc://`, the
//! same channel `invoke` uses), so an edit's values are in place before anything reads them. Nothing leaves
//! the machine: the backend is this process, and nothing here touches the disk.
//!
//! On by default (agreed with the user on 2026-12-08); `KANAKKU_RUST_CALC=0` turns it off, and then every
//! command here refuses and v0 calculates as before. A test profile runs it only with `KANAKKU_RUST_CALC=1`.

// Tauri command signatures take their arguments by value.
#![allow(clippy::needless_pass_by_value)]

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;

use model::book::mirror::{value_json, Mirror};
use model::book::steps::{self, Replay};
use model::book::{Clip, Saved};
use serde_json::{json, Value};
use tauri::State;

/// How many operations each workbook can undo and redo here (older ones go as snapshots of the page's).
const SAVED: usize = 20;

/// A workbook: replayed edits, what the page has been told, and its state before and after recent
/// operations (by the page's token), for undoing and redoing them.
struct Entry {
    rep: Replay,
    mirror: Mirror,
    saved: VecDeque<(u64, Saved, Saved)>,
}

/// One window's workbooks, and its clipboard (a copy in one workbook can be pasted into another).
#[derive(Default)]
struct Window {
    books: HashMap<u64, Entry>,
    clip: Option<(u64, Clip)>,
}

/// The workbooks the Rust engine calculates, by window label.
#[derive(Default)]
pub struct Calc(Mutex<HashMap<String, Window>>);

fn check() -> Result<(), String> {
    if crate::shadow::calc_authority() {
        Ok(())
    } else {
        Err("the Rust engine is not calculating for this page".into())
    }
}

/// Replaces (or starts) the Rust workbook `id` with one built from a snapshot of the page's; the next answer
/// reports every formula's value.
#[tauri::command]
pub fn calc_load(
    app: tauri::AppHandle,
    engine: State<'_, crate::engine::Engine>,
    state: State<'_, Calc>,
    webview: tauri::Webview,
    id: u64,
    snapshot: Value,
    tz: Option<i32>,
) -> Result<f64, String> {
    check()?;
    let t0 = std::time::Instant::now();
    let mut book = steps::load(&snapshot);
    book.set_utc_offset(tz.unwrap_or(0));
    // data tables shown as sheets: their cells are read from the table (only ids the engine knows)
    for (s, sh) in snapshot["sheets"].as_array().map(Vec::as_slice).unwrap_or_default().iter().enumerate() {
        if let Some(tid) = sh["dataTable"].as_str() {
            // a table no longer stored reads as an empty sheet, as in the page
            if let Ok(t) = engine.table(&app, tid) {
                book.set_external(s, Some(std::sync::Arc::new(crate::engine::TableRows(t))));
            }
        }
    }
    let mut all = state.0.lock().map_err(|_| "calc lock")?;
    let win = all.entry(webview.label().to_string()).or_default();
    // the states kept for undo stay: they are states the page's workbook had
    let saved = win.books.remove(&id).map(|e| e.saved).unwrap_or_default();
    win.books.insert(id, Entry { rep: Replay::new(book), mirror: Mirror::new(), saved });
    // the time it took here, for the page's measurements
    Ok(t0.elapsed().as_secs_f64() * 1000.0)
}

/// Applies steps to workbook `id` and recalculates, then answers `{changes, recalc, sheets}`: `changes` as
/// [`Mirror::changes_with`]. `opts`:
/// - `tz`: the page's clock, minutes east of UTC;
/// - `calc: false` (manual calculation): the steps are applied, nothing is calculated, `changes` is null;
/// - `full`: every formula is calculated (Calculate Now);
/// - `fresh`: `[[sheet, key]...]`, formula cells the page replaced or moved, whose values it doesn't have;
/// - `spills`: every sheet's spill map is reported (an operation may have moved the page's);
/// - `save`: a token; the workbook before and after these steps is kept under it;
/// - `restore`: `[token, "before" | "after"]`, the workbook goes back to that state first (undo and redo of an
///   operation). A token no longer kept is an error saying "no saved state".
#[tauri::command]
pub fn calc_apply(state: State<'_, Calc>, webview: tauri::Webview, id: u64, steps: Vec<Value>, opts: Value) -> Result<Value, String> {
    check()?;
    let t0 = std::time::Instant::now();
    let mut all = state.0.lock().map_err(|_| "calc lock")?;
    let win = all.get_mut(webview.label()).ok_or("no workbooks in this window")?;
    let clip = win.clip.take();
    let Some(Entry { rep, mirror, saved }) = win.books.get_mut(&id) else {
        win.clip = clip;
        return Err("no such workbook".into());
    };
    if let Some(m) = opts["tz"].as_i64().and_then(|m| i32::try_from(m).ok()) {
        rep.book.set_utc_offset(m);
    }
    if let Some(t) = opts["restore"][0].as_u64() {
        let Some((_, before, after)) = saved.iter().find(|x| x.0 == t) else {
            win.clip = clip;
            return Err("no saved state".into());
        };
        rep.book.restore(if opts["restore"][1] == "after" { after } else { before });
    }
    let save = opts["save"].as_u64().map(|t| (t, rep.book.save()));
    rep.set_clip(clip);
    for st in &steps {
        rep.apply(st);
    }
    win.clip = rep.take_clip();
    if let Some((t, before)) = save {
        saved.push_back((t, before, rep.book.save()));
        if saved.len() > SAVED {
            saved.pop_front();
        }
    }
    let mut changes = Value::Null;
    if opts["calc"].as_bool() != Some(false) {
        if opts["full"].as_bool() == Some(true) {
            rep.book.recalc_full();
        } else {
            rep.book.recalc();
        }
        let fresh: Vec<(usize, u64)> = opts["fresh"]
            .as_array()
            .map(|l| {
                l.iter()
                    .filter_map(|x| Some((usize::try_from(x[0].as_u64()?).ok()?, x[1].as_u64()?)))
                    .collect()
            })
            .unwrap_or_default();
        changes = mirror.changes_with(&rep.book, &fresh, opts["spills"].as_bool() == Some(true));
    }
    let b = &rep.book;
    let body = json!({
        "changes": changes,
        "recalc": format!("{:?}", b.last_recalc()),
        "sheets": b.sheets.iter().map(|s| s.name().to_string()).collect::<Vec<_>>(),
        // the time it took here, for the page's measurements
        "ms": t0.elapsed().as_secs_f64() * 1000.0,
    });
    Ok(body)
}

/// A value as the page reads it, arrays included (`{"a": [[...], ...]}`).
fn value_out(v: &calc::Value) -> Value {
    match v {
        calc::Value::Arr(m) => {
            let rows: Vec<Value> = (0..m.rows)
                .map(|i| Value::Array((0..m.cols).map(|j| value_json(&m.cells[i * m.cols + j])).collect()))
                .collect();
            json!({ "a": rows })
        }
        other => value_json(other),
    }
}

/// What the UI asks the workbook (it is calculated: these read its values). `q`:
/// - `{kind: "eval", s, r, c, f}`: a formula evaluated as if in (r, c), arrays kept (v0 `evaluateFormula`);
/// - `{kind: "cond", s, rect: [r1, c1, r2, c2]}`: conditional formatting of each cell of the block that has
///   any, `[[key, {style, bar: {pct, color}, scale, icon}]...]` (v0 `Ops.condFormatEvaluator`);
/// - `{kind: "validate", s, r, c, text}`: null when allowed, else the message (v0 `Ops.validate`);
/// - `{kind: "list", s, r, c}`: the choices of the cell's list validation (v0 `Ops.validationList`).
#[tauri::command]
pub fn calc_query(state: State<'_, Calc>, webview: tauri::Webview, id: u64, query: Value) -> Result<Value, String> {
    check()?;
    let all = state.0.lock().map_err(|_| "calc lock")?;
    let book = &all.get(webview.label()).and_then(|w| w.books.get(&id)).ok_or("no such workbook")?.rep.book;
    let sheet = query["s"].as_u64().and_then(|x| usize::try_from(x).ok()).filter(|x| *x < book.sheets.len()).ok_or("no such sheet")?;
    let at = |k: &str| query[k].as_u64().and_then(|x| u32::try_from(x).ok()).unwrap_or(0);
    let (row, col) = (at("r"), at("c"));
    Ok(match query["kind"].as_str().unwrap_or("") {
        "eval" => value_out(&book.evaluate(query["f"].as_str().unwrap_or(""), sheet, row, col)),
        "cond" => {
            let n = |i: usize| query["rect"][i].as_u64().and_then(|x| u32::try_from(x).ok()).unwrap_or(0);
            let (r1, c1, r2, c2) = (n(0), n(1), n(2), n(3));
            if u64::from(r2.saturating_sub(r1) + 1) * u64::from(c2.saturating_sub(c1) + 1) > 1_000_000 {
                return Err("block too large".into());
            }
            let ev = book.cond_eval(sheet);
            let mut out = Vec::new();
            for rr in r1..=r2 {
                for cc in c1..=c2 {
                    if let Some(x) = ev.at(rr, cc) {
                        let mut o = serde_json::Map::new();
                        if let Some(st) = x.style {
                            o.insert("style".into(), st);
                        }
                        if let Some((pct, color)) = x.bar {
                            o.insert("bar".into(), json!({ "pct": pct, "color": color }));
                        }
                        if let Some(sc) = x.scale {
                            o.insert("scale".into(), json!(sc));
                        }
                        if let Some(i) = x.icon {
                            o.insert("icon".into(), json!(i));
                        }
                        out.push(json!([u64::from(rr) * 16384 + u64::from(cc), Value::Object(o)]));
                    }
                }
            }
            Value::Array(out)
        }
        "validate" => json!(book.validate(sheet, row, col, query["text"].as_str().unwrap_or(""))),
        "list" => json!(book.validation_at(sheet, row, col).map(|rule| book.validation_list(sheet, rule, row, col)).unwrap_or_default()),
        other => return Err(format!("unknown query {other}")),
    })
}

/// Forgets workbook `id` (the page let it go).
#[tauri::command]
pub fn calc_drop(state: State<'_, Calc>, webview: tauri::Webview, id: u64) -> Result<(), String> {
    check()?;
    let mut all = state.0.lock().map_err(|_| "calc lock")?;
    if let Some(w) = all.get_mut(webview.label()) {
        w.books.remove(&id);
    }
    Ok(())
}

/// Forgets a closed window's workbooks.
pub fn window_closed(state: &Calc, label: &str) {
    if let Ok(mut all) = state.0.lock() {
        all.remove(label);
    }
}
