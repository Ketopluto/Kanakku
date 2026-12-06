// SPDX-License-Identifier: MIT OR Apache-2.0
//! Lookup and reference functions (v0 `functions/lookup.js`): XLOOKUP, XMATCH, LOOKUP, OFFSET, INDIRECT,
//! ADDRESS, AREAS, TRANSPOSE, FORMULATEXT, CELL, INFO, SHEET, SHEETS, GETPIVOTDATA; plus ISFORMULA and
//! ANCHORARRAY (`A1#`) from v0 `base.js`.

#![allow(
    clippy::unnecessary_wraps,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_precision_loss,
    clippy::cast_possible_wrap,
    clippy::float_cmp
)]

use std::cmp::Ordering;
use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

use formula::refs::{col_to_name, quote_sheet_name, MAX_COLS, MAX_ROWS};
use formula::Node;
use numfmt::format::is_date_code;
use numfmt::input::js_trim;
use numfmt::jsnum::js_round;
use regex::Regex;

use super::base::{approx_asc, lookup_eq};
use super::{
    boolean, dims, flatten, has_wildcard, matrix, num, scalar, text as fh_str, value_at, wildcard_regex, FnDef, FnKind,
};
use crate::eval::Ctx;
use crate::value::{compare, js_lower, ErrCode, Matrix, RefV, Value, R};

type Reg = HashMap<&'static str, FnDef>;

fn given(a: &[Value], i: usize) -> bool {
    i < a.len() && !matches!(a[i], Value::Missing)
}
fn no_err(v: &Value) -> R<&Value> {
    match v {
        Value::Err(e) => Err(*e),
        other => Ok(other),
    }
}
fn arg(c: &Ctx, a: &[Value], i: usize) -> R<f64> {
    num(c, a.get(i), None)
}
fn n(v: f64) -> R {
    Ok(Value::Num(v))
}
fn ord_num(o: Ordering) -> i32 {
    match o {
        Ordering::Less => -1,
        Ordering::Equal => 0,
        Ordering::Greater => 1,
    }
}
fn re(pattern: &str) -> Regex {
    Regex::new(pattern).unwrap_or_else(|_| unreachable!("valid pattern"))
}

// ----- XLOOKUP / XMATCH -----

fn is_blank(v: &Value) -> bool {
    matches!(v, Value::Blank | Value::Missing)
}
/// Exact-match predicate for XLOOKUP/XMATCH (case-insensitive text, type-strict).
fn exact_pred(needle: &Value, wildcard: bool) -> Box<dyn Fn(&Value) -> bool + '_> {
    if let (true, Value::Text(s)) = (wildcard, needle) {
        if has_wildcard(s) {
            let r = wildcard_regex(s);
            return Box::new(move |v| matches!(v, Value::Text(t) if r.is_match(t)));
        }
    }
    if is_blank(needle) || matches!(needle, Value::Text(s) if s.is_empty()) {
        return Box::new(|v| is_blank(v) || matches!(v, Value::Text(s) if s.is_empty()));
    }
    Box::new(move |v| !matches!(v, Value::Err(_)) && lookup_eq(needle, v))
}

