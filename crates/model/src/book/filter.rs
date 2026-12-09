// SPDX-License-Identifier: WTFPL
//! Filters (v0 `Ops.setAutoFilter`, `Ops.applyFilter` and the extended `Ops.testFilter` of
//! `js/core/tables.js`): a sheet's AutoFilter and each table's filters decide which rows are filtered out.
//! A column filter is v0's object: `values` (the texts to show), `cond` and `cond2` joined by `join`
//! (`and`/`or`; operators on numbers, dates and text with wildcards), `dyn` (a date period, or above or
//! below the average), `top` (top or bottom N or N%) and `color` (a fill or font colour).
//!
//! Filters read values as they stand, without recalculating (as v0 reads its cached values).

// v0's short names (r, c, t, g, ...) are kept so the port reads side by side with tables.js
#![allow(clippy::many_single_char_names)]
// dates compare as whole days exactly, as v0's ===; counts of rows are far below 2^52
#![allow(clippy::float_cmp, clippy::cast_precision_loss)]

use std::collections::BTreeMap;

use calc::{Host, Value};
use regex::Regex;
use rustc_hash::FxHashSet;
use serde_json::Value as Json;

use super::tables::{AutoFilter, Table};
use super::{Book, ColorBy, Rect};

/// Where a filter's rows are: a table's data body, or an AutoFilter's rows below its header.
#[derive(Clone, Copy)]
enum Src<'a> {
    Table(&'a Table),
    Auto(Rect),
}

/// Statistics of a filtered column (v0 `colStats`).
struct Stats {
    nums: Vec<f64>,
    avg: f64,
}

