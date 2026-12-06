// SPDX-License-Identifier: MIT OR Apache-2.0
//! Sorting, filtering and per-column summaries of a [`Table`], with the semantics of the v0 data-table engine
//! (legacy/js/big/worker.js), so a table behaves the same whichever engine opened it.
//!
//! - **Display order.** A sort writes `order.u32`: for each display position, the physical row shown there.
//!   Filters write `view.u32`: the physical rows that pass, in display order, plus one bitset file per
//!   filtered column (`fbits-<col>.bits`) so a later sort can rebuild the view without re-evaluating filters,
//!   and the filter menu can list values "passing the other filters". [`Table::get_rows`] reads through them.
//! - **Sort order** (stable, multi-key): numbers < text (case-insensitive) < FALSE < TRUE < errors, blanks last
//!   in either direction; descending reverses everything but blanks. Ties keep the current display order.
//!   Text compares lower-cased by Unicode code point (v0 compares the first bytes as UTF-8 and the rest as
//!   UTF-16, which differs only between characters above U+FFFF and U+E000–U+FFFF).
//! - **Filters** compare displayed text (lower-cased), or numbers to within 15 significant digits. Columns in
//!   General format are displayed natively ([`numfmt::jsnum::display_general`]); for other formats the caller
//!   supplies the display text of each distinct number ([`Table::filter_display_needs`]).

// Byte- and row-level loops use short names (i, n, p, b, k) as in the v0 source.
#![allow(clippy::many_single_char_names, clippy::similar_names, clippy::items_after_statements, clippy::too_many_lines)]

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use numfmt::jsnum::{display_general, js_string, num_eq, value_text};
use rayon::prelude::*;
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::colstore::{
    f64_at, read_at, uint_at, Aggregate, ColPayload, DictData, RowsPayload, Table, BLANK_F64, T_BLANK, T_BOOL, T_ERR,
    T_NUM, T_TEXT,
};

/// Error values, by the index stored in error cells.
pub const ERRORS: [&str; 10] =
    ["#NULL!", "#DIV/0!", "#VALUE!", "#REF!", "#NAME?", "#NUM!", "#N/A", "#SPILL!", "#CALC!", "#GETTING_DATA"];

/// One sort key.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct SortKey {
    /// Column index.
    pub col: usize,
    /// Ascending (A to Z, smallest to largest).
    #[serde(default = "yes")]
    pub asc: bool,
}

fn yes() -> bool {
    true
}

/// Progress reporting and cancellation for long operations.
pub struct Control<'a> {
    /// Called with (done, total) work units.
    pub progress: &'a (dyn Fn(u64, u64) + Sync),
    /// Set to stop; the operation then fails with `Interrupted` and leaves the table unchanged.
    pub cancel: &'a AtomicBool,
}

impl Control<'_> {
    pub(crate) fn check(&self) -> io::Result<()> {
        if self.cancel.load(Ordering::Relaxed) {
            Err(io::Error::new(io::ErrorKind::Interrupted, "cancelled"))
        } else {
            Ok(())
        }
    }
}

/// One column of one block, decoded.
pub(crate) struct BlockCol {
    pub(crate) tags: Vec<u8>,
    /// Numbers; 0/1 for booleans; the error index for errors.
    pub(crate) nums: Vec<f64>,
    /// Dictionary index for text cells.
    pub(crate) idx: Vec<u32>,
    pub(crate) dict: Option<Arc<DictData>>,
}

/// A value in a column summary ([`Table::distinct`]).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct DistinctValue {
    /// Displayed text; `None` for a number in a column with a non-General format (the caller formats `num`).
    pub display: Option<String>,
    /// The number, for number entries.
    pub num: Option<f64>,
    /// Rows with this value.
    pub count: u64,
}

/// Result of [`Table::distinct`].
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Distinct {
    /// Values in filter-menu order: numbers, text, booleans, errors, then blank.
    pub values: Vec<DistinctValue>,
    /// More distinct values exist than were listed.
    pub truncated: bool,
}

/// The text of an error cell (its stored index), `#VALUE!` if unknown.
pub(crate) fn error_name(v: f64) -> &'static str {
    // error indexes are small non-negative integers
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let i = v as usize;
    ERRORS.get(i).copied().unwrap_or("#VALUE!")
}

fn bad(msg: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, msg.into())
}

fn to_usize(x: u64) -> usize {
    usize::try_from(x).unwrap_or(usize::MAX)
}

/// Sort key bits of a number: unsigned order equals numeric order (-0 sorts as 0).
fn num_bits(v: f64) -> u64 {
    let b = if v == 0.0 { 0 } else { v.to_bits() };
    if b >> 63 == 1 {
        !b
    } else {
        b | (1 << 63)
    }
}

// ------------------------------------------------------------------------------------------------
// Files

pub(crate) fn write_u32s(dir: &Path, name: &str, v: &[u32]) -> io::Result<()> {
    let tmp = dir.join(format!("{name}.tmp"));
    {
        let mut w = io::BufWriter::with_capacity(1 << 20, File::create(&tmp)?);
        for chunk in v.chunks(1 << 16) {
            let mut b = Vec::with_capacity(chunk.len() * 4);
            for x in chunk {
                b.extend_from_slice(&x.to_le_bytes());
            }
            w.write_all(&b)?;
        }
        w.flush()?;
        w.get_ref().sync_data()?;
    }
    fs::rename(tmp, dir.join(name))
}

fn write_bits(dir: &Path, name: &str, bits: &[u64]) -> io::Result<()> {
    let tmp = dir.join(format!("{name}.tmp"));
    let mut b = Vec::with_capacity(bits.len() * 8);
    for x in bits {
        b.extend_from_slice(&x.to_le_bytes());
    }
    fs::write(&tmp, b)?;
    fs::rename(tmp, dir.join(name))
}

fn read_bits(dir: &Path, name: &str) -> io::Result<Vec<u64>> {
    let b = fs::read(dir.join(name))?;
    Ok(b.chunks_exact(8).map(|c| u64::from_le_bytes([c[0], c[1], c[2], c[3], c[4], c[5], c[6], c[7]])).collect())
}

fn bit(bits: &[u64], p: usize) -> bool {
    bits[p >> 6] >> (p & 63) & 1 == 1
}

fn fbits_name(col: usize) -> String {
    format!("fbits-{col}.bits")
}

// ------------------------------------------------------------------------------------------------
// Filters

/// A parsed column filter (v0 `buildPredicate`).
struct Pred {
    values: Option<HashSet<String>>,
    cond: Option<Cond>,
}

struct Cond {
    op: String,
    numeric: bool,
    nv: f64,
    sv: String,
    wild: Option<Regex>,
}

/// ECMAScript `/^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?\s*$/` (v0 `isNumericString`).
fn is_numeric_string(s: &str) -> bool {
    let t = numfmt::input::js_trim(s);
    let b = t.as_bytes();
    let mut i = usize::from(matches!(b.first(), Some(b'+' | b'-')));
    let int0 = i;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    let int_digits = i - int0;
    let mut frac_digits = 0;
    if i < b.len() && b[i] == b'.' {
        i += 1;
        let f0 = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        frac_digits = i - f0;
    }
    if int_digits == 0 && frac_digits == 0 {
        return false;
    }
    if i < b.len() && (b[i] == b'e' || b[i] == b'E') {
        i += 1;
        if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
            i += 1;
        }
        let e0 = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == e0 {
            return false;
        }
    }
    i == b.len()
}

/// v0 `FH.wildcardToRegex`: `*` and `?` with `~` escapes, whole text, case-insensitive.
fn wildcard_regex(pat: &str) -> Option<Regex> {
    Regex::new(&format!("(?is)^{}$", wildcard_body(pat))).ok()
}

/// The pattern of v0 `FH.wildcardToRegex` without anchors or flags: `*` any text, `?` one character, `~`
/// escapes them.
pub(crate) fn wildcard_body(pat: &str) -> String {
    let cs: Vec<char> = pat.chars().collect();
    let mut re = String::new();
    let mut i = 0;
    while i < cs.len() {
        let ch = cs[i];
        if ch == '~' && i + 1 < cs.len() && matches!(cs[i + 1], '*' | '?' | '~') {
            re.push_str(&regex::escape(&cs[i + 1].to_string()));
            i += 2;
            continue;
        }
        match ch {
            '*' => re.push_str(".*"),
            '?' => re.push('.'),
            _ => re.push_str(&regex::escape(&ch.to_string())),
        }
        i += 1;
    }
    re
}

/// v0 `FH.hasWildcard`: a `*` or `?` not escaped with `~`.
pub(crate) fn has_wildcard(s: &str) -> bool {
    let cs: Vec<char> = s.chars().collect();
    cs.iter().enumerate().any(|(i, &c)| (c == '*' || c == '?') && (i == 0 || cs[i - 1] != '~'))
}