/// Index of the match in `vec`. Match mode: 0 exact, -1 exact or next smaller, 1 exact or next larger,
/// 2 wildcard. Search mode: 1 first to last, -1 last to first, 2 binary ascending, -2 binary descending.
pub(crate) fn xmatch(vec: &[Value], needle: &Value, match_mode: i32, search_mode: i32) -> Option<usize> {
    let len = vec.len() as i64;
    if search_mode == 2 || search_mode == -2 {
        let sign = if search_mode == 2 { 1 } else { -1 };
        let (mut lo, mut hi) = (0i64, len - 1);
        while lo <= hi {
            let mid = (lo + hi) >> 1;
            let v = &vec[mid as usize];
            let c = if matches!(v, Value::Err(_)) { 1 } else { sign * ord_num(compare(v, needle)) };
            if c == 0 && (if match_mode == 2 { exact_pred(needle, false)(v) } else { lookup_eq(needle, v) }) {
                return Some(mid as usize);
            }
            if c <= 0 {
                lo = mid + 1;
            } else {
                hi = mid - 1;
            }
        }
        let pick = |i: i64| (i >= 0 && i < len && !is_blank(&vec[i as usize])).then_some(i as usize);
        return match match_mode {
            // next smaller: in ascending order it precedes, in descending order it follows
            -1 => pick(if sign > 0 { hi } else { lo }),
            1 => pick(if sign > 0 { lo } else { hi }),
            _ => None,
        };
    }
    let pred = exact_pred(needle, match_mode == 2);
    let fwd = search_mode != -1;
    let order: Box<dyn Iterator<Item = usize>> =
        if fwd { Box::new(0..vec.len()) } else { Box::new((0..vec.len()).rev()) };
    let idx: Vec<usize> = order.collect();
    if let Some(&i) = idx.iter().find(|&&i| pred(&vec[i])) {
        return Some(i);
    }
    if match_mode == 0 || match_mode == 2 {
        return None;
    }
    let rank = needle.type_rank();
    let mut best: Option<usize> = None;
    for &i in &idx {
        let v = &vec[i];
        if is_blank(v) || matches!(v, Value::Err(_)) || v.type_rank() != rank {
            continue;
        }
        let c = compare(v, needle);
        if if match_mode == -1 { c.is_lt() } else { c.is_gt() } {
            match best {
                None => best = Some(i),
                Some(b) => {
                    let cb = compare(v, &vec[b]);
                    if if match_mode == -1 { cb.is_gt() } else { cb.is_lt() } {
                        best = Some(i);
                    }
                }
            }
        }
    }
    best
}

fn modes(c: &Ctx, a: &[Value], mi: usize, si: usize) -> R<(i32, i32)> {
    let mm = if given(a, mi) { arg(c, a, mi)?.trunc() } else { 0.0 };
    let sm = if given(a, si) { arg(c, a, si)?.trunc() } else { 1.0 };
    if ![0.0, -1.0, 1.0, 2.0].contains(&mm) || ![1.0, -1.0, 2.0, -2.0].contains(&sm) {
        return Err(ErrCode::Value);
    }
    let (mm, sm) = (mm as i32, sm as i32);
    if mm == 2 && (sm == 2 || sm == -2) {
        return Err(ErrCode::Value);
    }
    Ok((mm, sm))
}
struct LookupVec {
    vec: Vec<Value>,
    vertical: bool,
    len: usize,
}
fn lookup_vector(c: &Ctx, v: &Value) -> R<LookupVec> {
    no_err(v)?;
    let (rows, cols) = dims(v);
    if rows > 1 && cols > 1 {
        return Err(ErrCode::Value);
    }
    Ok(LookupVec { vec: flatten(c, v), vertical: cols == 1, len: rows * cols })
}
/// Applies a scalar lookup over an array-valued lookup value (dynamic-array lifting).
fn lift_needle(c: &Ctx, v: &Value, f: &dyn Fn(&Value) -> R) -> R {
    let m = match v {
        Value::Ref(r) if !r.is_cell() => Some(Arc::new(c.matrix(r))),
        Value::Arr(m) if !(m.rows == 1 && m.cols == 1) => Some(Arc::clone(m)),
        _ => None,
    };
    if let Some(m) = m {
        if m.rows == 1 && m.cols == 1 {
            return f(&needle_of(&m.cells[0])?);
        }
        let cells = m
            .cells
            .iter()
            .map(|x| match needle_of(x).and_then(|x| f(&x)) {
                Ok(Value::Ref(r)) => c.host.cell_value(r.sheet, r.r1, r.c1),
                Ok(Value::Arr(a)) => a.cells.first().cloned().unwrap_or(Value::Blank),
                Ok(v) => v,
                Err(e) => Value::Err(e),
            })
            .collect();
        return Ok(Value::arr(Matrix { rows: m.rows, cols: m.cols, cells }));
    }
    f(&needle_of(&scalar(c, v)?)?)
}
fn needle_of(x: &Value) -> R<Value> {
    match x {
        Value::Err(e) => Err(*e),
        Value::Missing => Ok(Value::Blank),
        other => Ok(other.clone()),
    }
}

