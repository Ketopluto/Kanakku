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
        self.changes_with(b, &[], false)
    }

    /// [`Mirror::changes`], with cells the page has replaced or moved (`fresh`: `(sheet, key)`; their value and
    /// array are reported whatever was reported before at that key), and with every sheet's spill map when
    /// `all_spills` (an operation may have moved the page's).
    pub fn changes_with(&mut self, b: &Book, fresh: &[(usize, u64)], all_spills: bool) -> Json {
        let names: Vec<String> = b.sheets.iter().map(|s| s.name.clone()).collect();
        let (touched, edited) = b.take_touched();
        let full = names != self.names;
        if full {
            self.names = names;
            self.sheets = (0..b.sheets.len()).map(|_| Seen::default()).collect();
        }
        // which cells to look at: those the recalculations touched, or every formula after a full pass
        let mut look: Vec<Vec<(u64, bool)>> = vec![Vec::new(); b.sheets.len()];
        match touched.filter(|_| !full) {
            Some(list) => {
                for (s, k) in list {
                    if let Some(l) = look.get_mut(s) {
                        l.push((k, false));
                    }
                }
            }
            None => {
                for (s, sh) in b.sheets.iter().enumerate() {
                    look[s] = sh.cells.iter().filter(|(_, (_, c))| c.is_formula()).map(|(k, _)| (*k, false)).collect();
                    // formulas no longer there are forgotten
                    self.sheets[s].vals.retain(|k, _| sh.cells.get(k).is_some_and(|(_, c)| c.is_formula()));
                }
            }
        }
        for (s, k) in edited.into_iter().chain(fresh.iter().copied()) {
            if let Some(l) = look.get_mut(s) {
                l.push((k, true));
            }
        }
        let mut out = Vec::new();
        for (i, sh) in b.sheets.iter().enumerate() {
            let seen = &mut self.sheets[i];
            let computed = sh.computed.borrow();
            let (mut vals, mut arrs, mut noarr) = (Vec::new(), Vec::new(), Vec::new());
            let mut arrays = full || all_spills;
            look[i].sort_unstable();
            look[i].dedup_by(|a, b| {
                let dup = a.0 == b.0;
                if dup {
                    b.1 |= a.1;
                }
                dup
            });
            for &(k, edited) in &look[i] {
                if !sh.cells.get(&k).is_some_and(|(_, c)| c.is_formula()) {
                    arrays |= seen.vals.remove(&k).is_some_and(|p| p.1.is_some());
                    continue;
                }
                let (val, arr) = computed.get(&k).map_or((Value::Blank, None), |x| (x.val.clone(), x.arr.clone()));
                let prev = seen.vals.get(&k);
                // a cell an edit wrote is a new cell on the page: it is told its value whatever it was
                if edited || prev.is_none_or(|p| !same(&p.0, &val)) {
                    vals.push(json!([k, value_json(&val)]));
                }
                let had = prev.and_then(|p| p.1.as_ref());
                // an edited cell's array is told either way: the page's cell there may have one
                if edited || !same_arr(had, arr.as_ref()) {
                    match &arr {
                        Some(m) => arrs.push(json!([k, m.rows, m.cols, m.cells.iter().map(value_json).collect::<Vec<_>>()])),
                        None => noarr.push(json!(k)),
                    }
                }
                arrays |= arr.is_some() || had.is_some();
                seen.vals.insert(k, (val, arr));
            }
            // the spill map changes only with an array (or a full pass)
            let mut spill_out = Json::Null;
            if arrays {
                let spill: FxHashMap<u64, u64> = sh.spill.borrow().iter().map(|(k, (a, _))| (*k, *a)).collect();
                if spill != seen.spill || full || all_spills {
                    let mut v: Vec<(u64, u64)> = spill.iter().map(|(k, a)| (*k, *a)).collect();
                    v.sort_unstable();
                    spill_out = json!(v);
                }
                seen.spill = spill;
            }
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
        assert_eq!(vals, ["[1,15.0]", "[2,1.0]"], "C1 is a new cell (it was edited), though it was 1 before");
        assert_eq!(s["noarr"], json!([2]));
        assert_eq!(s["spill"], json!([]));
        // an incremental recalculation: only what it changed, and only the edited cell's dependants
        b.set_input(0, 1, 0, "7").expect("set");
        b.set_input(0, 1, 1, "=A2>0").expect("set");
        b.set_input(0, 1, 2, "=A1+0*A2").expect("set");
        b.recalc();
        m.changes(&b);
        b.set_input(0, 1, 0, "8").expect("set");
        b.recalc();
        assert_eq!(b.last_recalc(), crate::book::Recalc::Incremental);
        let next = m.changes(&b);
        assert_eq!(next["sheets"], json!([]), "B2 and C2 were recalculated, and are as they were");
        b.set_input(0, 1, 0, "-1").expect("set");
        b.recalc();
        assert_eq!(m.changes(&b)["sheets"], json!([{ "s": 0, "vals": [[16385, false]], "arrs": [], "noarr": [], "spill": null }]));
    }

    #[test]
    fn reports_cells_the_page_asks_for() {
        let mut b = Book::new(1);
        b.set_input(0, 0, 0, "=1+1").expect("set");
        b.set_input(0, 1, 0, "=SEQUENCE(2)").expect("set");
        b.recalc();
        let mut m = Mirror::new();
        m.changes(&b);
        // nothing changed, but the page replaced A1 and moved things: A1 is told, and the spill map
        let next = m.changes_with(&b, &[(0, 0)], true);
        assert_eq!(next["sheets"], json!([{ "s": 0, "vals": [[0, 2.0]], "arrs": [], "noarr": [0], "spill": [[32768, 16384]] }]));
        // a fresh cell with an array gets its array again
        let again = m.changes_with(&b, &[(0, 16384)], false);
        assert_eq!(again["sheets"][0]["arrs"], json!([[16384, 2, 1, [1.0, 2.0]]]));
    }
}