impl Pred {
    fn parse(f: &serde_json::Value) -> io::Result<Self> {
        let values = match f.get("values") {
            Some(serde_json::Value::Array(a)) => Some(
                a.iter()
                    .map(|v| match v {
                        serde_json::Value::Null => String::new(),
                        serde_json::Value::String(s) => s.to_lowercase(),
                        other => other.to_string().to_lowercase(),
                    })
                    .collect(),
            ),
            None | Some(serde_json::Value::Null) => None,
            Some(_) => return Err(bad("filter values must be a list")),
        };
        let cond = match f.get("cond") {
            Some(c) if c.get("op").and_then(|o| o.as_str()).is_some_and(|o| !o.is_empty()) => {
                let op = c["op"].as_str().unwrap_or_default().to_string();
                let raw = c.get("v").cloned().unwrap_or(serde_json::Value::Null);
                let (num_like, nv) = match &raw {
                    serde_json::Value::Number(n) => (true, n.as_f64().unwrap_or(0.0)),
                    serde_json::Value::String(s) if is_numeric_string(s) => {
                        (true, numfmt::input::js_trim(s).parse::<f64>().unwrap_or(0.0))
                    }
                    _ => (false, 0.0),
                };
                let numeric = num_like && matches!(op.as_str(), "gt" | "lt" | "ge" | "le" | "eq" | "ne");
                let sv = match &raw {
                    serde_json::Value::Null => String::new(),
                    serde_json::Value::String(s) => s.to_lowercase(),
                    serde_json::Value::Number(n) => js_string(n.as_f64().unwrap_or(0.0)).to_lowercase(),
                    other => other.to_string().to_lowercase(),
                };
                let wild = if (op == "eq" || op == "ne") && has_wildcard(&sv) { wildcard_regex(&sv) } else { None };
                Some(Cond { op, numeric, nv: if numeric { nv } else { 0.0 }, sv, wild })
            }
            _ => None,
        };
        Ok(Self { values, cond })
    }

    /// Whether number cells need their displayed text to be judged.
    fn needs_number_display(&self) -> bool {
        self.values.is_some() || self.cond.as_ref().is_some_and(|c| !c.numeric)
    }

    /// v0 `cond(tag, v)`; `disp` is the lower-cased displayed text (computed only when needed).
    fn cond_ok(&self, tag: u8, v: f64, disp: &mut dyn FnMut() -> String) -> bool {
        let Some(c) = &self.cond else { return true };
        let op = c.op.as_str();
        if tag == T_BLANK {
            return op == "ne" || op == "notContains" || (op == "eq" && c.sv.is_empty());
        }
        if c.numeric && tag == T_NUM {
            return match op {
                "gt" => v > c.nv && !num_eq(v, c.nv),
                "lt" => v < c.nv && !num_eq(v, c.nv),
                "ge" => v >= c.nv || num_eq(v, c.nv),
                "le" => v <= c.nv || num_eq(v, c.nv),
                "eq" => num_eq(v, c.nv),
                "ne" => !num_eq(v, c.nv),
                _ => false,
            };
        }
        let t = disp();
        match op {
            "eq" => c.wild.as_ref().map_or(t == c.sv, |w| w.is_match(&t)),
            "ne" => c.wild.as_ref().map_or(t != c.sv, |w| !w.is_match(&t)),
            "contains" => t.contains(&c.sv),
            "notContains" => !t.contains(&c.sv),
            "begins" => t.starts_with(&c.sv),
            "ends" => t.ends_with(&c.sv),
            "gt" => !c.numeric && tag == T_TEXT && t > c.sv,
            "lt" => !c.numeric && tag == T_TEXT && t < c.sv,
            "ge" => !c.numeric && tag == T_TEXT && t >= c.sv,
            "le" => !c.numeric && tag == T_TEXT && t <= c.sv,
            _ => false,
        }
    }

    /// The whole predicate for one cell; `disp` gives the lower-cased displayed text.
    fn test(&self, tag: u8, v: f64, disp: &mut dyn FnMut() -> String) -> bool {
        if let Some(vals) = &self.values {
            let d = if tag == T_BLANK { String::new() } else { disp() };
            if !vals.contains(&d) {
                return false;
            }
        }
        self.cond_ok(tag, v, disp)
    }
}

/// How numbers of one column are displayed: General natively, otherwise from a caller-supplied map.
enum NumDisplay<'a> {
    General,
    Map(&'a HashMap<u64, String>),
    /// Not needed by the filter.
    Unused,
}

impl NumDisplay<'_> {
    fn text(&self, v: f64) -> io::Result<String> {
        match self {
            Self::General | Self::Unused => Ok(display_general(v)),
            Self::Map(m) => m
                .get(&v.to_bits())
                .cloned()
                .ok_or_else(|| bad("a displayed value needed by the filter was not supplied")),
        }
    }
}

fn is_general(nf: Option<&str>) -> bool {
    nf.is_none_or(|f| f.is_empty() || f == "General")
}

// ------------------------------------------------------------------------------------------------

impl Table {
    /// Decodes one column of one block, with cell edits applied.
    pub(crate) fn decode_block(&self, bi: usize, col: usize) -> io::Result<BlockCol> {
        let col = self.sc(col);
        let mut bc = self.decode_stored(bi, col)?;
        let b = &self.meta.blocks[bi];
        let (r0, r1) = (b.row0, b.row0 + u64::from(b.rows));
        let mut extra: Vec<Arc<str>> = Vec::new();
        let base = bc.dict.as_ref().map_or(0, |d| d.len());
        for (p, v) in self.edits.range(col, r0..r1) {
            let i = to_usize(p - r0);
            bc.tags[i] = v.tag();
            bc.nums[i] = 0.0;
            match v {
                crate::coledit::CellValue::Num(x) => bc.nums[i] = *x,
                crate::coledit::CellValue::Bool(x) => bc.nums[i] = if *x { 1.0 } else { 0.0 },
                crate::coledit::CellValue::Err(e) => bc.nums[i] = f64::from(*e),
                crate::coledit::CellValue::Text(s) => {
                    if bc.idx.len() < bc.tags.len() {
                        bc.idx = vec![0; bc.tags.len()];
                    }
                    bc.idx[i] = u32::try_from(base + extra.len()).unwrap_or(u32::MAX);
                    extra.push(Arc::clone(s));
                }
                crate::coledit::CellValue::Blank => {}
            }
        }
        if !extra.is_empty() {
            // the block's dictionary plus the edited texts
            let (mut offsets, mut bytes) =
                bc.dict.as_ref().map_or_else(|| (vec![0u32], Vec::new()), |d| (d.offsets.clone(), d.bytes.clone()));
            for s in &extra {
                bytes.extend_from_slice(s.as_bytes());
                offsets.push(u32::try_from(bytes.len()).unwrap_or(u32::MAX));
            }
            bc.dict = Some(Arc::new(DictData { offsets, bytes }));
        }
        Ok(bc)
    }

    /// Decodes storage column `col` of one block as stored (without edits).
    fn decode_stored(&self, bi: usize, col: usize) -> io::Result<BlockCol> {
        let b = &self.meta.blocks[bi];
        let n = b.rows as usize;
        let mut out = BlockCol { tags: vec![T_BLANK; n], nums: vec![0.0; n], idx: Vec::new(), dict: None };
        let Some(seg) = b.cols.get(col) else { return Ok(out) };
        if seg.k == 0 {
            return Ok(out);
        }
        let f = self.file(seg.file_of(b))?;
        match seg.k {
            1 => {
                let mut buf = vec![0u8; n * 8];
                read_at(&f, &mut buf, seg.o)?;
                for i in 0..n {
                    let bits = f64_at(&buf, i);
                    if bits != BLANK_F64 {
                        out.tags[i] = T_NUM;
                        out.nums[i] = f64::from_bits(bits);
                    }
                }
            }
            2 => {
                let w = usize::from(seg.w);
                let blank = (1u64 << (8 * u32::from(seg.w))) - 1;
                let mut buf = vec![0u8; n * w];
                read_at(&f, &mut buf, seg.o)?;
                for i in 0..n {
                    let x = uint_at(&buf, i, seg.w);
                    if x != blank {
                        out.tags[i] = T_NUM;
                        #[allow(clippy::cast_precision_loss, clippy::cast_possible_wrap)]
                        let v = seg.base.wrapping_add(x as i64) as f64;
                        out.nums[i] = v;
                    }
                }
            }
            3 => {
                let w = usize::from(seg.w);
                let mut buf = vec![0u8; n * w];
                read_at(&f, &mut buf, seg.o)?;
                out.idx = vec![0; n];
                for i in 0..n {
                    let x = uint_at(&buf, i, seg.w);
                    if x != 0 {
                        out.tags[i] = T_TEXT;
                        out.idx[i] = u32::try_from(x - 1).unwrap_or(0);
                    }
                }
                out.dict = Some(self.dict(bi, col, &f, seg.d)?);
            }
            4 => {
                read_at(&f, &mut out.tags, seg.o)?;
                let mut vals = vec![0u8; n * 8];
                read_at(&f, &mut vals, seg.o + n as u64)?;
                out.idx = vec![0; n];
                for i in 0..n {
                    let x = f64_at(&vals, i);
                    match out.tags[i] {
                        T_NUM => out.nums[i] = f64::from_bits(x),
                        T_TEXT => out.idx[i] = u32::try_from(x).unwrap_or(0),
                        #[allow(clippy::cast_precision_loss)]
                        T_BOOL | T_ERR => out.nums[i] = x as f64,
                        _ => {}
                    }
                }
                if seg.d != 0 {
                    out.dict = Some(self.dict(bi, col, &f, seg.d)?);
                }
            }
            k => return Err(io::Error::new(io::ErrorKind::InvalidData, format!("unknown segment encoding {k}"))),
        }
        Ok(out)
    }

