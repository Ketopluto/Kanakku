// SPDX-License-Identifier: WTFPL
//! Shadow mode (ADR-0011 step 4): the Rust workbook follows the edits made in the app's v0 workbook and the
//! page compares their values after each (`legacy/ts/ui/shadow.ts`). Test profile only, and only when
//! `KANAKKU_SHADOW=1`: on the user's own profile every command here refuses, and nothing is kept on disk.
//!
//! The page sends a snapshot of the workbook when it can't express an edit as steps (`shadow_load`), steps
//! otherwise (`shadow_apply`, the vocabulary of `model::book::steps`), and the cells to read back.
//!
//! Calculation authority (ADR-0011 step 5) is in `calc.rs`: on by default on the user's profile (see
//! [`calc_authority`]); comparing stays test-profile only.

// Tauri command signatures take their arguments by value.
#![allow(clippy::needless_pass_by_value)]

use std::sync::Mutex;

use model::book::mirror::Mirror;
use model::book::steps::{self, canon, Replay};
use serde_json::{json, Value};
use tauri::State;

/// The shadow workbook, and what the page's copy has been told of its values.
#[derive(Default)]
pub struct Shadow(Mutex<Option<(Replay, Mirror)>>);

fn env_on(name: &str) -> bool {
    std::env::var_os(name).is_some_and(|v| v == "1")
}

/// Whether the Rust workbook calculates for the page. On the user's own profile it does, unless
/// `KANAKKU_RUST_CALC=0` (v0 calculates, as before). A test-profile run chooses: only with `KANAKKU_RUST_CALC=1`,
/// so checks can run either engine.
pub(crate) fn calc_authority() -> bool {
    authority_for(crate::test_profile().is_some(), std::env::var_os("KANAKKU_RUST_CALC").as_deref())
}

/// [`calc_authority`] for a run on a test profile or not, with `KANAKKU_RUST_CALC` set to `var`.
fn authority_for(test_profile: bool, var: Option<&std::ffi::OsStr>) -> bool {
    if test_profile {
        var.is_some_and(|v| v == "1")
    } else {
        var.is_none_or(|v| v != "0")
    }
}

#[cfg(test)]
mod tests {
    use super::authority_for;
    use std::ffi::OsStr;

    #[test]
    fn rust_calculates_on_the_users_profile_unless_turned_off() {
        assert!(authority_for(false, None));
        assert!(authority_for(false, Some(OsStr::new("1"))));
        assert!(!authority_for(false, Some(OsStr::new("0"))));
        // a test profile chooses
        assert!(!authority_for(true, None));
        assert!(authority_for(true, Some(OsStr::new("1"))));
        assert!(!authority_for(true, Some(OsStr::new("0"))));
    }
}

/// Whether shadow mode is on: a test-profile run with `KANAKKU_SHADOW=1` (or calculation authority).
pub(crate) fn enabled() -> bool {
    crate::test_profile().is_some() && (env_on("KANAKKU_SHADOW") || env_on("KANAKKU_RUST_CALC"))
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

/// `"off"`, `"shadow"` (compare) or `"calc"` (the Rust workbook calculates for the page).
#[tauri::command]
pub fn shadow_mode() -> &'static str {
    if calc_authority() {
        "calc"
    } else if enabled() {
        "shadow"
    } else {
        "off"
    }
}

/// Replaces the shadow workbook with one built from a snapshot of the page's.
#[tauri::command]
pub fn shadow_load(state: State<'_, Shadow>, snapshot: Value, tz: Option<i32>) -> Result<(), String> {
    check()?;
    let mut book = steps::load(&snapshot);
    book.set_utc_offset(tz.unwrap_or(0));
    let mut guard = state.0.lock().map_err(|_| "shadow lock")?;
    // the page's clipboard outlives a reload of the workbook: what was copied can still be pasted
    let clip = guard.as_mut().and_then(|(rep, _)| rep.take_clip());
    let mut rep = Replay::new(book);
    rep.set_clip(clip);
    *guard = Some((rep, Mirror::new()));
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
    changes: Option<bool>,
) -> Result<Value, String> {
    check()?;
    let mut guard = state.0.lock().map_err(|_| "shadow lock")?;
    let Some((rep, mirror)) = guard.as_mut() else { return Err("no shadow workbook".into()) };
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
    let changes = if changes == Some(true) { mirror.changes(b) } else { Value::Null };
    Ok(json!({
        "values": values,
        "changes": changes,
        "circular": !b.circular.borrow().is_empty(),
        "recalc": format!("{:?}", b.last_recalc()),
        "sheets": b.sheets.iter().map(|s| s.name().to_string()).collect::<Vec<_>>(),
    }))
}
