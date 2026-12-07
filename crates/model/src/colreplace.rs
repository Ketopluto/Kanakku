// SPDX-License-Identifier: MIT OR Apache-2.0
//! Replace All in a [`Table`] (v0 `replaceAll`).
//!
//! The cells searched are the data cells (not calculated columns) of the rows currently shown, compared as
//! typed: numbers as their full value (`numToString`), text, `TRUE`/`FALSE`, error names. The query is plain
//! text (contained in the cell, or the whole cell) or a `*`/`?` wildcard pattern, case-insensitive unless
//! asked. Each matching cell gets its text with every match replaced (or, matching whole cells, the
//! replacement itself), read back as typed input: `12` becomes a number, `TRUE` a boolean, `=A1` stays text.
//!
//! Finding the matches can be cancelled and changes nothing; applying them can't be cancelled. A column with
//! few matches is changed through the edit overlay; one with many is rewritten into a new segment file
//! (switched in atomically, as calculated columns are), so replacing in tens of millions of rows needs no
//! more memory than a block. The calculated columns depending on the changed columns are then recomputed.

use std::collections::HashSet;
use std::io;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use numfmt::Input;
use rayon::prelude::*;
use regex::Regex;
use serde::Deserialize;

use crate::colcalc::Recalc;
use crate::coledit::CellValue;
use crate::colstore::{Table, T_BLANK, T_BOOL, T_ERR, T_NUM, T_TEXT};
use crate::colview::{error_name, has_wildcard, wildcard_body, BlockCol, Control, Matcher, ERRORS};

/// Options for [`Table::replace_all`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceOptions {
    /// Compare case.
    #[serde(default)]
    pub match_case: bool,
    /// The whole cell must match (and is replaced as a whole).
    #[serde(default)]
    pub whole_cell: bool,
}

/// Columns with more matches than this are rewritten rather than edited through the overlay.
const OVERLAY_MAX: usize = 65_536;

/// A cell as typed (v0 `inputText`).
fn input_text(bc: &BlockCol, i: usize) -> String {
    match bc.tags[i] {
        T_NUM => formula::parse::num_to_string(bc.nums[i]),
        T_TEXT => bc
            .dict
            .as_ref()
            .map(|d| String::from_utf8_lossy(d.bytes_of(bc.idx[i] as usize)).into_owned())
            .unwrap_or_default(),
        T_BOOL => (if bc.nums[i] == 0.0 { "FALSE" } else { "TRUE" }).to_string(),
        T_ERR => error_name(bc.nums[i]).to_string(),
        _ => String::new(),
    }
}

/// `s.replace(re, () => repl)` with a global JavaScript regex: every match, left to right; after an empty
/// match the search moves on one character.
pub(crate) fn js_replace_all(re: &Regex, s: &str, repl: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let (mut last, mut pos) = (0, 0);
    while pos <= s.len() {
        let Some(m) = re.find_at(s, pos) else { break };
        out.push_str(&s[last..m.start()]);
        out.push_str(repl);
        last = m.end();
        pos = if m.end() > m.start() {
            m.end()
        } else {
            s[m.end()..].chars().next().map_or(s.len() + 1, |c| m.end() + c.len_utf8())
        };
    }
    out.push_str(&s[last..]);
    out
}

/// Text read back as typed into a cell (v0 `parseInput` then `encodeValue`; number formats are not kept).
fn typed_value(s: &str, year: i32) -> CellValue {
    match numfmt::parse_input(s, year) {
        Input::Empty | Input::Text { value: "", .. } => CellValue::Blank,
        Input::Formula(_) => CellValue::Text(Arc::from(s)),
        Input::Number(v, _) => CellValue::Num(if v == 0.0 { 0.0 } else { v }),
        Input::Text { value, .. } => CellValue::Text(Arc::from(value)),
        Input::Bool(b) => CellValue::Bool(b),
        Input::Error(i) => {
            let name = numfmt::input::ERRORS.get(usize::from(i)).copied().unwrap_or("#VALUE!");
            CellValue::Err(ERRORS.iter().position(|e| *e == name).map_or(2, |k| u8::try_from(k).unwrap_or(2)))
        }
    }
}