fn xlookup(a: &[Value], c: &Ctx) -> R {
    let lv = lookup_vector(c, &a[1])?;
    let ret = no_err(&a[2])?;
    let (rr, rc) = dims(ret);
    if if lv.vertical { rr != lv.len } else { rc != lv.len } {
        return Err(ErrCode::Value);
    }
    let (mm, sm) = modes(c, a, 4, 5)?;
    lift_needle(c, &a[0], &|x| {
        let Some(i) = xmatch(&lv.vec, x, mm, sm) else {
            if given(a, 3) {
                return Ok(a[3].clone());
            }
            return Err(ErrCode::NA);
        };
        let i32_ = i as u32;
        if let Value::Ref(r) = ret {
            return Ok(Value::Ref(if lv.vertical {
                RefV { sheet: r.sheet, r1: r.r1 + i32_, c1: r.c1, r2: r.r1 + i32_, c2: r.c2 }
            } else {
                RefV { sheet: r.sheet, r1: r.r1, c1: r.c1 + i32_, r2: r.r2, c2: r.c1 + i32_ }
            }));
        }
        let m = matrix(c, ret);
        Ok(Value::arr(if lv.vertical {
            Matrix { rows: 1, cols: m.cols, cells: m.row(i).to_vec() }
        } else {
            Matrix { rows: m.rows, cols: 1, cells: (0..m.rows).map(|k| m.get(k, i).clone()).collect() }
        }))
    })
}
fn xmatch_fn(a: &[Value], c: &Ctx) -> R {
    let lv = lookup_vector(c, &a[1])?;
    let (mm, sm) = modes(c, a, 2, 3)?;
    lift_needle(c, &a[0], &|x| xmatch(&lv.vec, x, mm, sm).map_or(Err(ErrCode::NA), |i| n(i as f64 + 1.0)))
}

// ----- LOOKUP -----

fn vector_at(c: &Ctx, v: &Value, i: usize) -> R {
    if let Value::Ref(r) = v {
        let horizontal = r.rows() == 1 && r.cols() > 1;
        let (row, col) = if horizontal {
            (u64::from(r.r1), u64::from(r.c1) + i as u64)
        } else {
            (u64::from(r.r1) + i as u64, u64::from(r.c1))
        };
        if row >= u64::from(MAX_ROWS) || col >= u64::from(MAX_COLS) {
            return Err(ErrCode::NA);
        }
        return Ok(c.host.cell_value(r.sheet, row as u32, col as u32));
    }
    flatten(c, v).get(i).cloned().ok_or(ErrCode::NA)
}
fn lookup(a: &[Value], c: &Ctx) -> R {
    let mut needle = scalar(c, &a[0])?;
    if matches!(needle, Value::Blank) {
        needle = Value::Num(0.0);
    }
    let src = no_err(&a[1])?;
    let (dr, dc) = dims(src);
    if a.len() > 2 {
        if dr > 1 && dc > 1 {
            return Err(ErrCode::NA);
        }
        let res = no_err(&a[2])?;
        let (rr, rc) = dims(res);
        if rr > 1 && rc > 1 {
            return Err(ErrCode::NA);
        }
        let i = approx_asc(&flatten(c, src), &needle).ok_or(ErrCode::NA)?;
        return vector_at(c, res, i);
    }
    let m = matrix(c, src);
    if dc > dr {
        // wider than tall: search the first row, return from the last row
        let i = approx_asc(m.row(0), &needle).ok_or(ErrCode::NA)?;
        Ok(value_at(c, src, dr - 1, i))
    } else {
        let col: Vec<Value> = (0..m.rows).map(|k| m.get(k, 0).clone()).collect();
        let i = approx_asc(&col, &needle).ok_or(ErrCode::NA)?;
        Ok(value_at(c, src, i, dc - 1))
    }
}