    /// Rows currently displayed (after filters and deletions).
    pub fn display_rows(&self) -> u64 {
        self.meta.view_rows.unwrap_or_else(|| self.live_rows())
    }

    /// Rows in the table (not deleted), filtered or not.
    pub fn live_rows(&self) -> u64 {
        self.meta.live.unwrap_or(self.meta.rows)
    }

    pub(crate) fn has_order(&self) -> bool {
        self.meta.sort.is_some() || self.meta.order
    }

    /// The display order of every live row (physical rows), or `None` for the stored order.
    pub(crate) fn read_order(&self) -> io::Result<Option<Vec<u32>>> {
        if self.has_order() {
            self.read_u32s("order.u32", 0, to_usize(self.live_rows())).map(Some)
        } else {
            Ok(None)
        }
    }

    pub(crate) fn read_u32s(&self, name: &str, start: u64, count: usize) -> io::Result<Vec<u32>> {
        let f = File::open(self.dir.join(name))?;
        let mut buf = vec![0u8; count * 4];
        read_at(&f, &mut buf, start * 4)?;
        Ok(buf.chunks_exact(4).map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect())
    }

    /// Physical rows shown at display rows `row0..row0+count`, or `None` when display order is the stored
    /// order (no sort or filter).
    ///
    /// # Errors
    /// I/O errors reading the order/view files.
    pub fn map_rows(&self, row0: u64, count: usize) -> io::Result<Option<Vec<u32>>> {
        if self.meta.view_rows.is_some() {
            self.read_u32s("view.u32", row0, count).map(Some)
        } else if self.has_order() {
            self.read_u32s("order.u32", row0, count).map(Some)
        } else {
            Ok(None)
        }
    }

    /// Reads up to `count` displayed rows from display row `row0`, columns `col0..=col1`, clamped.
    ///
    /// # Errors
    /// I/O errors from the table files.
    pub fn get_rows(&self, row0: u64, count: usize, col0: usize, col1: usize) -> io::Result<RowsPayload> {
        let total = self.display_rows();
        let row0 = row0.min(total);
        let count = count.min(to_usize(total - row0));
        let Some(phys) = self.map_rows(row0, count)? else {
            let mut p = self.get_rows_physical(row0, count, col0, col1)?;
            self.apply_edits(&mut p, |i| row0 + i as u64);
            return Ok(p);
        };
        let ncols = self.meta.cols.len();
        let col1 = col1.min(ncols.saturating_sub(1));
        let mut cols: Vec<ColPayload> =
            (col0..=col1).map(|_| ColPayload { t: vec![T_BLANK; count], v: vec![0.0; count], s: None }).collect();
        if count == 0 || ncols == 0 || col0 > col1 {
            return Ok(RowsPayload { row0, count, col0, cols: if ncols == 0 { Vec::new() } else { cols } });
        }
        // group the requested rows by block; dense groups are read as one span, sparse ones cell by cell
        // (text through point lookups, so a sorted screen doesn't load a dictionary per block); blocks in
        // parallel
        let mut by_pos: Vec<(u32, usize)> = phys.iter().copied().zip(0..).collect();
        by_pos.sort_unstable();
        let mut groups: Vec<(usize, std::ops::Range<usize>)> = Vec::new();
        let mut g = 0;
        while g < by_pos.len() {
            let p0 = u64::from(by_pos[g].0);
            let bi = self.meta.blocks.partition_point(|b| b.row0 + u64::from(b.rows) <= p0);
            let bend = self.meta.blocks[bi].row0 + u64::from(self.meta.blocks[bi].rows);
            let mut h = g;
            while h < by_pos.len() && u64::from(by_pos[h].0) < bend {
                h += 1;
            }
            groups.push((bi, g..h));
            g = h;
        }
        type Cells = Vec<(usize, usize, u8, f64, Option<String>)>;
        let parts: Vec<Cells> = groups
            .into_par_iter()
            .map(|(bi, range)| -> io::Result<Cells> {
                let group = &by_pos[range];
                let b = &self.meta.blocks[bi];
                let first = to_usize(u64::from(group[0].0) - b.row0);
                let last = to_usize(u64::from(group[group.len() - 1].0) - b.row0);
                let span = last - first + 1;
                let mut out: Cells = Vec::with_capacity(group.len() * (col1 - col0 + 1));
                for (j, c) in (col0..=col1).enumerate() {
                    let c = self.sc(c);
                    let Some(seg) = b.cols.get(c) else { continue };
                    if seg.k == 0 {
                        continue;
                    }
                    let f = self.file(seg.file_of(b))?;
                    if span <= 16 * group.len() {
                        let mut tmp = ColPayload { t: vec![T_BLANK; span], v: vec![0.0; span], s: None };
                        self.read_segment(bi, c, &f, seg, b.rows as usize, first, span, &mut tmp, 0)?;
                        for &(p, out_i) in group {
                            let k = to_usize(u64::from(p) - b.row0) - first;
                            let s = tmp.s.as_ref().and_then(|s| s[k].clone());
                            out.push((j, out_i, tmp.t[k], tmp.v[k], s));
                        }
                    } else {
                        for &(p, out_i) in group {
                            let k = to_usize(u64::from(p) - b.row0);
                            let (t, v, s) = self.read_point(bi, c, &f, seg, b.rows as usize, k)?;
                            out.push((j, out_i, t, v, s));
                        }
                    }
                }
                Ok(out)
            })
            .collect::<io::Result<_>>()?;
        for part in parts {
            for (j, i, t, v, s) in part {
                let col = &mut cols[j];
                col.t[i] = t;
                col.v[i] = v;
                if let Some(s) = s {
                    col.s.get_or_insert_with(|| vec![None; count])[i] = Some(s);
                }
            }
        }
        let mut payload = RowsPayload { row0, count, col0, cols };
        self.apply_edits(&mut payload, |i| u64::from(phys[i]));
        Ok(payload)
    }

    /// Replaces cells of a payload with their edits; `phys(i)` is the physical row of output row `i`.
    fn apply_edits(&self, p: &mut RowsPayload, phys: impl Fn(usize) -> u64) {
        if self.edits.is_empty() {
            return;
        }
        let count = p.count;
        for (j, col) in p.cols.iter_mut().enumerate() {
            let c = self.sc(p.col0 + j);
            let Some(m) = self.edits.by_col.get(&c) else { continue };
            if m.is_empty() {
                continue;
            }
            for i in 0..count {
                let Some(v) = m.get(&phys(i)) else { continue };
                col.t[i] = v.tag();
                col.v[i] = 0.0;
                if let Some(s) = col.s.as_mut() {
                    s[i] = None;
                }
                match v {
                    crate::coledit::CellValue::Num(x) => col.v[i] = *x,
                    crate::coledit::CellValue::Bool(x) => col.v[i] = if *x { 1.0 } else { 0.0 },
                    crate::coledit::CellValue::Err(e) => col.v[i] = f64::from(*e),
                    crate::coledit::CellValue::Text(s) => {
                        col.s.get_or_insert_with(|| vec![None; count])[i] = Some(s.to_string());
                    }
                    crate::coledit::CellValue::Blank => {}
                }
            }
        }
    }

    /// One cell, read with the fewest bytes: text is looked up in the block dictionary entry by entry unless
    /// the whole dictionary is already cached.
    fn read_point(
        &self,
        bi: usize,
        c: usize,
        f: &File,
        seg: &crate::colstore::SegMeta,
        block_rows: usize,
        k: usize,
    ) -> io::Result<(u8, f64, Option<String>)> {
        let text_at = |ix: u64| -> io::Result<String> {
            if let Some(d) = self.cached_dict(bi, c) {
                return Ok(d.get(ix));
            }
            let mut n = [0u8; 4];
            read_at(f, &mut n, seg.d)?;
            let count = u64::from(u32::from_le_bytes(n));
            if ix >= count {
                return Ok(String::new());
            }
            let mut pair = [0u8; 8];
            read_at(f, &mut pair, seg.d + 4 + ix * 4)?;
            let a = u64::from(u32::from_le_bytes([pair[0], pair[1], pair[2], pair[3]]));
            let z = u64::from(u32::from_le_bytes([pair[4], pair[5], pair[6], pair[7]]));
            let mut bytes = vec![0u8; to_usize(z.saturating_sub(a))];
            read_at(f, &mut bytes, seg.d + 4 + (count + 1) * 4 + a)?;
            Ok(String::from_utf8_lossy(&bytes).into_owned())
        };
        match seg.k {
            3 => {
                let w = usize::from(seg.w);
                let mut b = [0u8; 8];
                read_at(f, &mut b[..w], seg.o + (k * w) as u64)?;
                let x = uint_at(&b, 0, seg.w);
                if x == 0 {
                    Ok((T_BLANK, 0.0, None))
                } else {
                    Ok((T_TEXT, 0.0, Some(text_at(x - 1)?)))
                }
            }
            4 => {
                let mut tag = [0u8; 1];
                read_at(f, &mut tag, seg.o + k as u64)?;
                let mut vb = [0u8; 8];
                read_at(f, &mut vb, seg.o + block_rows as u64 + k as u64 * 8)?;
                let x = u64::from_le_bytes(vb);
                match tag[0] {
                    T_NUM => Ok((T_NUM, f64::from_bits(x), None)),
                    T_TEXT => Ok((T_TEXT, 0.0, Some(text_at(x)?))),
                    #[allow(clippy::cast_precision_loss)]
                    t @ (T_BOOL | T_ERR) => Ok((t, x as f64, None)),
                    _ => Ok((T_BLANK, 0.0, None)),
                }
            }
            _ => {
                let mut tmp = ColPayload { t: vec![T_BLANK; 1], v: vec![0.0; 1], s: None };
                self.read_segment(bi, c, f, seg, block_rows, k, 1, &mut tmp, 0)?;
                Ok((tmp.t[0], tmp.v[0], None))
            }
        }
    }