fn truthy(v: &Json) -> bool {
    match v {
        Json::Null => false,
        Json::Bool(b) => *b,
        Json::Number(n) => n.as_f64().is_some_and(|x| x != 0.0),
        Json::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// JavaScript's `String(v)` of a JSON value.
fn js_string(v: &Json) -> String {
    match v {
        Json::Null => String::new(),
        Json::String(s) => s.clone(),
        Json::Number(n) => numfmt::jsnum::js_string(n.as_f64().unwrap_or(0.0)),
        Json::Bool(b) => b.to_string(),
        other => other.to_string(),
    }
}

/// v0 `wildRe`: `*` and `?` wildcards, `~` escaping the next character; whole text, case-insensitive.
fn wild_re(s: &str) -> Option<Regex> {
    let cs: Vec<char> = s.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < cs.len() {
        let ch = cs[i];
        if ch == '~' && i + 1 < cs.len() {
            out.push_str(&regex::escape(&cs[i + 1].to_string()));
            i += 2;
            continue;
        }
        match ch {
            '*' => out.push_str(".*"),
            '?' => out.push('.'),
            _ => out.push_str(&regex::escape(&ch.to_string())),
        }
        i += 1;
    }
    Regex::new(&format!("(?is)^{out}$")).ok()
}

impl Book {
    /// The number a condition's text means (v0 `condValue`: as typed input).
    fn cond_value(&self, s: &str) -> Option<f64> {
        match numfmt::parse_input(s, self.year) {
            numfmt::Input::Number(v, _) => Some(v),
            _ => None,
        }
    }

    /// v0 `testCond`: one condition on a cell's value and shown text.
    fn test_cond(&self, v: &Value, text: &str, cond: &Json) -> bool {
        let op = cond["op"].as_str().unwrap_or("");
        if !truthy(&cond["op"]) {
            return true;
        }
        let s = js_string(&cond["v"]);
        let (tl, sl) = (text.to_lowercase(), s.to_lowercase());
        let n = self.cond_value(&s);
        let date = truthy(&cond["date"]);
        match op {
            "contains" => return tl.contains(&sl),
            "notContains" => return !tl.contains(&sl),
            "begins" => return tl.starts_with(&sl),
            "ends" => return tl.ends_with(&sl),
            "notBegins" => return !tl.starts_with(&sl),
            "notEnds" => return !tl.ends_with(&sl),
            "eq" | "ne" => {
                let eq = match (n, v) {
                    (Some(n), Value::Num(x)) => {
                        numfmt::jsnum::num_eq(*x, n) || (date && x.floor() == n.floor())
                    }
                    _ if s.contains(['*', '?']) => wild_re(&s).is_some_and(|re| re.is_match(text)),
                    _ => tl == sl,
                };
                return if op == "eq" { eq } else { !eq };
            }
            _ => {}
        }
        let (Value::Num(x), Some(y)) = (v, n) else { return false };
        let (x, y) = if date { (x.floor(), y.floor()) } else { (*x, y) };
        match op {
            "gt" => x > y,
            "lt" => x < y,
            "ge" => x >= y,
            "le" => x <= y,
            _ => true,
        }
    }

    /// Today as a serial number (the dynamic date filters).
    fn today_serial(&self) -> f64 {
        self.now_serial().floor()
    }

    /// v0 `dynTest`: a date period relative to `today`.
    fn dyn_test(v: &Value, dyn_: &str, today: f64) -> bool {
        let Value::Num(x) = v else { return false };
        let day = x.floor();
        let (Some(d), Some(td)) = (numfmt::format::serial_to_date(day), numfmt::format::serial_to_date(today)) else {
            return false;
        };
        let q = |m: u32| i64::from((m - 1) / 3);
        let month = d.y * 12 + i64::from(d.m) - 1;
        let tmonth = td.y * 12 + i64::from(td.m) - 1;
        let (qi, tq) = (d.y * 4 + q(d.m), td.y * 4 + q(td.m));
        let week = today - f64::from(td.dow);
        match dyn_ {
            "today" => return day == today,
            "yesterday" => return day == today - 1.0,
            "tomorrow" => return day == today + 1.0,
            "thisWeek" => return day >= week && day < week + 7.0,
            "lastWeek" => return day >= week - 7.0 && day < week,
            "nextWeek" => return day >= week + 7.0 && day < week + 14.0,
            "thisMonth" => return month == tmonth,
            "lastMonth" => return month == tmonth - 1,
            "nextMonth" => return month == tmonth + 1,
            "thisQuarter" => return qi == tq,
            "lastQuarter" => return qi == tq - 1,
            "nextQuarter" => return qi == tq + 1,
            "thisYear" => return d.y == td.y,
            "lastYear" => return d.y == td.y - 1,
            "nextYear" => return d.y == td.y + 1,
            "yearToDate" => return d.y == td.y && day <= today,
            _ => {}
        }
        if let Some(n) = dyn_.strip_prefix('Q').and_then(|x| x.parse::<i64>().ok()).filter(|n| (1..=4).contains(n)) {
            if dyn_.len() == 2 {
                return q(d.m) == n - 1;
            }
        }
        if let Some(n) = dyn_.strip_prefix('M').filter(|x| (1..=2).contains(&x.len()) && x.bytes().all(|b| b.is_ascii_digit())) {
            return n.parse::<u32>().is_ok_and(|n| d.m == n);
        }
        true
    }

    /// The rows a filter covers (v0 `Tables.filterRows`).
    fn filter_rows(&self, sheet: usize, src: Src<'_>) -> (i64, i64) {
        match src {
            Src::Table(t) => {
                let (d1, d2) = t.data_rows();
                (i64::from(d1), i64::from(d2))
            }
            Src::Auto(g) => {
                let used = self.sheets[sheet].used_extent().map_or(-1, |x| i64::from(x.0));
                (i64::from(g.0) + 1, i64::from(g.2).min(used.max(i64::from(g.0))))
            }
        }
    }

    fn col_stats(&self, sheet: usize, c: u32, src: Src<'_>) -> Stats {
        let (r1, r2) = self.filter_rows(sheet, src);
        let mut nums = Vec::new();
        for r in r1..=r2 {
            #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)] // rows of the sheet
            if let Value::Num(x) = self.value(sheet, r as u32, c) {
                nums.push(x);
            }
        }
        nums.sort_by(f64::total_cmp);
        let avg = if nums.is_empty() { 0.0 } else { nums.iter().sum::<f64>() / nums.len() as f64 };
        Stats { nums, avg }
    }

    /// Does row `r` pass column filter `f` on column `c` (v0's extended `Ops.testFilter`)?
    /// `sets`: each column's shown values as a set, built on first use within one pass (a list of 35,000 values
    /// searched for every row made a pass take seconds).
    #[allow(clippy::too_many_arguments)] // one pass's caches travel with the row being tested
    fn test_filter(
        &self,
        sheet: usize,
        r: u32,
        c: u32,
        f: &Json,
        src: Src<'_>,
        stats: &mut BTreeMap<u32, Stats>,
        sets: &mut BTreeMap<u32, FxHashSet<String>>,
    ) -> bool {
        if f.is_null() {
            return true;
        }
        let v = self.value(sheet, r, c);
        let mut text: Option<String> = None;
        let mut tx = |b: &Self| text.get_or_insert_with(|| b.display_text(sheet, r, c)).clone();
        if let Some(values) = f["values"].as_array() {
            let t = tx(self);
            let set = sets.entry(c).or_insert_with(|| values.iter().filter_map(|x| x.as_str().map(str::to_string)).collect());
            if !set.contains(&t) {
                return false;
            }
        }
        if truthy(&f["cond"]) || truthy(&f["cond2"]) {
            let a = if truthy(&f["cond"]) { self.test_cond(&v, &tx(self), &f["cond"]) } else { true };
            if truthy(&f["cond2"]) {
                let b = self.test_cond(&v, &tx(self), &f["cond2"]);
                let pass = if f["join"].as_str() == Some("or") { a || b } else { a && b };
                if !pass {
                    return false;
                }
            } else if !a {
                return false;
            }
        }
        if truthy(&f["dyn"]) {
            let d = js_string(&f["dyn"]);
            if d == "aboveAverage" || d == "belowAverage" {
                let Value::Num(x) = v else { return false };
                let st = stats.entry(c).or_insert_with(|| self.col_stats(sheet, c, src));
                if if d == "aboveAverage" { x <= st.avg || st.avg.is_nan() } else { x >= st.avg || st.avg.is_nan() } {
                    return false;
                }
            } else if !Self::dyn_test(&v, &d, self.today_serial()) {
                return false;
            }
        }
        if truthy(&f["top"]) {
            let Value::Num(x) = v else { return false };
            let st = stats.entry(c).or_insert_with(|| self.col_stats(sheet, c, src));
            let len = st.nums.len();
            if len == 0 {
                return false;
            }
            let n = f["top"]["n"].as_f64().filter(|n| *n != 0.0 && !n.is_nan()).unwrap_or(10.0);
            let mut k = n.max(1.0);
            if truthy(&f["top"]["percent"]) {
                k = (len as f64 * k / 100.0).floor().max(1.0);
            }
            #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)] // at least 1, at most len
            let k = (k.min(len as f64)) as usize;
            let k = k.max(1);
            let out = if truthy(&f["top"]["bottom"]) { x > st.nums[k - 1] } else { x < st.nums[len - k] };
            if out {
                return false;
            }
        }
        if truthy(&f["color"]) {
            let by = if f["color"]["by"].as_str() == Some("font") { ColorBy::Font } else { ColorBy::Fill };
            let want = js_string(&f["color"]["color"]).to_uppercase();
            if self.cell_color(sheet, r, c, by) != want {
                return false;
            }
        }
        true
    }

    /// Hides the rows the sheet's AutoFilter and its tables' filters filter out, showing the rest (v0
    /// `Ops.applyFilter`).
    pub fn apply_filter(&mut self, sheet: usize) {
        let mut hidden: FxHashSet<u32> = FxHashSet::default();
        if let Some(af) = self.sheets[sheet].auto_filter.clone() {
            let src = Src::Auto(af.rect);
            let (r1, r2) = self.filter_rows(sheet, src);
            let mut stats = BTreeMap::new();
            let mut sets = BTreeMap::new();
            for r in r1..=r2 {
                #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)] // rows of the sheet
                let r = r as u32;
                for (off, f) in &af.filters {
                    if !self.test_filter(sheet, r, af.rect.1 + off, f, src, &mut stats, &mut sets) {
                        hidden.insert(r);
                        break;
                    }
                }
            }
        }
        let tables = self.sheets[sheet].tables.clone();
        for t in &tables {
            if t.filters.is_empty() {
                continue;
            }
            let (d1, d2) = t.data_rows();
            let mut stats = BTreeMap::new();
            let mut sets = BTreeMap::new();
            for r in d1..=d2 {
                for (off, f) in &t.filters {
                    if !self.test_filter(sheet, r, t.rect.1 + off, f, Src::Table(t), &mut stats, &mut sets) {
                        hidden.insert(r);
                        break;
                    }
                }
            }
        }
        self.structure_changed();
        self.sheets[sheet].filtered_rows = hidden;
    }

    /// Turns the sheet's AutoFilter off, or on over `rect` (v0 `Ops.setAutoFilter`); off shows every row.
    pub fn set_auto_filter(&mut self, sheet: usize, rect: Option<Rect>) {
        self.structure_changed();
        let sh = &mut self.sheets[sheet];
        if sh.auto_filter.is_some() {
            sh.auto_filter = None;
            sh.filtered_rows.clear();
        } else if let Some(rect) = rect {
            sh.auto_filter = Some(AutoFilter { rect, filters: BTreeMap::new() });
        }
    }

    /// Sets the AutoFilter of column offset `off`: the texts to show and a condition; neither clears it (v0
    /// `Ops.setColumnFilter`).
    pub fn set_column_filter(&mut self, sheet: usize, off: u32, values: Option<&[String]>, cond: Option<Json>) {
        let Some(mut af) = self.sheets[sheet].auto_filter.clone() else { return };
        let cond = cond.filter(|c| !c.is_null());
        if values.is_none() && cond.is_none() {
            af.filters.remove(&off);
        } else {
            af.filters.insert(off, serde_json::json!({ "values": values, "cond": cond }));
        }
        self.structure_changed();
        self.sheets[sheet].auto_filter = Some(af);
        self.apply_filter(sheet);
    }

    /// Sets a whole AutoFilter column filter (v0's filter object; `None` clears it) and reapplies.
    pub fn set_auto_filter_column(&mut self, sheet: usize, off: u32, filter: Option<Json>) {
        let Some(mut af) = self.sheets[sheet].auto_filter.clone() else { return };
        match filter.filter(|f| !f.is_null()) {
            Some(f) => {
                af.filters.insert(off, f);
            }
            None => {
                af.filters.remove(&off);
            }
        }
        self.structure_changed();
        self.sheets[sheet].auto_filter = Some(af);
        self.apply_filter(sheet);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wildcards_and_dates() {
        let re = wild_re("a*c?").expect("re");
        assert!(re.is_match("ABxcd"));
        assert!(!re.is_match("abc"));
        assert!(wild_re("~*x").expect("re").is_match("*X"));
        // 2026-12-07 is a Monday; serial 46363
        let today = numfmt::dates::date_to_serial(2026, 12, 7);
        let v = |y, m, d| Value::Num(numfmt::dates::date_to_serial(y, m, d));
        assert!(Book::dyn_test(&v(2026, 12, 6), "thisWeek", today));
        assert!(!Book::dyn_test(&v(2026, 12, 13), "thisWeek", today));
        assert!(Book::dyn_test(&v(2026, 11, 30), "lastMonth", today));
        assert!(Book::dyn_test(&v(2026, 2, 1), "Q1", today));
        assert!(Book::dyn_test(&v(2025, 3, 9), "M3", today));
        assert!(!Book::dyn_test(&Value::text("x"), "today", today));
    }

    #[test]
    fn today_is_the_users_local_day() {
        let mut b = Book::new(1);
        let utc = b.now_serial();
        b.set_utc_offset(330); // IST
        let ist = b.now_serial();
        assert!((ist - utc - 330.0 / 1440.0).abs() < 1e-3, "{ist} {utc}");
        b.set_input(0, 0, 0, "=TODAY()").expect("set");
        b.recalc();
        assert_eq!(b.value(0, 0, 0), Value::Num(b.now_serial().floor()));
        b.set_utc_offset(-100_000);
        assert!((b.now_serial() - utc + 14.0 / 24.0).abs() < 1e-3, "clamped to UTC-14");
    }

}