// ----- references -----

fn offset(a: &[Value], c: &Ctx) -> R {
    let Value::Ref(r) = no_err(&a[0])? else { return Err(ErrCode::Value) };
    let r = *r;
    let dr = arg(c, a, 1)?.trunc();
    let dc = arg(c, a, 2)?.trunc();
    let h = if given(a, 3) { arg(c, a, 3)?.trunc() } else { f64::from(r.rows()) };
    let w = if given(a, 4) { arg(c, a, 4)?.trunc() } else { f64::from(r.cols()) };
    if h == 0.0 || w == 0.0 {
        return Err(ErrCode::Ref);
    }
    let (mut r1, mut c1) = (f64::from(r.r1) + dr, f64::from(r.c1) + dc);
    let (mut r2, mut c2) = (r1 + h - 1.0, c1 + w - 1.0);
    if h < 0.0 {
        r2 = r1;
        r1 = r1 + h + 1.0;
    }
    if w < 0.0 {
        c2 = c1;
        c1 = c1 + w + 1.0;
    }
    if r1 < 0.0 || c1 < 0.0 || r2 >= f64::from(MAX_ROWS) || c2 >= f64::from(MAX_COLS) {
        return Err(ErrCode::Ref);
    }
    Ok(Value::Ref(RefV { sheet: r.sheet, r1: r1 as u32, c1: c1 as u32, r2: r2 as u32, c2: c2 as u32 }))
}

/// A reference parsed from R1C1 text.
pub(crate) struct R1c1 {
    /// The sheet named in the text.
    pub sheet: Option<String>,
    /// The rectangle.
    pub r1: u32,
    pub c1: u32,
    pub r2: u32,
    pub c2: u32,
}
/// Parses an R1C1-style reference ("R1C1", "R[-1]C", "R2", "C3:C4", "Sheet1!R1C1") relative to (row, col).
pub(crate) fn parse_r1c1(text: &str, row: u32, col: u32) -> Option<R1c1> {
    static RES: OnceLock<(Regex, Regex)> = OnceLock::new();
    let (sheet_re, part_re) = RES.get_or_init(|| {
        (
            re(r"^(?s:'((?:[^']|'')+)'|([^!]+))!(.+)$"),
            re(r"(?i)^(?:R(\[-?[0-9]+\]|[0-9]+)?)?(?:C(\[-?[0-9]+\]|[0-9]+)?)?$"),
        )
    });
    let (mut sheet, mut body) = (None, text.to_string());
    if let Some(m) = sheet_re.captures(text) {
        sheet = Some(m.get(1).map_or_else(|| m[2].to_string(), |q| q.as_str().replace("''", "'")));
        body = m[3].to_string();
    }
    let part = |s: &str| -> Option<(Option<f64>, Option<f64>)> {
        if s.is_empty() {
            return None;
        }
        let pm = part_re.captures(s)?;
        let has_r = s.starts_with(['R', 'r']);
        let has_c = s.contains(['C', 'c']);
        let conv = |x: Option<regex::Match>, base: u32| -> f64 {
            match x {
                None => f64::from(base),
                Some(m) if m.as_str().starts_with('[') => {
                    let t = m.as_str();
                    f64::from(base) + t[1..t.len() - 1].parse::<f64>().unwrap_or(f64::NAN)
                }
                Some(m) => m.as_str().parse::<f64>().unwrap_or(f64::NAN) - 1.0,
            }
        };
        Some((has_r.then(|| conv(pm.get(1), row)), has_c.then(|| conv(pm.get(2), col))))
    };
    let ps: Vec<&str> = body.split(':').collect();
    if ps.len() > 2 {
        return None;
    }
    let p1 = part(ps[0])?;
    let p2 = if ps.len() == 2 { part(ps[1])? } else { p1 };
    if p1.0.is_none() != p2.0.is_none() || p1.1.is_none() != p2.1.is_none() {
        return None;
    }
    let (r1, r2) = match (p1.0, p2.0) {
        (Some(a), Some(b)) => (a.min(b), a.max(b)),
        _ => (0.0, f64::from(MAX_ROWS - 1)),
    };
    let (c1, c2) = match (p1.1, p2.1) {
        (Some(a), Some(b)) => (a.min(b), a.max(b)),
        _ => (0.0, f64::from(MAX_COLS - 1)),
    };
    // NaN fails every test, as in JavaScript
    if !(r1 >= 0.0 && c1 >= 0.0 && r2 < f64::from(MAX_ROWS) && c2 < f64::from(MAX_COLS)) {
        return None;
    }
    Some(R1c1 { sheet, r1: r1 as u32, c1: c1 as u32, r2: r2 as u32, c2: c2 as u32 })
}