    /// Status-bar statistics for column `col` over display rows `row0..=row1` (v0 `aggregate`: up to 200,000
    /// rows are summed in display order, larger ranges in stored order).
    ///
    /// # Errors
    /// I/O errors from the table files.
    pub fn aggregate(&self, col: usize, row0: u64, row1: u64) -> io::Result<Aggregate> {
        let total = self.display_rows();
        if total == 0 || row1 < row0 || row0 >= total {
            return Ok(Aggregate::default());
        }
        let row1 = row1.min(total - 1);
        let n = to_usize(row1 - row0 + 1);
        let edited = self.edits.by_col.get(&self.sc(col)).is_some_and(|m| !m.is_empty());
        let identity = self.map_rows(0, 0)?.is_none();
        if identity && !edited {
            return self.aggregate_physical(col, row0, row1);
        }
        let mut acc = Acc::default();
        if n <= 200_000 {
            for start in (0..n).step_by(10_000) {
                let k = (n - start).min(10_000);
                let p = self.get_rows(row0 + start as u64, k, col, col)?;
                if let Some(c) = p.cols.first() {
                    for i in 0..k {
                        acc.add(c.t[i], c.v[i]);
                    }
                }
            }
        } else {
            let mut bits = vec![0u64; to_usize(self.meta.rows).div_ceil(64)];
            match self.map_rows(row0, n)? {
                Some(phys) => {
                    for p in phys {
                        bits[(p >> 6) as usize] |= 1 << (p & 63);
                    }
                }
                None => {
                    for p in to_usize(row0)..=to_usize(row1) {
                        bits[p >> 6] |= 1 << (p & 63);
                    }
                }
            }
            for bi in 0..self.meta.blocks.len() {
                let b0 = to_usize(self.meta.blocks[bi].row0);
                let bc = self.decode_block(bi, col)?;
                for i in 0..bc.tags.len() {
                    if bit(&bits, b0 + i) {
                        acc.add(bc.tags[i], bc.nums[i]);
                    }
                }
            }
        }
        Ok(acc.finish())
    }

    // --------------------------------------------------------------------------------------------
    // Sort

    /// Dense sort rank of every physical row for one key (blanks get `u32::MAX`).
    fn sort_ranks(&self, key: SortKey, ctl: &Control) -> io::Result<Vec<u32>> {
        let nb = self.meta.blocks.len();
        // pass 1: the distinct values of each class
        struct Seen {
            nums: Vec<u64>,
            texts: Vec<String>,
        }
        let seen: Vec<Seen> = (0..nb)
            .into_par_iter()
            .map(|bi| -> io::Result<Seen> {
                ctl.check()?;
                let bc = self.decode_block(bi, key.col)?;
                let mut s = Seen { nums: Vec::new(), texts: Vec::new() };
                let mut used = vec![false; bc.dict.as_ref().map_or(0, |d| d.len())];
                for i in 0..bc.tags.len() {
                    match bc.tags[i] {
                        T_NUM => s.nums.push(num_bits(bc.nums[i])),
                        T_TEXT => {
                            if let Some(u) = used.get_mut(bc.idx[i] as usize) {
                                *u = true;
                            }
                        }
                        _ => {}
                    }
                }
                s.nums.sort_unstable();
                s.nums.dedup();
                if let Some(d) = &bc.dict {
                    for (k, u) in used.iter().enumerate() {
                        if *u {
                            s.texts.push(String::from_utf8_lossy(d.bytes_of(k)).to_lowercase());
                        }
                    }
                }
                Ok(s)
            })
            .collect::<io::Result<_>>()?;
        (ctl.progress)(1, 4);
        let mut nums: Vec<u64> = seen.iter().flat_map(|s| s.nums.iter().copied()).collect();
        nums.par_sort_unstable();
        nums.dedup();
        let mut texts: Vec<String> = seen.iter().flat_map(|s| s.texts.iter().cloned()).collect();
        texts.par_sort_unstable();
        texts.dedup();
        drop(seen);
        let text_rank: HashMap<&str, u32> =
            texts.iter().enumerate().map(|(i, t)| (t.as_str(), u32::try_from(i).unwrap_or(u32::MAX))).collect();
        let (nn, nt) = (nums.len() as u64, texts.len() as u64);
        // rank layout ascending: numbers, texts, FALSE, TRUE, errors; descending reverses it
        let total = nn + nt + 3;
        if total >= u64::from(u32::MAX) {
            return Err(bad("too many distinct values to sort"));
        }
        let rank_of = |class: u8, within: u64| -> u32 {
            let asc = match class {
                0 => within,
                1 => nn + within,
                2 => nn + nt + within, // within: 0 = FALSE, 1 = TRUE
                _ => nn + nt + 2,
            };
            let r = if key.asc { asc } else { total - 1 - asc };
            u32::try_from(r).unwrap_or(u32::MAX - 1)
        };
        (ctl.progress)(2, 4);
        // pass 2: rank of every row
        let mut ranks = vec![u32::MAX; to_usize(self.meta.rows)];
        let mut slices: Vec<(usize, &mut [u32])> = Vec::with_capacity(nb);
        let mut rest: &mut [u32] = &mut ranks;
        for (bi, b) in self.meta.blocks.iter().enumerate() {
            let (a, r) = rest.split_at_mut(b.rows as usize);
            slices.push((bi, a));
            rest = r;
        }
        slices.into_par_iter().try_for_each(|(bi, out)| -> io::Result<()> {
            ctl.check()?;
            let bc = self.decode_block(bi, key.col)?;
            let mut memo: Vec<u32> = vec![u32::MAX; bc.dict.as_ref().map_or(0, |d| d.len())];
            for i in 0..out.len() {
                out[i] = match bc.tags[i] {
                    T_NUM => {
                        let k = num_bits(bc.nums[i]);
                        rank_of(0, nums.binary_search(&k).unwrap_or(0) as u64)
                    }
                    T_TEXT => {
                        let ix = bc.idx[i] as usize;
                        if memo.get(ix).copied().unwrap_or(u32::MAX) == u32::MAX {
                            let s = bc.dict.as_ref().map(|d| String::from_utf8_lossy(d.bytes_of(ix)).to_lowercase());
                            let w = s.and_then(|s| text_rank.get(s.as_str()).copied()).unwrap_or(0);
                            if let Some(m) = memo.get_mut(ix) {
                                *m = rank_of(1, u64::from(w));
                            }
                        }
                        memo.get(ix).copied().unwrap_or(0)
                    }
                    T_BOOL => rank_of(2, u64::from(bc.nums[i] != 0.0)),
                    T_ERR => rank_of(3, 0),
                    _ => u32::MAX,
                };
            }
            Ok(())
        })?;
        (ctl.progress)(3, 4);
        Ok(ranks)
    }

