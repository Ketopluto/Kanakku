// SPDX-License-Identifier: MIT OR Apache-2.0
//! What the UI's copy of the workbook needs after a calculation (ADR-0011 step 5, calculation authority).
//!
//! The page keeps v0's workbook as a mirror: the cells it shows, read synchronously. With calculation
//! switched to Rust it no longer calculates; after each edit it applies the changes reported here: the value
//! of each formula cell that changed, the array each formula spills (v0 `cell.arr`), each sheet's spill map
//! when it changed (v0 `sheet.spillMap`: spilled cell -> anchor), and the circular-reference list.
//!
//! Values travel as JSON: a number, a string, `true`/`false`, `null` (blank), or `{"e": "#DIV/0!"}`.

use std::sync::Arc;

use calc::{Matrix, Value};
use rustc_hash::FxHashMap;
use serde_json::{json, Value as Json};

use super::Book;

/// What was last reported for one sheet.
#[derive(Debug, Default)]
struct Seen {
    vals: FxHashMap<u64, (Value, Option<Arc<Matrix>>)>,
    spill: FxHashMap<u64, u64>,
}

/// The state of the page's mirror, as far as calculation goes; [`Mirror::changes`] brings it up to date.
#[derive(Debug, Default)]
pub struct Mirror {
    names: Vec<String>,
    sheets: Vec<Seen>,
    circular: Vec<String>,
}

/// Bit-for-bit equality (a value that changes from 0 to -0 is reported).
fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Num(x), Value::Num(y)) => x.to_bits() == y.to_bits(),
        _ => a == b,
    }
}

fn same_arr(a: Option<&Arc<Matrix>>, b: Option<&Arc<Matrix>>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(x), Some(y)) => {
            Arc::ptr_eq(x, y)
                || (x.rows == y.rows && x.cols == y.cols && x.cells.iter().zip(&y.cells).all(|(p, q)| same(p, q)))
        }
        _ => false,
    }
}

/// A value as the page reads it.
#[must_use]
pub fn value_json(v: &Value) -> Json {
    match v {
        Value::Num(x) => json!(x),
        Value::Text(s) => Json::String(s.to_string()),
        Value::Bool(b) => Json::Bool(*b),
        Value::Err(e) => json!({ "e": e.text() }),
        _ => Json::Null,
    }
}

impl Mirror {
    /// A mirror that has been told nothing: the next report has every formula.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Forgets what was reported (the page's workbook was replaced).
    pub fn reset(&mut self) {
        *self = Self::default();
    }

    /// The changes since the last report, and remembers them as reported:
    /// `{full, sheets: [{s, vals: [[key, value]...], arrs: [[key, rows, cols, [value...]]...], noarr: [key...],
    /// spill: null | [[key, anchor]...]}...], circular: null | [...]}` (keys are v0's `r * 16384 + c`).
    pub fn changes(&mut self, b: &Book) -> Json {
        let names: Vec<String> = b.sheets.iter().map(|s| s.name.clone()).collect();
        let full = names != self.names;
        if full {
            self.names = names;
            self.sheets = (0..b.sheets.len()).map(|_| Seen::default()).collect();
        }
        let mut out = Vec::new();
        for (i, sh) in b.sheets.iter().enumerate() {
            let seen = &mut self.sheets[i];
            let computed = sh.computed.borrow();
            let mut now: FxHashMap<u64, (Value, Option<Arc<Matrix>>)> = FxHashMap::default();
            let (mut vals, mut arrs, mut noarr) = (Vec::new(), Vec::new(), Vec::new());
            for (k, (_, cell)) in &sh.cells {
                if !cell.is_formula() {
                    continue;
                }
                let (val, arr) = computed.get(k).map_or((Value::Blank, None), |x| (x.val.clone(), x.arr.clone()));
                match seen.vals.get(k) {
                    Some((pv, pa)) if same(pv, &val) && same_arr(pa.as_ref(), arr.as_ref()) => {}
                    prev => {
                        if prev.is_none_or(|p| !same(&p.0, &val)) {
                            vals.push(json!([k, value_json(&val)]));
                        }
                        if !same_arr(prev.and_then(|p| p.1.as_ref()), arr.as_ref()) {
                            match &arr {
                                Some(m) => arrs.push(json!([k, m.rows, m.cols, m.cells.iter().map(value_json).collect::<Vec<_>>()])),
                                None => noarr.push(json!(k)),
                            }
                        }
                    }
                }
                now.insert(*k, (val, arr));
            }
            let spill: FxHashMap<u64, u64> = sh.spill.borrow().iter().map(|(k, (a, _))| (*k, *a)).collect();
            let spill_out = if spill == seen.spill && !full {
                Json::Null
            } else {
                let mut v: Vec<(u64, u64)> = spill.iter().map(|(k, a)| (*k, *a)).collect();
                v.sort_unstable();
                json!(v)
            };
            seen.vals = now;
            seen.spill = spill;
            if !vals.is_empty() || !arrs.is_empty() || !noarr.is_empty() || !spill_out.is_null() {
                out.push(json!({ "s": i, "vals": vals, "arrs": arrs, "noarr": noarr, "spill": spill_out }));
            }
        }
        let circ = b.circular.borrow().clone();
        let circular = if circ == self.circular && !full { Json::Null } else { json!(circ) };
        self.circular = circ;
        json!({ "full": full, "sheets": out, "circular": circular })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_what_changed() {
        let mut b = Book::new(1);
        b.set_input(0, 0, 0, "2").expect("set");
        b.set_input(0, 0, 1, "=A1*3").expect("set");
        b.set_input(0, 0, 2, "=SEQUENCE(2)").expect("set");
        b.set_input(0, 0, 3, "=1/0").expect("set");
        b.recalc();
        let mut m = Mirror::new();
        let first = m.changes(&b);
        assert_eq!(first["full"], true);
        let s = &first["sheets"][0];
        let mut vals: Vec<String> = s["vals"].as_array().expect("vals").iter().map(Json::to_string).collect();
        vals.sort();
        assert_eq!(vals, ["[1,6.0]", "[2,1.0]", "[3,{\"e\":\"#DIV/0!\"}]"]);
        assert_eq!(s["arrs"], json!([[2, 2, 1, [1.0, 2.0]]]));
        assert_eq!(s["spill"], json!([[16386, 2]]));
        // nothing changed: nothing to report
        assert_eq!(m.changes(&b)["sheets"], json!([]));
        // one input: its dependant only
        b.set_input(0, 0, 0, "5").expect("set");
        b.set_input(0, 0, 2, "=1").expect("set");
        b.recalc();
        let next = m.changes(&b);
        assert_eq!(next["full"], false);
        let s = &next["sheets"][0];
        let mut vals: Vec<String> = s["vals"].as_array().expect("vals").iter().map(Json::to_string).collect();
        vals.sort();
        assert_eq!(vals, ["[1,15.0]"], "C1 was 1 and is 1");
        assert_eq!(s["noarr"], json!([2]));
        assert_eq!(s["spill"], json!([]));
    }
}