fn ok_node(n: &Node, a1: bool) -> bool {
    match n {
        Node::Ref(_) => a1,
        Node::Name(..) => true,
        Node::Bin(":", x, y) => ok_node(x, a1) && ok_node(y, a1),
        _ => false,
    }
}
fn indirect(a: &[Value], c: &Ctx) -> R {
    let text = js_trim(&fh_str(c, a.first(), None)?).to_string();
    let a1 = if given(a, 1) { boolean(c, a.get(1), None)? } else { true };
    if text.is_empty() {
        return Err(ErrCode::Ref);
    }
    if !a1 {
        if let Some(p) = parse_r1c1(&text, c.row, c.col) {
            let sheet = match &p.sheet {
                Some(name) => c.host.sheet_index(name).ok_or(ErrCode::Ref)?,
                None => c.sheet,
            };
            return Ok(Value::Ref(RefV { sheet, r1: p.r1, c1: p.c1, r2: p.r2, c2: p.c2 }));
        }
    }
    let ast = formula::parse(&text).map_err(|_| ErrCode::Ref)?;
    if !ok_node(&ast, a1) {
        return Err(ErrCode::Ref);
    }
    let mut c2 = c.clone();
    c2.vars = None;
    match c2.eval(&ast) {
        v @ Value::Ref(_) => Ok(v),
        _ => Err(ErrCode::Ref),
    }
}