    /// Sorts the table by `keys` (stable; ties keep the current display order), then re-applies the filters.
    ///
    /// # Errors
    /// Bad keys, I/O errors, or `Interrupted` when cancelled (the table is then unchanged).
    pub fn sort(&mut self, keys: &[SortKey], ctl: &Control) -> io::Result<()> {
        let ncols = self.meta.cols.len();
        if keys.is_empty() || keys.iter().any(|k| k.col >= ncols) {
            return Err(bad("invalid sort keys"));
        }
        if u32::try_from(self.meta.rows).is_err() {
            return Err(bad("tables over 4 billion rows can't be sorted yet"));
        }
        // the live rows in their current display order; a row's position there breaks ties (stable sort)
        let old_order: Option<Vec<u32>> = self.read_order()?;
        let live = to_usize(self.live_rows());
        let phys = |pos: usize| -> usize { old_order.as_ref().map_or(pos, |o| o[pos] as usize) };
        let pos32 = |pos: usize| -> u32 { u32::try_from(pos).unwrap_or(0) };
        let positions: Vec<u32> = match keys.len() {
            1 => {
                let r = self.sort_ranks(keys[0], ctl)?;
                let mut packed: Vec<u64> =
                    (0..live).into_par_iter().map(|q| (u64::from(r[phys(q)]) << 32) | u64::from(pos32(q))).collect();
                drop(r);
                ctl.check()?;
                packed.par_sort_unstable();
                packed.into_par_iter().map(|x| (x & 0xFFFF_FFFF) as u32).collect()
            }
            2 | 3 => {
                let rs: Vec<Vec<u32>> = keys.iter().map(|k| self.sort_ranks(*k, ctl)).collect::<io::Result<_>>()?;
                let mut packed: Vec<u128> = (0..live)
                    .into_par_iter()
                    .map(|q| {
                        let p = phys(q);
                        let mut x: u128 = 0;
                        for r in &rs {
                            x = (x << 32) | u128::from(r[p]);
                        }
                        if rs.len() == 2 {
                            x <<= 32;
                        }
                        (x << 32) | u128::from(pos32(q))
                    })
                    .collect();
                drop(rs);
                ctl.check()?;
                packed.par_sort_unstable();
                packed.into_par_iter().map(|x| (x & 0xFFFF_FFFF) as u32).collect()
            }
            _ => {
                // positions, compared by every key, then by the position itself
                let rs: Vec<Vec<u32>> = keys.iter().map(|k| self.sort_ranks(*k, ctl)).collect::<io::Result<_>>()?;
                let mut qs: Vec<u32> = (0..live).map(pos32).collect();
                ctl.check()?;
                qs.par_sort_unstable_by(|&a, &b| {
                    let (pa, pb) = (phys(a as usize), phys(b as usize));
                    for r in &rs {
                        let c = r[pa].cmp(&r[pb]);
                        if c.is_ne() {
                            return c;
                        }
                    }
                    a.cmp(&b)
                });
                qs
            }
        };
        // positions -> physical rows
        let order: Vec<u32> = positions.into_par_iter().map(|q| u32::try_from(phys(q as usize)).unwrap_or(0)).collect();
        ctl.check()?;
        write_u32s(&self.dir, "order.u32", &order)?;
        self.meta.sort = Some(keys.to_vec());
        self.rebuild_view(&order)?;
        self.meta.save(&self.dir)?;
        (ctl.progress)(4, 4);
        Ok(())
    }

    /// Rewrites `view.u32` from the saved per-column filter bitsets and the given (or current) order.
    pub(crate) fn rebuild_view(&mut self, order: &[u32]) -> io::Result<()> {
        let Some(filters) = &self.meta.filters else {
            let _ = fs::remove_file(self.dir.join("view.u32"));
            self.meta.view_rows = None;
            return Ok(());
        };
        let n = to_usize(self.meta.rows);
        let mut all = vec![u64::MAX; n.div_ceil(64)];
        for col in filters.keys() {
            // rows inserted after the filter was applied are beyond its bitset: they pass (they're shown)
            let b = read_bits(&self.dir, &fbits_name(self.sc(*col)))?;
            for (a, x) in all.iter_mut().zip(b) {
                *a &= x;
            }
        }
        let view: Vec<u32> = if order.is_empty() {
            (0..n).filter(|&p| bit(&all, p)).map(|p| u32::try_from(p).unwrap_or(0)).collect()
        } else {
            order.iter().copied().filter(|&p| bit(&all, p as usize)).collect()
        };
        write_u32s(&self.dir, "view.u32", &view)?;
        self.meta.view_rows = Some(view.len() as u64);
        Ok(())
    }

    // --------------------------------------------------------------------------------------------
    // Filter

    /// For each filter that needs displayed text of numbers in a column with a non-General format, the
    /// distinct numbers of that column (the caller formats them and passes the texts to [`Table::filter`]).
    ///
    /// # Errors
    /// Malformed filters, I/O errors, or more than `cap` distinct numbers in one column.
    pub fn filter_display_needs(
        &self,
        filters: &BTreeMap<usize, serde_json::Value>,
        cap: usize,
    ) -> io::Result<BTreeMap<usize, Vec<f64>>> {
        let mut out = BTreeMap::new();
        for (&col, f) in filters {
            let Some(c) = self.meta.cols.get(col) else { return Err(bad("filter on a missing column")) };
            if is_general(c.nf.as_deref()) || c.mask & (1 << T_NUM) == 0 || !Pred::parse(f)?.needs_number_display() {
                continue;
            }
            let found = AtomicU64::new(0);
            let parts: Vec<Vec<u64>> = (0..self.meta.blocks.len())
                .into_par_iter()
                .map(|bi| -> io::Result<Vec<u64>> {
                    let bc = self.decode_block(bi, col)?;
                    let mut v: Vec<u64> =
                        (0..bc.tags.len()).filter(|&i| bc.tags[i] == T_NUM).map(|i| bc.nums[i].to_bits()).collect();
                    v.sort_unstable();
                    v.dedup();
                    if found.fetch_add(v.len() as u64, Ordering::Relaxed) > (cap as u64) * 64 {
                        return Err(bad("too many distinct numbers"));
                    }
                    Ok(v)
                })
                .collect::<io::Result<_>>()?;
            let mut all: Vec<u64> = parts.into_iter().flatten().collect();
            all.par_sort_unstable();
            all.dedup();
            if all.len() > cap {
                return Err(bad(format!(
                    "column \"{}\" has more than {cap} different numbers; filter it with a number condition instead",
                    c.name
                )));
            }
            out.insert(col, all.into_iter().map(f64::from_bits).collect());
        }
        Ok(out)
    }

    /// Applies `filters` (column index -> v0 filter object), replacing the current ones; `None` or an empty
    /// map clears them. `displays` gives, per column with a non-General format, the displayed text of each
    /// number the filter needs (keyed by the number's bits; see [`Table::filter_display_needs`]).
    ///
    /// # Errors
    /// Malformed filters, missing displays, I/O errors, or `Interrupted` (the table is then unchanged).
    pub fn filter(
        &mut self,
        filters: Option<BTreeMap<usize, serde_json::Value>>,
        displays: &HashMap<usize, HashMap<u64, String>>,
        ctl: &Control,
    ) -> io::Result<()> {
        let filters = filters.filter(|f| !f.is_empty());
        if let Some(fs_) = &filters {
            let total = fs_.len() as u64;
            for (k, (&col, f)) in fs_.iter().enumerate() {
                ctl.check()?;
                let c = self.meta.cols.get(col).ok_or_else(|| bad("filter on a missing column"))?;
                let pred = Pred::parse(f)?;
                let nd = if !pred.needs_number_display() {
                    NumDisplay::Unused
                } else if is_general(c.nf.as_deref()) {
                    NumDisplay::General
                } else {
                    NumDisplay::Map(displays.get(&col).ok_or_else(|| bad("displayed numbers were not supplied"))?)
                };
                let bits = self.filter_bits(col, &pred, &nd, ctl)?;
                write_bits(&self.dir, &fbits_name(self.sc(col)), &bits)?;
                (ctl.progress)(k as u64 + 1, total + 1);
            }
        }
        // drop bitsets of columns no longer filtered
        let old: Vec<usize> = self.meta.filters.as_ref().map(|f| f.keys().copied().collect()).unwrap_or_default();
        for col in old {
            if filters.as_ref().is_none_or(|f| !f.contains_key(&col)) {
                let _ = fs::remove_file(self.dir.join(fbits_name(self.sc(col))));
            }
        }
        self.meta.filters = filters;
        let order = self.read_order()?.unwrap_or_default();
        self.rebuild_view(&order)?;
        self.meta.save(&self.dir)
    }

    /// Bitset of physical rows passing `pred` in column `col`.
    fn filter_bits(&self, col: usize, pred: &Pred, nd: &NumDisplay, ctl: &Control) -> io::Result<Vec<u64>> {
        let n = to_usize(self.meta.rows);
        let words: Vec<Vec<(usize, u64)>> = (0..self.meta.blocks.len())
            .into_par_iter()
            .map(|bi| -> io::Result<Vec<(usize, u64)>> {
                ctl.check()?;
                let b0 = to_usize(self.meta.blocks[bi].row0);
                let bc = self.decode_block(bi, col)?;
                let mut text_memo: Vec<Option<bool>> = vec![None; bc.dict.as_ref().map_or(0, |d| d.len())];
                let mut num_memo: HashMap<u64, bool> = HashMap::new();
                let mut err: Option<io::Error> = None;
                let mut out: Vec<(usize, u64)> = Vec::new();
                for i in 0..bc.tags.len() {
                    let (tag, v) = (bc.tags[i], bc.nums[i]);
                    let ok = match tag {
                        T_TEXT => {
                            let ix = bc.idx[i] as usize;
                            if let Some(r) = text_memo.get(ix).copied().flatten() {
                                r
                            } else {
                                let t = bc
                                    .dict
                                    .as_ref()
                                    .map(|d| String::from_utf8_lossy(d.bytes_of(ix)).to_lowercase())
                                    .unwrap_or_default();
                                let r = pred.test(tag, v, &mut || t.clone());
                                if let Some(m) = text_memo.get_mut(ix) {
                                    *m = Some(r);
                                }
                                r
                            }
                        }
                        T_NUM => {
                            if let Some(&r) = num_memo.get(&v.to_bits()) {
                                r
                            } else {
                                let mut disp = || match nd.text(v) {
                                    Ok(s) => s.to_lowercase(),
                                    Err(e) => {
                                        err.get_or_insert(e);
                                        String::new()
                                    }
                                };
                                let r = pred.test(tag, v, &mut disp);
                                if num_memo.len() < 1 << 16 {
                                    num_memo.insert(v.to_bits(), r);
                                }
                                r
                            }
                        }
                        T_BOOL => pred.test(tag, v, &mut || if v == 0.0 { "false".into() } else { "true".into() }),
                        T_ERR => pred.test(tag, v, &mut || error_name(v).to_lowercase()),
                        _ => pred.test(T_BLANK, 0.0, &mut String::new),
                    };
                    if ok {
                        let p = b0 + i;
                        match out.last_mut() {
                            Some((w, x)) if *w == p >> 6 => *x |= 1 << (p & 63),
                            _ => out.push((p >> 6, 1 << (p & 63))),
                        }
                    }
                }
                if let Some(e) = err {
                    return Err(e);
                }
                Ok(out)
            })
            .collect::<io::Result<_>>()?;
        let mut bits = vec![0u64; n.div_ceil(64)];
        for part in words {
            for (w, x) in part {
                bits[w] |= x;
            }
        }
        Ok(bits)
    }

