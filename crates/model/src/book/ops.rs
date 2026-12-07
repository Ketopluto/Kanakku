// SPDX-License-Identifier: MIT OR Apache-2.0
//! Workbook commands over ranges of a normal sheet: sort, remove duplicates, text to columns, find and
//! replace (v0 `Ops.sort`, `Ops.removeDuplicates`, `Ops.textToColumns`, `Ops.findAll`, `Ops.replaceAll`),
//! and the texts they read: a cell as typed (`getInput`) and as shown (`displayText`).
use std::cmp::Ordering;
use std::sync::Arc;

use calc::Value;
use numfmt::format::{format, is_date_code, FmtValue};
use numfmt::input::is_js_space;
use numfmt::jsnum::round15;
use numfmt::Input;
use regex::Regex;
use rustc_hash::FxHashSet;
use serde_json::Value as Json;

use super::{rc, Book, Cell, Content, Rect};
use formula::parse::num_to_string;

/// One sort key.
#[derive(Debug, Clone)]
pub struct SortKey {
    /// The column (sheet index).
    pub col: u32,
    /// Ascending.
    pub asc: bool,
    /// Sort cells whose fill or font colour is `color` first, instead of by value.
    pub color: Option<(ColorBy, String)>,
}

/// Which colour a colour sort key reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ColorBy {
    /// The cell's fill.
    Fill,
    /// The cell's font colour.
    Font,
}

/// Where Find looks.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum LookIn {
    /// What the cells hold, as typed.
    #[default]
    Formulas,
    /// What they show.
    Values,
    /// Their notes.
    Notes,
}

/// Find options (v0 `findAll`'s `opts`).
#[derive(Debug, Clone, Default)]
#[allow(clippy::struct_excessive_bools)] // v0's option flags, one each
pub struct FindOptions {
    /// Compare case.
    pub match_case: bool,
    /// The whole text must match.
    pub whole_cell: bool,
    /// What is searched.
    pub look_in: LookIn,
    /// Every sheet, not only the given one.
    pub all_sheets: bool,
    /// Column by column instead of row by row.
    pub by_columns: bool,
}

/// A cell Find found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Hit {
    /// Sheet index.
    pub sheet: usize,
    /// Row.
    pub r: u32,
    /// Column.
    pub c: u32,
    /// The text that matched.
    pub text: String,
}

/// A JSON style value as v0's `String(x)`.
fn json_text(v: &Json) -> String {
    match v {
        Json::Null => String::new(),
        Json::String(s) => s.clone(),
        other => other.to_string(),
    }
}

/// A value as v0's `NumFmt.format` sees it.
fn fmt_value(v: &Value) -> FmtValue<'_> {
    match v {
        Value::Num(x) => FmtValue::Num(*x),
        Value::Text(t) => FmtValue::Text(t),
        Value::Bool(b) => FmtValue::Bool(*b),
        Value::Err(e) => FmtValue::Err(e.text()),
        _ => FmtValue::Blank,
    }
}

/// `s` without its `"quoted"` parts (v0 `nf.replace(/"[^"]*"/g, '')`).
fn unquoted(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find('"') {
        match rest[i + 1..].find('"') {
            Some(j) => {
                out.push_str(&rest[..i]);
                rest = &rest[i + 1 + j + 1..];
            }
            None => break,
        }
    }
    out.push_str(rest);
    out
}

/// A dedup key for a value (v0: text compared ignoring case, others by type and text).
fn dedup_key(v: &Value, out: &mut String) {
    match v {
        Value::Text(t) => {
            out.push('s');
            out.push_str(&t.to_lowercase());
        }
        Value::Num(x) => {
            out.push('n');
            out.push_str(&numfmt::jsnum::js_string(*x));
        }
        Value::Bool(b) => out.push_str(if *b { "T" } else { "F" }),
        Value::Err(e) => {
            out.push('e');
            out.push_str(e.text());
        }
        _ => out.push('b'),
    }
    out.push('\0');
}