fn address(a: &[Value], c: &Ctx) -> R {
    let (r, col) = (arg(c, a, 0)?.trunc(), arg(c, a, 1)?.trunc());
    let abs = if given(a, 2) { arg(c, a, 2)?.trunc() } else { 1.0 };
    let a1 = if given(a, 3) { boolean(c, a.get(3), None)? } else { true };
    if !(1.0..=4.0).contains(&abs) {
        return Err(ErrCode::Value);
    }
    if r < 1.0 || col < 1.0 || r > f64::from(MAX_ROWS) || col > f64::from(MAX_COLS) {
        return Err(ErrCode::Value);
    }
    let abs_r = abs == 1.0 || abs == 2.0;
    let abs_c = abs == 1.0 || abs == 3.0;
    let (ri, ci) = (r as u32, col as u32);
    let mut s = if a1 {
        format!("{}{}{}{ri}", if abs_c { "$" } else { "" }, col_to_name(ci - 1), if abs_r { "$" } else { "" })
    } else {
        format!(
            "R{}C{}",
            if abs_r { ri.to_string() } else { format!("[{ri}]") },
            if abs_c { ci.to_string() } else { format!("[{ci}]") }
        )
    };
    if given(a, 4) {
        let sh = fh_str(c, a.get(4), None)?;
        if !sh.is_empty() {
            s = format!("{}!{s}", quote_sheet_name(&sh));
        }
    }
    Ok(Value::text(&s))
}
fn areas(a: &[Value], _: &Ctx) -> R {
    match no_err(&a[0])? {
        Value::Ref(_) => n(1.0),
        _ => Err(ErrCode::Value),
    }
}
fn transpose(a: &[Value], c: &Ctx) -> R {
    no_err(&a[0])?;
    let m = matrix(c, &a[0]);
    if m.rows == 0 || m.cols == 0 {
        return Err(ErrCode::Calc);
    }
    let mut cells = Vec::with_capacity(m.cells.len());
    for j in 0..m.cols {
        for i in 0..m.rows {
            cells.push(m.get(i, j).clone());
        }
    }
    Ok(Value::arr(Matrix { rows: m.cols, cols: m.rows, cells }))
}
fn formulatext(a: &[Value], c: &Ctx) -> R {
    let Value::Ref(r) = no_err(&a[0])? else { return Err(ErrCode::NA) };
    let f = c.host.cell_formula(r.sheet, r.r1, r.c1).ok_or(ErrCode::NA)?;
    Ok(Value::text(&format!("={f}")))
}
fn isformula(a: &[Value], c: &Ctx) -> R {
    let Value::Ref(r) = &a[0] else { return Err(ErrCode::Value) };
    Ok(Value::Bool(c.host.cell_formula(r.sheet, r.r1, r.c1).is_some()))
}
fn anchorarray(a: &[Value], c: &Ctx) -> R {
    let Value::Ref(r) = &a[0] else { return Err(ErrCode::Ref) };
    if !r.is_cell() {
        return Err(ErrCode::Ref);
    }
    let (rows, cols) = c.host.spill_extent(r.sheet, r.r1, r.c1).ok_or(ErrCode::Ref)?;
    Ok(Value::Ref(RefV { sheet: r.sheet, r1: r.r1, c1: r.c1, r2: r.r1 + rows - 1, c2: r.c1 + cols - 1 }))
}

// ----- CELL -----

