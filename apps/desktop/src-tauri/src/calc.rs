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
//! Test profile only, with `KANAKKU_RUST_CALC=1`, until the switch on the user's own profile is agreed: on the
//! user's profile every command here refuses and the page calculates as before.

// Tauri command signatures take their arguments by value.
#![allow(clippy::needless_pass_by_value)]

use std::collections::HashMap;
use std::sync::Mutex;

use model::book::mirror::Mirror;
use model::book::steps::{self, Replay};
use model::book::Clip;
use serde_json::{json, Value};
use tauri::State;

/// One window's workbooks, and its clipboard (a copy in one workbook can be pasted into another).
#[derive(Default)]
struct Window {
    books: HashMap<u64, (Replay, Mirror)>,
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
pub fn calc_load(state: State<'_, Calc>, webview: tauri::Webview, id: u64, snapshot: Value, tz: Option<i32>) -> Result<(), String> {
    check()?;
    let mut book = steps::load(&snapshot);
    book.set_utc_offset(tz.unwrap_or(0));
    let mut all = state.0.lock().map_err(|_| "calc lock")?;
    all.entry(webview.label().to_string()).or_default().books.insert(id, (Replay::new(book), Mirror::new()));
    Ok(())
}

/// Applies steps to workbook `id` and recalculates, then answers `{changes, recalc, sheets}`: `changes` as
/// [`Mirror::changes_with`]. `opts`:
/// - `tz`: the page's clock, minutes east of UTC;
/// - `calc: false` (manual calculation): the steps are applied, nothing is calculated, `changes` is null;
/// - `full`: every formula is calculated (Calculate Now);
/// - `fresh`: `[[sheet, key]...]`, formula cells the page replaced or moved, whose values it doesn't have;
/// - `spills`: every sheet's spill map is reported (an operation may have moved the page's).
#[tauri::command]
pub fn calc_apply(state: State<'_, Calc>, webview: tauri::Webview, id: u64, steps: Vec<Value>, opts: Value) -> Result<Value, String> {
    check()?;
    let mut all = state.0.lock().map_err(|_| "calc lock")?;
    let win = all.get_mut(webview.label()).ok_or("no workbooks in this window")?;
    let clip = win.clip.take();
    let Some((rep, mirror)) = win.books.get_mut(&id) else {
        win.clip = clip;
        return Err("no such workbook".into());
    };
    if let Some(m) = opts["tz"].as_i64().and_then(|m| i32::try_from(m).ok()) {
        rep.book.set_utc_offset(m);
    }
    rep.set_clip(clip);
    for st in &steps {
        rep.apply(st);
    }
    win.clip = rep.take_clip();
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
    Ok(json!({
        "changes": changes,
        "recalc": format!("{:?}", b.last_recalc()),
        "sheets": b.sheets.iter().map(|s| s.name().to_string()).collect::<Vec<_>>(),
    }))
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
