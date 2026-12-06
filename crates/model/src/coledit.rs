// SPDX-License-Identifier: MIT OR Apache-2.0
//! Cell edits of a [`Table`]: an overlay on the stored (immutable) blocks.
//!
//! Every edit is appended to `edits.jsonl` in the table directory (one JSON object per line, flushed to disk
//! before the call returns) and kept in memory, keyed by column and physical row. All reads — screens, sort,
//! filter, find, export, the status bar — see the edited values: [`Table::decode_block`] and
//! [`Table::get_rows`] apply the overlay. The stored blocks are never rewritten here.

use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Write};
use std::path::Path;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::colstore::{Table, T_BLANK, T_BOOL, T_ERR, T_NUM, T_TEXT};
use crate::colview::ERRORS;

/// An edited cell's new value.
#[derive(Debug, Clone, PartialEq)]
pub enum CellValue {
    /// Cleared.
    Blank,
    /// A number.
    Num(f64),
    /// Text.
    Text(Arc<str>),
    /// TRUE / FALSE.
    Bool(bool),
    /// An error value (index into [`ERRORS`]).
    Err(u8),
}

impl CellValue {
    /// The tag of this value.
    pub fn tag(&self) -> u8 {
        match self {
            Self::Blank => T_BLANK,
            Self::Num(_) => T_NUM,
            Self::Text(_) => T_TEXT,
            Self::Bool(_) => T_BOOL,
            Self::Err(_) => T_ERR,
        }
    }

    /// The UI's value: number, string, boolean, `{e: "#N/A"}` or null.
    ///
    /// # Errors
    /// An unsupported value (an object other than an error, an array, a non-finite number).
    pub fn from_json(v: &serde_json::Value) -> Result<Self, String> {
        Ok(match v {
            serde_json::Value::Null => Self::Blank,
            serde_json::Value::Bool(b) => Self::Bool(*b),
            serde_json::Value::Number(n) => Self::Num(n.as_f64().filter(|x| x.is_finite()).ok_or("bad number")?),
            serde_json::Value::String(s) if s.is_empty() => Self::Blank,
            serde_json::Value::String(s) => Self::Text(Arc::from(s.as_str())),
            serde_json::Value::Object(o) => {
                let code = o.get("e").and_then(|e| e.as_str()).ok_or("unsupported cell value")?;
                let i = ERRORS.iter().position(|e| *e == code).ok_or_else(|| format!("unknown error value {code}"))?;
                Self::Err(u8::try_from(i).unwrap_or(2))
            }
            serde_json::Value::Array(_) => return Err("unsupported cell value".into()),
        })
    }
}

/// One line of `edits.jsonl`.
#[derive(Serialize, Deserialize)]
struct Line {
    /// Physical row.
    r: u64,
    /// Storage column.
    c: usize,
    /// Tag.
    t: u8,
    /// Number, 0/1 or error index.
    #[serde(default, skip_serializing_if = "is_zero")]
    v: f64,
    /// Text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    s: Option<String>,
}

#[allow(clippy::trivially_copy_pass_by_ref)]
fn is_zero(v: &f64) -> bool {
    *v == 0.0
}

/// The overlay: column -> physical row -> value.
#[derive(Debug, Default)]
pub struct Edits {
    pub(crate) by_col: HashMap<usize, BTreeMap<u64, CellValue>>,
    /// Lines in the log (edits ever made, including overwritten ones).
    pub(crate) logged: u64,
}

impl Edits {
    /// Reads `edits.jsonl` if present.
    pub(crate) fn load(dir: &Path) -> io::Result<Self> {
        let mut e = Self::default();
        let f = match File::open(dir.join("edits.jsonl")) {
            Ok(f) => f,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(e),
            Err(err) => return Err(err),
        };
        for line in BufReader::new(f).lines() {
            let line = line?;
            if line.trim().is_empty() {
                continue;
            }
            // a torn last line (crash while writing) is ignored; earlier lines are complete
            let Ok(l) = serde_json::from_str::<Line>(&line) else { continue };
            let v = match l.t {
                T_NUM => CellValue::Num(l.v),
                T_TEXT => CellValue::Text(Arc::from(l.s.unwrap_or_default().as_str())),
                #[allow(clippy::float_cmp)]
                T_BOOL => CellValue::Bool(l.v != 0.0),
                #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
                T_ERR => CellValue::Err(l.v as u8),
                _ => CellValue::Blank,
            };
            e.by_col.entry(l.c).or_default().insert(l.r, v);
            e.logged += 1;
        }
        Ok(e)
    }

    /// Whether any cell was ever edited.
    pub fn is_empty(&self) -> bool {
        self.by_col.values().all(BTreeMap::is_empty)
    }