/// Removes `[...]` groups (colors, conditions, locales).
fn strip_brackets(s: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| re(r"\[[^\]]*\]")).replace_all(s, "").into_owned()
}
/// CELL("format") code of a number format (v0 `cellFormatCode`).
pub fn cell_format_code(nf: Option<&str>) -> String {
    static RES: OnceLock<Vec<Regex>> = OnceLock::new();
    let rx = RES.get_or_init(|| {
        [
            r"(?i)\[(red|black|blue|cyan|green|magenta|white|yellow|color\s*[0-9]+)\]",
            r"^m+/d+/y+$",
            r"^d+-m{3}-y+$",
            r"^d+-m{3}$",
            r"^m{3}-y+$",
            r"^m+/d+$",
            r"\?/[?0-9]",
            r"\.([0#?]+)",
            r"(?i)E[+-]",
            r"[0#?],[0#?]",
        ]
        .iter()
        .map(|p| re(p))
        .collect()
    });
    let Some(nf) = nf.filter(|nf| !nf.is_empty() && *nf != "General") else { return "G".into() };
    let u: Vec<u16> = nf.encode_utf16().collect();
    let mut secs: Vec<Vec<u16>> = Vec::new();
    let mut cur = Vec::new();
    let mut q = false;
    let mut i = 0;
    while i < u.len() {
        let ch = u[i];
        if ch == u16::from(b'"') {
            q = !q;
        } else if q {
        } else if ch == u16::from(b'\\') || ch == u16::from(b'_') || ch == u16::from(b'*') {
            i += 1;
        } else if ch == u16::from(b';') {
            secs.push(std::mem::take(&mut cur));
        } else {
            cur.push(ch);
        }
        i += 1;
    }
    secs.push(cur);
    let first = String::from_utf16_lossy(&secs[0]);
    let neg = secs.get(1).map(|s| String::from_utf16_lossy(s)).unwrap_or_default();
    let mut suffix = String::new();
    if rx[0].is_match(&neg) {
        suffix.push('-');
    }
    if strip_brackets(&first).contains('(') {
        suffix.push_str("()");
    }
    if is_date_code(nf) {
        let f = js_lower(js_trim(&strip_brackets(&first)));
        let has = |set: &[char]| f.contains(set);
        let has_time = has(&['h', 's']);
        let has_date = has(&['d', 'y']) || f.contains("mmm") || (f.contains('m') && !has_time);
        if has_date && !has_time {
            for (k, code) in [(1, "D4"), (2, "D1"), (3, "D2"), (4, "D3"), (5, "D5")] {
                if rx[k].is_match(&f) {
                    return code.into();
                }
            }
            return "D4".into();
        }
        if has_date && has_time {
            return "D4".into();
        }
        let ampm = f.contains("am/pm") || f.contains("a/p");
        let sec = f.contains('s');
        return if ampm {
            if sec {
                "D6"
            } else {
                "D7"
            }
        } else if sec {
            "D8"
        } else {
            "D9"
        }
        .into();
    }
    let body = strip_brackets(&first);
    if rx[6].is_match(&body) {
        return format!("G{suffix}");
    }
    let decs = rx[7].captures(&body).map_or(0, |m| m[1].len());
    if rx[8].is_match(&body) {
        return format!("S{decs}{suffix}");
    }
    if body.contains('%') {
        return format!("P{decs}{suffix}");
    }
    if body.contains(['$', '€', '£', '¥']) || first.contains("[$") {
        return format!("C{decs}{suffix}");
    }
    if rx[9].is_match(&body) {
        return format!(",{decs}{suffix}");
    }
    if body.contains(['0', '#', '?']) {
        return format!("F{decs}{suffix}");
    }
    format!("G{suffix}")
}

fn cell(a: &[Value], c: &Ctx) -> R {
    let info = js_lower(&fh_str(c, a.first(), None)?);
    let r = if given(a, 1) {
        match no_err(&a[1])? {
            Value::Ref(r) => *r,
            _ => return Err(ErrCode::Value),
        }
    } else {
        RefV { sheet: c.sheet, r1: c.row, c1: c.col, r2: c.row, c2: c.col }
    };
    let (sh, row, col) = (r.sheet, r.r1, r.c1);
    let val = || c.host.cell_value(sh, row, col);
    let style = c.host.cell_style(sh, row, col);
    let code = || cell_format_code(style.nf.as_deref());
    match info.as_str() {
        "address" => {
            let ad = format!("${}${}", col_to_name(col), row + 1);
            Ok(Value::text(&if sh == c.sheet {
                ad
            } else {
                format!("{}!{ad}", quote_sheet_name(&c.host.sheet_name(sh)))
            }))
        }
        "col" => n(f64::from(col) + 1.0),
        "row" => n(f64::from(row) + 1.0),
        "contents" => Ok(match val() {
            Value::Blank => Value::Num(0.0),
            v => v,
        }),
        "type" => Ok(Value::text(match val() {
            Value::Blank => "b",
            Value::Text(_) => "l",
            _ => "v",
        })),
        "filename" => Ok(Value::text("")),
        "format" => Ok(Value::text(&code())),
        "color" => n(if code().contains('-') { 1.0 } else { 0.0 }),
        "parentheses" => n(if code().contains("()") { 1.0 } else { 0.0 }),
        "prefix" => {
            if !matches!(val(), Value::Text(_)) {
                return Ok(Value::text(""));
            }
            Ok(Value::text(match style.align.as_deref() {
                Some("right") => "\"",
                Some("center") => "^",
                Some("fill") => "\\",
                _ => "'",
            }))
        }
        "protect" => n(if style.locked == Some(false) { 0.0 } else { 1.0 }),
        "width" => n(c.host.col_width(sh, col).map_or(8.0, |px| {
            // Math.max(0, w): +0 for -0
            let w = js_round((px - 5.0) / 7.0);
            if w > 0.0 {
                w
            } else {
                0.0
            }
        })),
        _ => Err(ErrCode::Value),
    }
}

