// SPDX-License-Identifier: MIT OR Apache-2.0
//! Shadow mode (ADR-0011 step 4): the Rust workbook follows the edits made in the app's v0 workbook and the
//! page compares their values after each (`legacy/ts/ui/shadow.ts`). Test profile only, and only when
//! `KANAKKU_SHADOW=1`: on the user's own profile every command here refuses, and nothing is kept on disk.
//!
//! The page sends a snapshot of the workbook when it can't express an edit as steps (`shadow_load`), steps
//! otherwise (`shadow_apply`, the vocabulary of `model::book::steps`), and the cells to read back.

// Tauri command signatures take their arguments by value.
#![allow(clippy::needless_pass_by_value)]

use std::sync::Mutex;

use model::book::steps::{self, canon, Replay};
use serde_json::{json, Value};
use tauri::State;

/// The shadow workbook.
#[derive(Default)]
pub struct Shadow(Mutex<Option<Replay>>);

/// Whether shadow mode is on: a test-profile run with `KANAKKU_SHADOW=1`.
pub(crate) fn enabled() -> bool {
    crate::test_profile().is_some() && std::env::var_os("KANAKKU_SHADOW").is_some_and(|v| v == "1")
}

fn check() -> Result<(), String> {
    if enabled() {
        Ok(())
    } else {
        Err("shadow mode is off".into())
    }
}

/// Whether the page should shadow its edits.
#[tauri::command]
pub fn shadow_enabled() -> bool {
    enabled()
}

/// Replaces the shadow workbook with one built from a snapshot of the page's.
#[tauri::command]
pub fn shadow_load(state: State<'_, Shadow>, snapshot: Value, tz: Option<i32>) -> Result<(), String> {
    check()?;
    let mut book = steps::load(&snapshot);
    book.set_utc_offset(tz.unwrap_or(0));
    *state.0.lock().map_err(|_| "shadow lock")? = Some(Replay::new(book));
    Ok(())
}

/// Applies steps, recalculates, and reads cells back: `probes` are `[sheet, row, column]`. Returns
/// `{values: [canonical value...], circular: bool, recalc: "Incremental" | "Full(...)"}`.
#[tauri::command]
pub fn shadow_apply(
    state: State<'_, Shadow>,
    steps: Vec<Value>,
    probes: Vec<[u32; 3]>,
    tz: Option<i32>,
) -> Result<Value, String> {
    check()?;
    let mut guard = state.0.lock().map_err(|_| "shadow lock")?;
    let Some(rep) = guard.as_mut() else { return Err("no shadow workbook".into()) };
    // the page's clock: minutes east of UTC (it can change, with daylight saving)
    if let Some(m) = tz {
        rep.book.set_utc_offset(m);
    }
    for st in &steps {
        rep.apply(st);
    }
    rep.book.recalc();
    let b = &rep.book;
    let values: Vec<String> = probes
        .iter()
        .map(|&[s, r, c]| {
            let s = s as usize;
            if s < b.sheets.len() {
                canon(&b.value(s, r, c))
            } else {
                "?".into()
            }
        })
        .collect();
    Ok(json!({
        "values": values,
        "circular": !b.circular.borrow().is_empty(),
        "recalc": format!("{:?}", b.last_recalc()),
        "sheets": b.sheets.iter().map(|s| s.name().to_string()).collect::<Vec<_>>(),
    }))
}