    /// The values of column `col` among rows passing the *other* columns' filters, grouped by displayed text
    /// (case-insensitive; the first spelling seen is shown), at most `limit` of them (v0 `distinct`).
    ///
    /// # Errors
    /// I/O errors.
    pub fn distinct(&self, col: usize, limit: usize) -> io::Result<Distinct> {
        let c = self.meta.cols.get(col).ok_or_else(|| bad("no such column"))?;
        let general = is_general(c.nf.as_deref());
        let n = to_usize(self.meta.rows);
        // rows to count: live (not deleted) and passing the other columns' filters; rows inserted after a
        // filter was applied pass it, as they are shown
        let mut others: Option<Vec<u64>> = None;
        if let Some(order) = self.read_order()? {
            let mut live = vec![0u64; n.div_ceil(64)];
            for p in order {
                live[(p >> 6) as usize] |= 1 << (p & 63);
            }
            others = Some(live);
        }
        if let Some(fs_) = &self.meta.filters {
            for &k in fs_.keys().filter(|&&k| k != col) {
                let mut b = read_bits(&self.dir, &fbits_name(self.sc(k)))?;
                b.resize(n.div_ceil(64), u64::MAX);
                match &mut others {
                    None => others = Some(b),
                    Some(a) => a.iter_mut().zip(b).for_each(|(x, y)| *x &= y),
                }
            }
        }
        // key -> (entry, first-seen sort info); scanned in stored order so "first seen" matches v0
        #[derive(Clone)]
        enum K {
            Num(f64),
            Text(String),
            Bool(bool),
            Err,
            Blank,
        }
        let mut map: HashMap<String, usize> = HashMap::new();
        let mut entries: Vec<(DistinctValue, K)> = Vec::new();
        let mut truncated = false;
        for bi in 0..self.meta.blocks.len() {
            let b0 = to_usize(self.meta.blocks[bi].row0);
            let bc = self.decode_block(bi, col)?;
            let mut text_memo: Vec<Option<usize>> = vec![None; bc.dict.as_ref().map_or(0, |d| d.len())];
            for i in 0..bc.tags.len() {
                if b0 + i >= n || others.as_ref().is_some_and(|o| !bit(o, b0 + i)) {
                    continue;
                }
                let tag = bc.tags[i];
                if tag == T_TEXT {
                    if let Some(Some(e)) = text_memo.get(bc.idx[i] as usize) {
                        entries[*e].0.count += 1;
                        continue;
                    }
                }
                let v = bc.nums[i];
                let (display, key, k): (Option<String>, String, K) = match tag {
                    T_NUM if general => {
                        let d = display_general(v);
                        (Some(d.clone()), d.to_lowercase(), K::Num(v))
                    }
                    T_NUM => (None, format!("\u{0}num:{:016x}", v.to_bits()), K::Num(v)),
                    T_TEXT => {
                        let d = bc
                            .dict
                            .as_ref()
                            .map(|d| String::from_utf8_lossy(d.bytes_of(bc.idx[i] as usize)).into_owned())
                            .unwrap_or_default();
                        let l = d.to_lowercase();
                        (Some(d), l.clone(), K::Text(l))
                    }
                    T_BOOL => {
                        let d = if v == 0.0 { "FALSE" } else { "TRUE" };
                        (Some(d.into()), d.to_lowercase(), K::Bool(v != 0.0))
                    }
                    T_ERR => {
                        let d = error_name(v);
                        (Some(d.into()), d.to_lowercase(), K::Err)
                    }
                    _ => (Some(String::new()), String::new(), K::Blank),
                };
                let e = if let Some(&e) = map.get(&key) {
                    e
                } else {
                    if map.len() >= limit {
                        truncated = true;
                        continue;
                    }
                    entries.push((DistinctValue { display, num: matches!(k, K::Num(_)).then_some(v), count: 0 }, k));
                    map.insert(key, entries.len() - 1);
                    entries.len() - 1
                };
                entries[e].0.count += 1;
                if tag == T_TEXT {
                    if let Some(m) = text_memo.get_mut(bc.idx[i] as usize) {
                        *m = Some(e);
                    }
                }
            }
        }
        let rank = |k: &K| match k {
            K::Num(_) => 0,
            K::Text(_) => 1,
            K::Bool(_) => 2,
            K::Err => 3,
            K::Blank => 9,
        };
        // stable sort, as v0's Array.sort
        entries.sort_by(|a, b| {
            let (ra, rb) = (rank(&a.1), rank(&b.1));
            if ra != rb {
                return ra.cmp(&rb);
            }
            match (&a.1, &b.1) {
                (K::Num(x), K::Num(y)) => x.partial_cmp(y).unwrap_or(std::cmp::Ordering::Equal),
                (K::Bool(x), K::Bool(y)) => x.cmp(y),
                (K::Text(x), K::Text(y)) => x.cmp(y),
                _ => std::cmp::Ordering::Equal,
            }
        });
        Ok(Distinct { values: entries.into_iter().map(|e| e.0).collect(), truncated })
    }
}

/// Options for [`Table::find`] (v0 `find`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FindOptions {
    /// Compare case.
    #[serde(default)]
    pub match_case: bool,
    /// The whole cell must match.
    #[serde(default)]
    pub whole_cell: bool,
    /// Search upwards / leftwards.
    #[serde(default)]
    pub backwards: bool,
    /// Display row to start from (the search begins after `from_col` on that row).
    pub from_row: Option<u64>,
    /// Column to start after (-1: before the first).
    pub from_col: Option<i64>,
}

/// v0 `makeMatcher`: plain text (contains, or whole cell) or `*`/`?` wildcards; case-insensitive unless asked.
pub(crate) enum Matcher {
    Re(Regex),
    Plain { needle: String, match_case: bool, whole: bool },
}

impl Matcher {
    /// Whether any text made only of `alphabet` characters could match (a quick test to skip whole columns,
    /// such as number columns when searching for words). Conservative: true when unsure.
    pub(crate) fn could_match_only(text: &str, alphabet: &dyn Fn(char) -> bool) -> bool {
        // the literal characters of the query (wildcards and their escapes aside) must all be possible
        let cs: Vec<char> = text.chars().collect();
        let mut i = 0;
        while i < cs.len() {
            let ch = cs[i];
            if ch == '~' && i + 1 < cs.len() && matches!(cs[i + 1], '*' | '?' | '~') {
                if !alphabet(cs[i + 1]) {
                    return false;
                }
                i += 2;
                continue;
            }
            if !matches!(ch, '*' | '?') && !alphabet(ch) {
                return false;
            }
            i += 1;
        }
        true
    }

    pub(crate) fn new(text: &str, match_case: bool, whole: bool) -> Self {
        let needle = if match_case { text.to_string() } else { text.to_lowercase() };
        if has_wildcard(&needle) {
            let body = wildcard_body(&needle);
            let pat = format!(
                "(?s){}{}{body}{}",
                if match_case { "" } else { "(?i)" },
                if whole { "^" } else { "" },
                if whole { "$" } else { "" }
            );
            if let Ok(re) = Regex::new(&pat) {
                return Self::Re(re);
            }
        }
        Self::Plain { needle, match_case, whole }
    }
    pub(crate) fn matches(&self, s: &str) -> bool {
        match self {
            Self::Re(re) => re.is_match(s),
            Self::Plain { needle, match_case, whole } => {
                let low;
                let s = if *match_case || !s.bytes().any(|b| b.is_ascii_uppercase() || b >= 0x80) {
                    s
                } else if s.is_ascii() {
                    low = s.to_ascii_lowercase();
                    &low
                } else {
                    low = s.to_lowercase();
                    &low
                };
                if *whole {
                    s == needle
                } else {
                    s.contains(needle.as_str())
                }
            }
        }
    }
}

/// Quotes a CSV field when it contains the delimiter, a quote or a line break.
fn csv_quote(s: &str, delim: char) -> std::borrow::Cow<'_, str> {
    if s.contains([delim, '"', '\r', '\n']) {
        std::borrow::Cow::Owned(format!("\"{}\"", s.replace('"', "\"\"")))
    } else {
        std::borrow::Cow::Borrowed(s)
    }
}