fn info(a: &[Value], c: &Ctx) -> R {
    let t = js_lower(&fh_str(c, a.first(), None)?);
    Ok(match t.as_str() {
        "directory" => Value::text(""),
        "numfile" => Value::Num(c.host.sheet_count() as f64),
        "origin" => Value::text("$A:$A$1"),
        "osversion" => Value::text("Windows (64-bit) NT 10.00"),
        "recalc" => Value::text(if c.host.manual_calc() { "Manual" } else { "Automatic" }),
        "release" => Value::text("16.0"),
        "system" => Value::text("pcdos"),
        _ => return Err(ErrCode::Value),
    })
}
fn sheet(a: &[Value], c: &Ctx) -> R {
    if a.is_empty() || matches!(a[0], Value::Missing) {
        return n(c.sheet as f64 + 1.0);
    }
    match no_err(&a[0])? {
        Value::Ref(r) => n(r.sheet as f64 + 1.0),
        Value::Text(s) => n(c.host.sheet_index(s).ok_or(ErrCode::NA)? as f64 + 1.0),
        _ => Err(ErrCode::NA),
    }
}
fn sheets(a: &[Value], c: &Ctx) -> R {
    if a.is_empty() || matches!(a[0], Value::Missing) {
        return n(c.host.sheet_count() as f64);
    }
    match no_err(&a[0])? {
        Value::Ref(_) => n(1.0),
        _ => Err(ErrCode::NA),
    }
}
fn getpivotdata(a: &[Value], c: &Ctx) -> R {
    // the pivot table is named by a reference to any of its cells; the Host knows the pivot tables
    let Value::Ref(r) = &a[1] else { return Err(ErrCode::Ref) };
    if !c.host.pivot_at(r.sheet, r.r1, r.c1) {
        return Err(ErrCode::Ref);
    }
    let field = fh_str(c, a.first(), None)?;
    if a.len() % 2 != 0 {
        return Err(ErrCode::Ref);
    }
    let mut pairs = Vec::new();
    for i in (2..a.len()).step_by(2) {
        pairs.push((fh_str(c, a.get(i), None)?, scalar(c, &a[i + 1])?));
    }
    c.host.pivot_data(r.sheet, r.r1, r.c1, &field, &pairs)
}

pub(super) fn register(m: &mut Reg) {
    use FnKind::{Plain, Scalar};
    for (name, min, max, kind) in [
        ("XLOOKUP", 3, Some(6), Plain(xlookup)),
        ("XMATCH", 2, Some(4), Plain(xmatch_fn)),
        ("LOOKUP", 2, Some(3), Scalar(lookup, &[1, 2])),
        ("OFFSET", 3, Some(5), Plain(offset)),
        ("INDIRECT", 1, Some(2), Plain(indirect)),
        ("ADDRESS", 2, Some(5), Scalar(address, &[])),
        ("AREAS", 1, Some(1), Plain(areas)),
        ("TRANSPOSE", 1, Some(1), Plain(transpose)),
        ("FORMULATEXT", 1, Some(1), Plain(formulatext)),
        ("ISFORMULA", 1, Some(1), Plain(isformula)),
        ("ANCHORARRAY", 1, Some(1), Plain(anchorarray)),
        ("CELL", 1, Some(2), Plain(cell)),
        ("INFO", 1, Some(1), Scalar(info, &[])),
        ("SHEET", 0, Some(1), Plain(sheet)),
        ("SHEETS", 0, Some(1), Plain(sheets)),
        ("GETPIVOTDATA", 2, None, Plain(getpivotdata)),
    ] {
        super::def(m, name, min, max, kind);
    }
}