/// What a matching cell becomes.
struct Replacer {
    re: Regex,
    repl: String,
    whole: bool,
    year: i32,
}

impl Replacer {
    fn new(text: &str, repl: &str, opts: &ReplaceOptions, year: i32) -> io::Result<Self> {
        let body = if has_wildcard(text) { wildcard_body(text) } else { regex::escape(text) };
        let pat = format!("(?s){}{body}", if opts.match_case { "" } else { "(?i)" });
        let re = Regex::new(&pat).map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e.to_string()))?;
        Ok(Self { re, repl: repl.to_string(), whole: opts.whole_cell, year })
    }

    fn value(&self, old: &str) -> CellValue {
        if self.whole {
            typed_value(&self.repl, self.year)
        } else {
            typed_value(&js_replace_all(&self.re, old, &self.repl), self.year)
        }
    }
}

/// A stored cell as an edit value; texts are shared per dictionary entry.
fn cell_value(bc: &BlockCol, i: usize, texts: &mut [Option<Arc<str>>]) -> CellValue {
    match bc.tags[i] {
        T_NUM => CellValue::Num(bc.nums[i]),
        T_TEXT => {
            let ix = bc.idx[i] as usize;
            let make = || Arc::from(input_text(bc, i).as_str());
            CellValue::Text(match texts.get_mut(ix) {
                Some(slot) => Arc::clone(slot.get_or_insert_with(make)),
                None => make(),
            })
        }
        T_BOOL => CellValue::Bool(bc.nums[i] != 0.0),
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        T_ERR => CellValue::Err(bc.nums[i] as u8),
        _ => CellValue::Blank,
    }
}

impl Table {
    /// The physical rows currently shown (after filters and deletions), or `None` for every stored row.
    fn shown_bits(&self) -> io::Result<Option<Vec<u64>>> {
        let n = usize::try_from(self.display_rows()).unwrap_or(usize::MAX);
        let Some(rows) = self.map_rows(0, n)? else { return Ok(None) };
        let mut bits = vec![0u64; usize::try_from(self.meta.rows).unwrap_or(usize::MAX).div_ceil(64)];
        for p in rows {
            if let Some(w) = bits.get_mut((p >> 6) as usize) {
                *w |= 1 << (p & 63);
            }
        }
        Ok(Some(bits))
    }