impl Table {
    /// The distinct numbers of the given columns that have a non-General number format, for the caller to
    /// format (find and export compare and write displayed text).
    ///
    /// # Errors
    /// I/O errors, or more than `cap` distinct numbers in a column.
    pub fn display_needs(&self, cols: &[usize], cap: usize) -> io::Result<BTreeMap<usize, Vec<f64>>> {
        let mut out = BTreeMap::new();
        for &col in cols {
            let Some(c) = self.meta.cols.get(col) else { continue };
            if is_general(c.nf.as_deref()) || c.mask & (1 << T_NUM) == 0 {
                continue;
            }
            out.insert(col, self.distinct_numbers(col, cap)?);
        }
        Ok(out)
    }

    fn distinct_numbers(&self, col: usize, cap: usize) -> io::Result<Vec<f64>> {
        let name = &self.meta.cols[col].name;
        let parts: Vec<Vec<u64>> = (0..self.meta.blocks.len())
            .into_par_iter()
            .map(|bi| -> io::Result<Vec<u64>> {
                let bc = self.decode_block(bi, col)?;
                let mut v: Vec<u64> =
                    (0..bc.tags.len()).filter(|&i| bc.tags[i] == T_NUM).map(|i| bc.nums[i].to_bits()).collect();
                v.sort_unstable();
                v.dedup();
                Ok(v)
            })
            .collect::<io::Result<_>>()?;
        let mut all: Vec<u64> = parts.into_iter().flatten().collect();
        all.par_sort_unstable();
        all.dedup();
        if all.len() > cap {
            return Err(bad(format!(
                "column \"{name}\" has more than {cap} different formatted numbers; set its number format to General first"
            )));
        }
        Ok(all.into_iter().map(f64::from_bits).collect())
    }

    /// Displayed text of a non-blank cell (v0 `displayText`).
    fn cell_text(bc: &BlockCol, i: usize, nd: &NumDisplay) -> io::Result<String> {
        Ok(match bc.tags[i] {
            T_NUM => nd.text(bc.nums[i])?,
            T_TEXT => bc
                .dict
                .as_ref()
                .map(|d| String::from_utf8_lossy(d.bytes_of(bc.idx[i] as usize)).into_owned())
                .unwrap_or_default(),
            T_BOOL => (if bc.nums[i] == 0.0 { "FALSE" } else { "TRUE" }).to_string(),
            T_ERR => error_name(bc.nums[i]).to_string(),
            _ => String::new(),
        })
    }