    /// The edited value of (physical row, column), if edited.
    pub fn get(&self, row: u64, col: usize) -> Option<&CellValue> {
        self.by_col.get(&col).and_then(|m| m.get(&row))
    }

    /// Edited rows of `col` in `rows`.
    pub fn range(&self, col: usize, rows: std::ops::Range<u64>) -> impl Iterator<Item = (&u64, &CellValue)> {
        self.by_col.get(&col).into_iter().flat_map(move |m| m.range(rows.clone()))
    }
}

impl Table {
    /// Sets cells: `(display row, column, value)`. All are checked before any is written; the edits are on
    /// disk when this returns, and the calculated columns depending on them are recomputed for those rows.
    /// The sort order and filters are not re-applied (as in a spreadsheet: use Reapply).
    ///
    /// # Errors
    /// A row or column outside the table, a cell of a calculated column, or an I/O error writing the log.
    pub fn set_cells(&mut self, cells: &[(u64, usize, CellValue)]) -> io::Result<()> {
        let total = self.display_rows();
        let ncols = self.meta.cols.len();
        let bad = |m: String| io::Error::new(io::ErrorKind::InvalidInput, m);
        for (r, c, _) in cells {
            if *c >= ncols {
                return Err(bad(format!("column {c} is outside the table")));
            }
            if self.meta.cols[*c].formula.is_some() {
                let name = &self.meta.cols[*c].name;
                return Err(bad(format!(
                    "\"{name}\" is a calculated column; change its formula instead of editing cells."
                )));
            }
            if *r >= total {
                return Err(bad(format!("row {r} is outside the table")));
            }
        }
        // display rows -> physical rows
        let mut phys = Vec::with_capacity(cells.len());
        for (r, _, _) in cells {
            let p = match self.map_rows(*r, 1)? {
                Some(v) => u64::from(v[0]),
                None => *r,
            };
            phys.push(p);
        }
        // edits are kept by storage column (stable when columns are inserted or deleted)
        let items: Vec<(u64, usize, CellValue)> =
            cells.iter().zip(&phys).map(|((_, c, v), p)| (*p, self.sc(*c), v.clone())).collect();
        self.write_edits(&items)?;
        for (_, c, v) in cells {
            if v.tag() != T_BLANK {
                self.meta.cols[*c].mask |= 1 << v.tag();
            }
        }
        self.meta.save(&self.dir)?;
        let mut cols: Vec<usize> = cells.iter().map(|(_, c, _)| *c).collect();
        cols.sort_unstable();
        cols.dedup();
        self.recalc_after_edit(&cols, &phys)
    }

    /// Writes edits `(physical row, storage column, value)` to the log (on disk when this returns) and to the
    /// overlay. The caller updates column masks and saves `table.json`.
    /// Negative zero is stored as 0 (as v0 stores edits).
    pub(crate) fn write_edits(&mut self, items: &[(u64, usize, CellValue)]) -> io::Result<()> {
        if items.is_empty() {
            return Ok(());
        }
        let items: Vec<(u64, usize, CellValue)> = items
            .iter()
            .map(|(p, c, v)| match v {
                CellValue::Num(x) if *x == 0.0 => (*p, *c, CellValue::Num(0.0)),
                other => (*p, *c, other.clone()),
            })
            .collect();
        let items = &items[..];
        let mut out = String::new();
        for (p, c, v) in items {
            let (t, num, s) = match v {
                CellValue::Blank => (T_BLANK, 0.0, None),
                CellValue::Num(x) => (T_NUM, *x, None),
                CellValue::Text(x) => (T_TEXT, 0.0, Some(x.to_string())),
                CellValue::Bool(b) => (T_BOOL, if *b { 1.0 } else { 0.0 }, None),
                CellValue::Err(e) => (T_ERR, f64::from(*e), None),
            };
            out.push_str(&serde_json::to_string(&Line { r: *p, c: *c, t, v: num, s }).map_err(io::Error::other)?);
            out.push('\n');
        }
        let mut f = OpenOptions::new().create(true).append(true).open(self.dir.join("edits.jsonl"))?;
        f.write_all(out.as_bytes())?;
        f.sync_data()?;
        for (p, c, v) in items {
            self.edits.by_col.entry(*c).or_default().insert(*p, v.clone());
            self.edits.logged += 1;
        }
        if let Ok(mut fc) = self.find_cache.lock() {
            *fc = None;
        }
        Ok(())
    }

    /// Whether the table has cell edits.
    pub fn has_edits(&self) -> bool {
        !self.edits.is_empty()
    }
}

/// Whether `dir` holds a table with cell edits (without opening it).
pub fn dir_has_edits(dir: &Path) -> bool {
    fs::metadata(dir.join("edits.jsonl")).is_ok_and(|m| m.len() > 0)
}