impl Book {
    /// What (r, c) holds as it would be typed (v0 `getInput`): a formula's text, a number (a date as a
    /// date, a percentage as one), text (with an apostrophe when it would otherwise read as something else).
    #[must_use]
    pub fn input(&self, sheet: usize, r: u32, c: u32) -> String {
        let Some(cell) = self.sheets[sheet].cell(r, c) else { return String::new() };
        let nf = cell.style.as_ref().and_then(|s| s.nf());
        match &cell.content {
            Content::Formula(ast) => format!("={ast}"),
            Content::Value(Value::Bool(b)) => (if *b { "TRUE" } else { "FALSE" }).into(),
            Content::Value(Value::Err(e)) => e.text().into(),
            Content::Value(Value::Num(v)) => {
                let v = *v;
                if let Some(nf) = nf.filter(|nf| is_date_code(nf)) {
                    let bare = unquoted(nf).to_lowercase();
                    let has_date = bare.contains(['d', 'y']) || nf.to_lowercase().contains("mmm");
                    let has_time = bare.contains(['h', 's']);
                    let fmt = if (has_date || !has_time) && v.floor() != 0.0 {
                        if has_time || v % 1.0 != 0.0 {
                            "m/d/yyyy h:mm:ss"
                        } else {
                            "m/d/yyyy"
                        }
                    } else {
                        "h:mm:ss"
                    };
                    if v >= 0.0 {
                        let t = format(FmtValue::Num(v), fmt).text;
                        return t.strip_suffix(" 0:00:00").map_or(t.clone(), str::to_string);
                    }
                }
                if let Some(nf) = nf {
                    let quoted_pct = Regex::new(r#""[^"]*%"#).is_ok_and(|re| re.is_match(nf));
                    if nf.contains('%') && !quoted_pct {
                        return format!("{}%", num_to_string(round15(v * 100.0)));
                    }
                }
                num_to_string(v)
            }
            Content::Value(Value::Text(t)) => {
                if cell.quoted {
                    return format!("'{t}");
                }
                let reads_as_text =
                    matches!(numfmt::parse_input(t, self.year), Input::Text { value, .. } if value == &**t);
                if t.starts_with('=') || (!reads_as_text && nf != Some("@")) {
                    return format!("'{t}");
                }
                t.to_string()
            }
            Content::Empty | Content::Value(_) => String::new(),
        }
    }

    /// What (r, c) shows (v0 `Ops.displayText`): its value in its number format.
    #[must_use]
    pub fn display_text(&self, sheet: usize, r: u32, c: u32) -> String {
        let v = self.value(sheet, r, c);
        let st = self.sheets[sheet].style_at(r, c);
        format(fmt_value(&v), st.as_ref().and_then(|s| s.nf()).unwrap_or("General")).text
    }

    /// A cell's explicit fill or font colour, in capitals ("" for none; v0 `Ops.cellColor`).
    fn cell_color(&self, sheet: usize, r: u32, c: u32, by: ColorBy) -> String {
        let st = self.sheets[sheet].style_at(r, c);
        let v = st.as_ref().and_then(|s| s.get(if by == ColorBy::Font { "color" } else { "fill" }));
        v.map(json_text).unwrap_or_default().to_uppercase()
    }

    /// Sorts the rows of `rect` (below its header row if `has_header`) by `keys` (v0 `Ops.sort`): blanks
    /// last, ties in their old order. Whole rows of the area move with their row heights; formulas move
    /// with their rows. Reads calculated values: recalculate before and after.
    pub fn sort(&mut self, sheet: usize, rect: Rect, keys: &[SortKey], has_header: bool) {
        let r1 = rect.0 + u32::from(has_header);
        if r1 > rect.2 {
            return;
        }
        let mut rows: Vec<(u32, Vec<Value>)> = (r1..=rect.2)
            .map(|r| {
                let vals = keys
                    .iter()
                    .map(|k| match &k.color {
                        Some((by, color)) => {
                            Value::Num(if self.cell_color(sheet, r, k.col, *by) == *color { 0.0 } else { 1.0 })
                        }
                        None => self.value(sheet, r, k.col),
                    })
                    .collect();
                (r, vals)
            })
            .collect();
        let blank =
            |v: &Value| matches!(v, Value::Blank | Value::Missing) || matches!(v, Value::Text(t) if t.is_empty());
        rows.sort_by(|a, b| {
            for (i, k) in keys.iter().enumerate() {
                let (va, vb) = (&a.1[i], &b.1[i]);
                let (ba, bb) = (blank(va), blank(vb));
                if ba || bb {
                    if ba && bb {
                        continue;
                    }
                    return if ba { Ordering::Greater } else { Ordering::Less };
                }
                let o = calc::value::sort_compare(va, vb);
                if o != Ordering::Equal {
                    return if k.asc { o } else { o.reverse() };
                }
            }
            a.0.cmp(&b.0)
        });
        let snapshot: Vec<Vec<Option<Cell>>> = (r1..=rect.2)
            .map(|r| (rect.1..=rect.3).map(|c| self.sheets[sheet].cell(r, c).cloned()).collect())
            .collect();
        let heights: Vec<Option<f64>> =
            rows.iter().map(|x| self.sheets[sheet].row_heights.get(&x.0).copied()).collect();
        for (i, (src, _)) in rows.iter().enumerate() {
            let dst = r1 + u32::try_from(i).unwrap_or(0);
            let row = &snapshot[usize::try_from(src - r1).unwrap_or(0)];
            for (j, cell) in row.iter().enumerate() {
                let c = rect.1 + u32::try_from(j).unwrap_or(0);
                let moved = cell.clone().map(|mut x| {
                    if let Content::Formula(ast) = &x.content {
                        if dst != *src {
                            // relative references to the same row move with the row
                            x.content = Content::Formula(Arc::new(ast.translate(i64::from(dst) - i64::from(*src), 0)));
                        }
                    }
                    x
                });
                self.put(sheet, dst, c, moved);
            }
            match heights[i] {
                Some(h) => self.sheets[sheet].row_heights.insert(dst, h),
                None => self.sheets[sheet].row_heights.remove(&dst),
            };
        }
    }

    /// Removes rows of `rect` (below its header row if `has_header`) repeating an earlier row in `cols`
    /// (text compared ignoring case); the rest move up (v0 `Ops.removeDuplicates`). Returns how many went.
    /// Reads calculated values: recalculate before and after.
    pub fn remove_duplicates(&mut self, sheet: usize, rect: Rect, cols: &[u32], has_header: bool) -> usize {
        let r1 = rect.0 + u32::from(has_header);
        let mut seen = FxHashSet::default();
        let mut keep = Vec::new();
        let mut removed = 0;
        for r in r1..=rect.2 {
            let mut k = String::new();
            for &c in cols {
                dedup_key(&self.value(sheet, r, c), &mut k);
            }
            if seen.insert(k) {
                keep.push(r);
            } else {
                removed += 1;
            }
        }
        if removed == 0 {
            return 0;
        }
        let snap: Vec<(u32, Vec<Option<Cell>>)> = keep
            .iter()
            .map(|&r| (r, (rect.1..=rect.3).map(|c| self.sheets[sheet].cell(r, c).cloned()).collect()))
            .collect();
        for r in r1..=rect.2 {
            for c in rect.1..=rect.3 {
                self.put(sheet, r, c, None);
            }
        }
        for (i, (src, row)) in snap.into_iter().enumerate() {
            let dst = r1 + u32::try_from(i).unwrap_or(0);
            for (j, cell) in row.into_iter().enumerate() {
                let Some(mut cell) = cell else { continue };
                if let Content::Formula(ast) = &cell.content {
                    if dst != src {
                        cell.content = Content::Formula(Arc::new(ast.translate(i64::from(dst) - i64::from(src), 0)));
                    }
                }
                self.put(sheet, dst, rect.1 + u32::try_from(j).unwrap_or(0), Some(cell));
            }
        }
        removed
    }

    /// Splits the text in the first column of `rect` at `delimiter` into the columns to its right, each
    /// part trimmed and read as typed input (v0 `Ops.textToColumns`). Reads calculated values.
    pub fn text_to_columns(&mut self, sheet: usize, rect: Rect, delimiter: &str) {
        for r in rect.0..=rect.2 {
            let Value::Text(t) = self.value(sheet, r, rect.1) else { continue };
            let parts: Vec<String> = if delimiter.is_empty() {
                t.chars().map(String::from).collect()
            } else {
                t.split(delimiter).map(str::to_string).collect()
            };
            for (j, p) in parts.iter().enumerate() {
                let Ok(c) = u32::try_from(j).map(|j| rect.1 + j) else { break };
                if c >= super::MAX_COLS {
                    break;
                }
                let _ = self.set_input(sheet, r, c, p.trim_matches(is_js_space));
            }
        }
    }

    /// Finds cells whose text contains `query` (or is it; `*` and `?` are wildcards), in reading order or
    /// column by column (v0 `Ops.findAll`).
    #[must_use]
    pub fn find_all(&self, sheet: usize, query: &str, opts: &FindOptions) -> Vec<Hit> {
        let sheets: Vec<usize> = if opts.all_sheets { (0..self.sheets.len()).collect() } else { vec![sheet] };
        let re = query.contains(['*', '?']).then(|| {
            let pat = if opts.whole_cell { query.to_string() } else { format!("*{query}*") };
            let body = crate::colview::wildcard_body(&pat);
            Regex::new(&format!("(?s){}^{body}$", if opts.match_case { "" } else { "(?i)" }))
        });
        let re = match re {
            Some(Ok(re)) => Some(re),
            Some(Err(_)) => return Vec::new(),
            None => None,
        };
        let q = if opts.match_case { query.to_string() } else { query.to_lowercase() };
        let mut out = Vec::new();
        for si in sheets {
            let sh = &self.sheets[si];
            let mut keys: Vec<u64> = sh.cells.keys().copied().collect();
            if opts.by_columns {
                keys.sort_unstable_by_key(|k| (rc(*k).1, *k));
            } else {
                keys.sort_unstable();
            }
            for k in keys {
                let (r, c) = rc(k);
                let text = match opts.look_in {
                    LookIn::Values => self.display_text(si, r, c),
                    LookIn::Formulas => self.input(si, r, c),
                    LookIn::Notes => sh.cells.get(&k).and_then(|x| x.1.note.as_deref()).unwrap_or("").to_string(),
                };
                if text.is_empty() {
                    continue;
                }
                let hit = if let Some(re) = &re {
                    re.is_match(&text)
                } else {
                    let t = if opts.match_case { text.clone() } else { text.to_lowercase() };
                    if opts.whole_cell {
                        t == q
                    } else {
                        t.contains(&q)
                    }
                };
                if hit {
                    out.push(Hit { sheet: si, r, c, text });
                }
            }
        }
        out
    }

    /// Replaces `query` (`*` and `?` wildcards) with `repl` in what cells hold, re-reading each as typed
    /// input (v0 `Ops.replaceAll`). Returns how many cells changed. Recalculate afterwards.
    pub fn replace_all(&mut self, sheet: usize, query: &str, repl: &str, opts: &FindOptions) -> usize {
        let hits = self.find_all(sheet, query, &FindOptions { look_in: LookIn::Formulas, ..opts.clone() });
        let mut body = String::new();
        for ch in query.chars() {
            match ch {
                '*' => body.push_str(".*"),
                '?' => body.push('.'),
                _ => body.push_str(&regex::escape(&ch.to_string())),
            }
        }
        let Ok(re) = Regex::new(&format!("(?s){}{body}", if opts.match_case { "" } else { "(?i)" })) else { return 0 };
        let mut n = 0;
        for h in hits {
            let input = self.input(h.sheet, h.r, h.c);
            let out =
                if opts.whole_cell { repl.to_string() } else { crate::colreplace::js_replace_all(&re, &input, repl) };
            if out != input && self.set_input(h.sheet, h.r, h.c, &out).is_ok() {
                n += 1;
            }
        }
        n
    }
}