    fn num_display<'a>(
        &self,
        col: usize,
        displays: &'a HashMap<usize, HashMap<u64, String>>,
    ) -> io::Result<NumDisplay<'a>> {
        let c = &self.meta.cols[col];
        if is_general(c.nf.as_deref()) || c.mask & (1 << T_NUM) == 0 {
            Ok(NumDisplay::General)
        } else {
            Ok(NumDisplay::Map(displays.get(&col).ok_or_else(|| bad("displayed numbers were not supplied"))?))
        }
    }

    /// Bitsets (per column, over physical rows) of the cells whose displayed text matches.
    fn match_bits(
        &self,
        m: &Matcher,
        m_query: &str,
        displays: &HashMap<usize, HashMap<u64, String>>,
        ctl: &Control,
    ) -> io::Result<Vec<Vec<u64>>> {
        let n = to_usize(self.meta.rows);
        let ncols = self.meta.cols.len();
        let nb = self.meta.blocks.len();
        let done = AtomicU64::new(0);
        let total = (nb * ncols) as u64;
        let mut out = Vec::with_capacity(ncols);
        for col in 0..ncols {
            let nd = self.num_display(col, displays)?;
            // a column holding only numbers can't match a query with characters numbers never show
            let c = &self.meta.cols[col];
            if c.mask & !((1 << T_NUM) | 1) == 0 {
                let general_chars = |ch: char| ch.is_ascii_digit() || matches!(ch, '.' | '-' | '+' | 'e' | 'E');
                let possible = match &nd {
                    NumDisplay::Map(m) => {
                        let used: HashSet<char> =
                            m.values().flat_map(|t| t.chars().flat_map(char::to_lowercase)).collect();
                        let ok = |ch: char| general_chars(ch) || ch.to_lowercase().all(|l| used.contains(&l));
                        Matcher::could_match_only(m_query, &ok)
                    }
                    _ => Matcher::could_match_only(m_query, &general_chars),
                };
                if !possible {
                    out.push(vec![0u64; n.div_ceil(64)]);
                    (ctl.progress)(done.fetch_add(nb as u64, Ordering::Relaxed) + nb as u64, total);
                    continue;
                }
            }
            let words: Vec<Vec<(usize, u64)>> = (0..nb)
                .into_par_iter()
                .map(|bi| -> io::Result<Vec<(usize, u64)>> {
                    ctl.check()?;
                    let b0 = to_usize(self.meta.blocks[bi].row0);
                    let bc = self.decode_block(bi, col)?;
                    let mut text_memo: Vec<Option<bool>> = vec![None; bc.dict.as_ref().map_or(0, |d| d.len())];
                    // small direct-mapped cache: cheap whether a block repeats its numbers or not
                    let mut num_memo: Vec<(u64, bool)> = vec![(u64::MAX, false); 4096];
                    let mut hits: Vec<(usize, u64)> = Vec::new();
                    for i in 0..bc.tags.len() {
                        let hit = match bc.tags[i] {
                            T_BLANK => false,
                            T_TEXT => {
                                let ix = bc.idx[i] as usize;
                                if let Some(r) = text_memo.get(ix).copied().flatten() {
                                    r
                                } else {
                                    let r = m.matches(&Self::cell_text(&bc, i, &nd)?);
                                    if let Some(x) = text_memo.get_mut(ix) {
                                        *x = Some(r);
                                    }
                                    r
                                }
                            }
                            T_NUM => {
                                let k = bc.nums[i].to_bits();
                                #[allow(clippy::cast_possible_truncation)]
                                let slot = ((k ^ (k >> 29) ^ (k >> 47)) as usize) & 4095;
                                if num_memo[slot].0 == k {
                                    num_memo[slot].1
                                } else {
                                    // the displayed text, or the full value (as in a spreadsheet's default
                                    // "look in formulas" search, so a 12-digit code is found)
                                    let r =
                                        m.matches(&Self::cell_text(&bc, i, &nd)?) || m.matches(&value_text(bc.nums[i]));
                                    num_memo[slot] = (k, r);
                                    r
                                }
                            }
                            _ => m.matches(&Self::cell_text(&bc, i, &nd)?),
                        };
                        if hit {
                            let p = b0 + i;
                            match hits.last_mut() {
                                Some((w, x)) if *w == p >> 6 => *x |= 1 << (p & 63),
                                _ => hits.push((p >> 6, 1 << (p & 63))),
                            }
                        }
                    }
                    let d = done.fetch_add(1, Ordering::Relaxed) + 1;
                    (ctl.progress)(d, total);
                    Ok(hits)
                })
                .collect::<io::Result<_>>()?;
            let mut bits = vec![0u64; n.div_ceil(64)];
            for part in words {
                for (w, x) in part {
                    bits[w] |= x;
                }
            }
            out.push(bits);
        }
        Ok(out)
    }

    /// Finds the next cell whose displayed text matches `text` (for numbers, also their full value), in
    /// display order from (`from_row`, `from_col`), wrapping around (v0 `find`). Returns the display row and
    /// column.
    ///
    /// # Errors
    /// I/O errors, missing displays, or `Interrupted`.
    pub fn find(
        &self,
        text: &str,
        o: &FindOptions,
        displays: &HashMap<usize, HashMap<u64, String>>,
        ctl: &Control,
    ) -> io::Result<Option<(u64, usize)>> {
        let total = self.display_rows();
        let ncols = self.meta.cols.len();
        if total == 0 || ncols == 0 || text.is_empty() {
            return Ok(None);
        }
        let nfs: Vec<String> = self.meta.cols.iter().map(|c| c.nf.clone().unwrap_or_default()).collect();
        let key = format!("{}\u{1}{}\u{1}{}\u{1}{}", text, o.match_case, o.whole_cell, nfs.join("\u{1}"));
        let cached =
            self.find_cache.lock().ok().and_then(|c| c.as_ref().filter(|(k, _)| *k == key).map(|(_, b)| Arc::clone(b)));
        let bits = if let Some(b) = cached {
            b
        } else {
            let b = Arc::new(self.match_bits(&Matcher::new(text, o.match_case, o.whole_cell), text, displays, ctl)?);
            if let Ok(mut c) = self.find_cache.lock() {
                *c = Some((key, Arc::clone(&b)));
            }
            b
        };
        // rows with a match in any column; nothing anywhere means no result
        let any: Vec<u64> = (0..bits[0].len()).map(|w| bits.iter().fold(0, |acc, b| acc | b[w])).collect();
        if any.iter().all(|&w| w == 0) {
            return Ok(None);
        }
        let back = o.backwards;
        let fr = o.from_row.map_or(if back { total - 1 } else { 0 }, |r| r.min(total - 1));
        let ncols_i = i64::try_from(ncols).unwrap_or(i64::MAX);
        let fc = o.from_col.unwrap_or(if back { ncols_i } else { -1 });
        // rows in search order: fr, then onwards with wrap-around, then fr again (its cells before fc)
        const CH: u64 = 65_536;
        let mut step: u64 = 0;
        while step <= total {
            ctl.check()?;
            // a run of consecutive display rows in search order
            let r_first = if back { (fr + total - (step % total)) % total } else { (fr + step) % total };
            let run = if back { (r_first + 1).min(CH) } else { (total - r_first).min(CH) };
            let run = run.min(total + 1 - step);
            let r_lo = if back { r_first + 1 - run } else { r_first };
            let phys: Vec<u32> = match self.map_rows(r_lo, to_usize(run))? {
                Some(v) => v,
                None => (r_lo..r_lo + run).map(|r| u32::try_from(r).unwrap_or(0)).collect(),
            };
            for k in 0..run {
                let s = step + k;
                let (r, p) = if back {
                    (r_first - k, phys[to_usize(run - 1 - k)] as usize)
                } else {
                    (r_first + k, phys[to_usize(k)] as usize)
                };
                if !bit(&any, p) {
                    continue;
                }
                let cols: Box<dyn Iterator<Item = i64>> = if back {
                    let start = if s == 0 { (fc - 1).min(ncols_i - 1) } else { ncols_i - 1 };
                    let end = if s == total { fc } else { 0 };
                    Box::new((end.max(0)..=start).rev())
                } else {
                    let start = if s == 0 { fc + 1 } else { 0 };
                    let end = if s == total { fc } else { ncols_i - 1 };
                    Box::new(start.max(0)..=end)
                };
                for j in cols {
                    let j = usize::try_from(j).unwrap_or(0);
                    if j < ncols && bit(&bits[j], p) {
                        return Ok(Some((r, j)));
                    }
                }
            }
            step += run;
        }
        Ok(None)
    }

    /// Writes the displayed rows as CSV (header, then rows; `\r\n` line ends, quoting fields with the
    /// delimiter, quotes or line breaks; v0 `exportCSV`). Numbers in General columns are written at full value
    /// ([`value_text`]) rather than as displayed (v0 wrote the display, losing digits of long codes); numbers
    /// in formatted columns are written as displayed. Returns rows written.
    ///
    /// # Errors
    /// I/O errors, missing displays, or `Interrupted`.
    pub fn export_csv(
        &self,
        out: &mut dyn Write,
        delim: char,
        bom: bool,
        displays: &HashMap<usize, HashMap<u64, String>>,
        ctl: &Control,
    ) -> io::Result<u64> {
        let ncols = self.meta.cols.len();
        let nds: Vec<NumDisplay> = (0..ncols).map(|c| self.num_display(c, displays)).collect::<io::Result<_>>()?;
        let mut head = String::new();
        if bom {
            head.push('\u{FEFF}');
        }
        let names: Vec<String> = self.meta.cols.iter().map(|c| csv_quote(&c.name, delim).into_owned()).collect();
        head.push_str(&names.join(&delim.to_string()));
        head.push_str("\r\n");
        out.write_all(head.as_bytes())?;
        let total = self.display_rows();
        const CH: u64 = 1 << 20;
        let mut r0 = 0;
        while r0 < total {
            ctl.check()?;
            let n = (total - r0).min(CH);
            let cols = self.gather(r0, to_usize(n), ctl)?;
            // build the text of this chunk in parallel slices, then write them in order
            const SLICE: usize = 16_384;
            let texts: Vec<String> = (0..to_usize(n).div_ceil(SLICE))
                .into_par_iter()
                .map(|k| -> io::Result<String> {
                    let (a, z) = (k * SLICE, ((k + 1) * SLICE).min(to_usize(n)));
                    let mut buf = String::with_capacity((z - a) * 96);
                    for i in a..z {
                        for (j, c) in cols.iter().enumerate() {
                            if j > 0 {
                                buf.push(delim);
                            }
                            match c.tags[i] {
                                T_BLANK => {}
                                T_TEXT => buf.push_str(&csv_quote(c.texts[i].as_deref().unwrap_or(""), delim)),
                                // General numbers keep their full value (the narrow display would turn a
                                // 12-digit code into 7.75786E+11); formatted ones are written as shown
                                T_NUM if matches!(nds[j], NumDisplay::General) => buf.push_str(&value_text(c.nums[i])),
                                T_NUM => buf.push_str(&csv_quote(&nds[j].text(c.nums[i])?, delim)),
                                T_BOOL => buf.push_str(if c.nums[i] == 0.0 { "FALSE" } else { "TRUE" }),
                                _ => buf.push_str(&csv_quote(error_name(c.nums[i]), delim)),
                            }
                        }
                        buf.push_str("\r\n");
                    }
                    Ok(buf)
                })
                .collect::<io::Result<_>>()?;
            for t in texts {
                out.write_all(t.as_bytes())?;
            }
            r0 += n;
            (ctl.progress)(r0, total);
        }
        out.flush()?;
        Ok(total)
    }

    /// Every column of display rows `r0..r0+n`, decoded. Sorted/filtered views read each block of the table
    /// at most once per call.
    fn gather(&self, r0: u64, n: usize, ctl: &Control) -> io::Result<Vec<Gathered>> {
        let ncols = self.meta.cols.len();
        let phys: Vec<u32> = match self.map_rows(r0, n)? {
            Some(v) => v,
            None => (r0..r0 + n as u64).map(|r| u32::try_from(r).unwrap_or(0)).collect(),
        };
        // (physical row, output index), grouped by block
        let mut by_pos: Vec<(u32, u32)> = phys.iter().copied().zip(0..).collect();
        by_pos.par_sort_unstable();
        let mut groups: Vec<(usize, std::ops::Range<usize>)> = Vec::new();
        let mut g = 0;
        while g < by_pos.len() {
            let p0 = u64::from(by_pos[g].0);
            let bi = self.meta.blocks.partition_point(|b| b.row0 + u64::from(b.rows) <= p0);
            let bend = self.meta.blocks[bi].row0 + u64::from(self.meta.blocks[bi].rows);
            let mut h = g;
            while h < by_pos.len() && u64::from(by_pos[h].0) < bend {
                h += 1;
            }
            groups.push((bi, g..h));
            g = h;
        }
        let mut out: Vec<Gathered> =
            (0..ncols).map(|_| Gathered { tags: vec![T_BLANK; n], nums: vec![0.0; n], texts: vec![None; n] }).collect();
        for (j, col_out) in out.iter_mut().enumerate() {
            ctl.check()?;
            type Part = Vec<(u32, u8, f64, Option<Arc<str>>)>;
            let parts: Vec<Part> = groups
                .par_iter()
                .map(|(bi, range)| -> io::Result<Part> {
                    let bc = self.decode_block(*bi, j)?;
                    let b0 = self.meta.blocks[*bi].row0;
                    let mut memo: HashMap<u32, Arc<str>> = HashMap::new();
                    let mut part = Vec::with_capacity(range.len());
                    for &(p, oi) in &by_pos[range.clone()] {
                        let i = to_usize(u64::from(p) - b0);
                        let t = bc.tags[i];
                        let s = if t == T_TEXT {
                            let ix = bc.idx[i];
                            Some(Arc::clone(memo.entry(ix).or_insert_with(|| {
                                bc.dict.as_ref().map_or_else(
                                    || Arc::from(""),
                                    |d| Arc::from(String::from_utf8_lossy(d.bytes_of(ix as usize)).as_ref()),
                                )
                            })))
                        } else {
                            None
                        };
                        part.push((oi, t, bc.nums[i], s));
                    }
                    Ok(part)
                })
                .collect::<io::Result<_>>()?;
            for part in parts {
                for (oi, t, v, s) in part {
                    let i = oi as usize;
                    col_out.tags[i] = t;
                    col_out.nums[i] = v;
                    col_out.texts[i] = s;
                }
            }
        }
        Ok(out)
    }
}

/// One column of display rows, from [`Table::gather`].
struct Gathered {
    tags: Vec<u8>,
    nums: Vec<f64>,
    texts: Vec<Option<Arc<str>>>,
}

/// Neumaier-compensated statistics, as v0's `aggregate`.
#[derive(Default)]
struct Acc {
    sum: f64,
    comp: f64,
    count: u64,
    num_count: u64,
    min: f64,
    max: f64,
}

impl Acc {
    fn add(&mut self, tag: u8, v: f64) {
        if tag == T_BLANK {
            return;
        }
        self.count += 1;
        if tag == T_NUM {
            let t = self.sum + v;
            self.comp += if self.sum.abs() >= v.abs() { (self.sum - t) + v } else { (v - t) + self.sum };
            self.sum = t;
            if self.num_count == 0 || v < self.min {
                self.min = v;
            }
            if self.num_count == 0 || v > self.max {
                self.max = v;
            }
            self.num_count += 1;
        }
    }
    fn finish(self) -> Aggregate {
        Aggregate {
            sum: self.sum + self.comp,
            count: self.count,
            num_count: self.num_count,
            min: (self.num_count > 0).then_some(self.min),
            max: (self.num_count > 0).then_some(self.max),
        }
    }
}

#[cfg(test)]
mod tests;