    /// The matching cells of display column `col` on shown rows: per block, the row indexes in the block.
    #[allow(clippy::too_many_arguments)]
    fn replace_hits(
        &self,
        col: usize,
        text: &str,
        m: &Matcher,
        shown: Option<&[u64]>,
        done: &AtomicU64,
        total: u64,
        ctl: &Control,
    ) -> io::Result<Vec<Vec<u32>>> {
        let nb = self.meta.blocks.len();
        // a column of numbers can't match a query with characters numbers never show (numToString: digits,
        // sign, point, exponent)
        let mask = self.meta.cols[col].mask;
        if mask & !((1 << T_NUM) | 1) == 0
            && !Matcher::could_match_only(text, &|ch| ch.is_ascii_digit() || matches!(ch, '.' | '-' | '+' | 'e' | 'E'))
        {
            (ctl.progress)(done.fetch_add(nb as u64, Ordering::Relaxed) + nb as u64, total);
            return Ok(vec![Vec::new(); nb]);
        }
        (0..nb)
            .into_par_iter()
            .map(|bi| -> io::Result<Vec<u32>> {
                ctl.check()?;
                let row0 = self.meta.blocks[bi].row0;
                let bc = self.decode_block(bi, col)?;
                let mut memo: Vec<Option<bool>> = vec![None; bc.dict.as_ref().map_or(0, |d| d.len())];
                // small direct-mapped cache of number results: cheap whether a block repeats its numbers or not
                let mut num_memo: Vec<(u64, bool)> = vec![(u64::MAX, false); 4096];
                let mut hits = Vec::new();
                for i in 0..bc.tags.len() {
                    if bc.tags[i] == T_BLANK {
                        continue;
                    }
                    let p = row0 + i as u64;
                    if shown.is_some_and(|b| b.get((p >> 6) as usize).is_none_or(|w| w >> (p & 63) & 1 == 0)) {
                        continue;
                    }
                    let hit = if bc.tags[i] == T_TEXT {
                        let ix = bc.idx[i] as usize;
                        if let Some(r) = memo.get(ix).copied().flatten() {
                            r
                        } else {
                            let r = m.matches(&input_text(&bc, i));
                            if let Some(x) = memo.get_mut(ix) {
                                *x = Some(r);
                            }
                            r
                        }
                    } else if bc.tags[i] == T_NUM {
                        let k = bc.nums[i].to_bits();
                        #[allow(clippy::cast_possible_truncation)]
                        let slot = ((k ^ (k >> 29) ^ (k >> 47)) as usize) & 4095;
                        if num_memo[slot].0 == k {
                            num_memo[slot].1
                        } else {
                            let r = m.matches(&input_text(&bc, i));
                            num_memo[slot] = (k, r);
                            r
                        }
                    } else {
                        m.matches(&input_text(&bc, i))
                    };
                    if hit {
                        hits.push(u32::try_from(i).unwrap_or(u32::MAX));
                    }
                }
                let d = done.fetch_add(1, Ordering::Relaxed) + 1;
                (ctl.progress)(d, total);
                Ok(hits)
            })
            .collect()
    }

    /// Replaces `text` with `repl` in the data cells of the shown rows (v0 `replaceAll`); `year` is the local
    /// year, for dates typed without one. Returns the number of cells changed.
    ///
    /// # Errors
    /// `Interrupted` if cancelled while finding the matches (nothing is changed then), or I/O errors.
    pub fn replace_all(
        &mut self,
        text: &str,
        repl: &str,
        opts: &ReplaceOptions,
        year: i32,
        ctl: &Control,
    ) -> io::Result<u64> {
        if text.is_empty() {
            return Ok(0);
        }
        let m = Matcher::new(text, opts.match_case, opts.whole_cell);
        let r = Replacer::new(text, repl, opts, year)?;
        let shown = self.shown_bits()?;
        // phase 1: find the matching cells (cancellable, no changes)
        let data_cols: Vec<usize> =
            (0..self.meta.cols.len()).filter(|&c| self.meta.cols[c].formula.is_none()).collect();
        let done = AtomicU64::new(0);
        let total = (self.meta.blocks.len() * data_cols.len()) as u64;
        let mut hits: Vec<(usize, Vec<Vec<u32>>)> = Vec::new();
        let mut count = 0u64;
        for &col in &data_cols {
            let per_block = self.replace_hits(col, text, &m, shown.as_deref(), &done, total, ctl)?;
            let n: usize = per_block.iter().map(Vec::len).sum();
            if n > 0 {
                count += n as u64;
                hits.push((col, per_block));
            }
        }
        if count == 0 {
            return Ok(0);
        }
        // phase 2: apply (not cancellable)
        let never = AtomicBool::new(false);
        let ctl2 = Control { progress: ctl.progress, cancel: &never };
        let changed: HashSet<u64> = hits.iter().filter_map(|(c, _)| self.meta.cols[*c].id).collect();
        let many = usize::try_from(count).unwrap_or(usize::MAX) > OVERLAY_MAX;
        self.with_recalc(|t, ch| {
            let mut overlay: Vec<(u64, usize, CellValue)> = Vec::new();
            for (col, per_block) in &hits {
                let col = *col;
                let n: usize = per_block.iter().map(Vec::len).sum();
                let old_mask = t.meta.cols[col].mask;
                if n > OVERLAY_MAX {
                    let mask = t.rewrite_column(col, ch, &ctl2, &|me, bi, rows| {
                        let bc = me.decode_block(bi, col)?;
                        let mut texts = vec![None; bc.dict.as_ref().map_or(0, |d| d.len())];
                        let mut vals: Vec<CellValue> = (0..rows).map(|i| cell_value(&bc, i, &mut texts)).collect();
                        for &i in &per_block[bi] {
                            let i = i as usize;
                            vals[i] = r.value(&input_text(&bc, i));
                        }
                        Ok(vals)
                    })?;
                    // as v0: the column gains the types of the new values (the others were already there)
                    t.meta.cols[col].mask = old_mask | mask;
                } else {
                    let sc = t.sc(col);
                    for (bi, rows) in per_block.iter().enumerate() {
                        if rows.is_empty() {
                            continue;
                        }
                        let bc = t.decode_block(bi, col)?;
                        let row0 = t.meta.blocks[bi].row0;
                        for &i in rows {
                            let v = r.value(&input_text(&bc, i as usize));
                            if v.tag() != T_BLANK {
                                t.meta.cols[col].mask |= 1 << v.tag();
                            }
                            overlay.push((row0 + u64::from(i), sc, v));
                        }
                    }
                }
            }
            t.write_edits(&overlay)?;
            if !t.meta.cols.iter().any(|c| c.formula.is_some()) {
                return Ok(());
            }
            // the calculated columns using the changed ones: for the changed rows, or all rows when many
            let rows: Option<Vec<u64>> = (!many).then(|| {
                let mut v: Vec<u64> = hits
                    .iter()
                    .flat_map(|(_, pb)| {
                        pb.iter().enumerate().flat_map(|(bi, rows)| {
                            let row0 = t.meta.blocks[bi].row0;
                            rows.iter().map(move |&i| row0 + u64::from(i))
                        })
                    })
                    .collect();
                v.sort_unstable();
                v.dedup();
                v
            });
            let rc = Recalc { changed: &changed, rows: rows.as_deref(), agg_only: false, every_row: false, skip: None };
            t.recalc(&rc, ch, &ctl2)
        })?;
        Ok(count)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn re(text: &str, mc: bool) -> Regex {
        Replacer::new(text, "", &ReplaceOptions { match_case: mc, whole_cell: false }, 2026).unwrap().re
    }

    #[test]
    fn replaces_like_javascript() {
        assert_eq!(js_replace_all(&re("a", false), "Banana", "o"), "Bonono");
        assert_eq!(js_replace_all(&re("a", true), "BAnana", "o"), "BAnono");
        assert_eq!(js_replace_all(&re("*", false), "abc", "X"), "XX");
        assert_eq!(js_replace_all(&re("a?", false), "xa\nb", "-"), "x-b");
        assert_eq!(js_replace_all(&re("1.5", false), "1.5 105", "$&"), "$& 105");
        assert_eq!(js_replace_all(&re("~*", false), "a~*b a*b", "+"), "a+b a*b");
        assert_eq!(js_replace_all(&re("~*?", false), "a*bc", "+"), "a+c");
        let x = Regex::new("x*").unwrap();
        assert_eq!(js_replace_all(&x, "xa", "R"), "RRaR");
        assert_eq!(js_replace_all(&x, "é", "R"), "RéR");
    }

    #[test]
    fn reads_back_as_typed() {
        assert_eq!(typed_value("12", 2026), CellValue::Num(12.0));
        assert_eq!(typed_value("-0", 2026), CellValue::Num(0.0));
        assert_eq!(typed_value("true", 2026), CellValue::Bool(true));
        assert_eq!(typed_value("#n/a", 2026), CellValue::Err(6));
        assert_eq!(typed_value("=A1", 2026), CellValue::Text(Arc::from("=A1")));
        assert_eq!(typed_value("'12", 2026), CellValue::Text(Arc::from("12")));
        assert_eq!(typed_value("'", 2026), CellValue::Blank);
        assert_eq!(typed_value("", 2026), CellValue::Blank);
        assert_eq!(typed_value("  ", 2026), CellValue::Text(Arc::from("  ")));
    }
}
