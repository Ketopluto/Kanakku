// SPDX-License-Identifier: MIT OR Apache-2.0
//! Text functions (v0 `functions/text.js`, function by function).
//!
//! JavaScript strings are UTF-16: where v0 measured or searched by `length`/`indexOf` this port works on UTF-16
//! code units, and where v0 used `Array.from` (LEFT, MID, LEN, ...) it works on code points, so positions and
//! lengths agree with v0 for every string, including emoji.

// A line-by-line port of v0: registry signatures fix the Result return; integer casts mirror the JavaScript.
#![allow(
    clippy::unnecessary_wraps,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_precision_loss,
    clippy::cast_possible_wrap,
    clippy::float_cmp,
    clippy::many_single_char_names
)]

use std::collections::HashMap;
use std::fmt::Write as _;

use numfmt::format::{fixed_parts, format, group_thousands, round_half_away, FmtValue};

use super::{boolean, flatten, matrix, num, scalar, scalar_or_value, text as fh_str, FnDef, FnKind};
use crate::eval::{js_pow, Ctx};
use crate::value::{is_numeric_string, js_lower, parse_number_like, to_text, ErrCode, Matrix, Value, R};

type Reg = HashMap<&'static str, FnDef>;

const MAX_TEXT: usize = 32767;

#[allow(clippy::needless_pass_by_value)] // every caller has an owned String
fn t(s: String) -> R {
    Ok(Value::text(&s))
}
fn n(v: f64) -> R {
    Ok(Value::Num(v))
}
fn len16(s: &str) -> usize {
    s.encode_utf16().count()
}
fn u16s(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}
fn from16(u: &[u16]) -> String {
    String::from_utf16_lossy(u)
}
/// `h.indexOf(needle, from)` on UTF-16 code units.
fn index_of(h: &[u16], needle: &[u16], from: usize) -> Option<usize> {
    if needle.is_empty() {
        return Some(from.min(h.len()));
    }
    if needle.len() > h.len() {
        return None;
    }
    (from..=h.len() - needle.len()).find(|&i| h[i..i + needle.len()] == *needle)
}

/// v0 `FH.str`.
fn s_arg(c: &Ctx, a: &[Value], i: usize) -> R<String> {
    fh_str(c, a.get(i), None)
}
/// Supplied at all (an empty argument counts as supplied: 0 / "" / FALSE).
fn has(a: &[Value], i: usize) -> bool {
    i < a.len()
}
/// Supplied and not empty (the newer functions treat an empty argument as the default).
fn given(a: &[Value], i: usize) -> bool {
    i < a.len() && !matches!(a[i], Value::Missing)
}
fn arg(c: &Ctx, a: &[Value], i: usize) -> R<f64> {
    num(c, a.get(i), None)
}
fn opt_int(c: &Ctx, a: &[Value], i: usize, dflt: f64) -> R<f64> {
    if has(a, i) {
        Ok(arg(c, a, i)?.trunc())
    } else {
        Ok(dflt)
    }
}
fn lim(s: String) -> R<String> {
    if len16(&s) > MAX_TEXT {
        Err(ErrCode::Value)
    } else {
        Ok(s)
    }
}
/// v0 `OX.toText` of a value, errors returned.
fn raw_text(v: &Value) -> R<String> {
    match v {
        Value::Missing => Ok(String::new()),
        other => to_text(other),
    }
}
/// The text of every value in `args` (references and arrays flattened row by row); errors are returned.
fn each_text(c: &Ctx, args: &[Value], f: &mut dyn FnMut(String) -> R<()>) -> R<()> {
    for a in args {
        if matches!(a, Value::Ref(_) | Value::Arr(_)) {
            for v in flatten(c, a) {
                f(raw_text(&v)?)?;
            }
        } else {
            f(raw_text(a)?)?;
        }
    }
    Ok(())
}

// ----- joining -----

fn concatenate(a: &[Value], c: &Ctx) -> R {
    let mut s = String::new();
    for i in 0..a.len() {
        s.push_str(&s_arg(c, a, i)?);
    }
    t(lim(s)?)
}
fn concat(a: &[Value], c: &Ctx) -> R {
    let mut s = String::new();
    let mut units = 0;
    each_text(c, a, &mut |x| {
        units += len16(&x);
        s.push_str(&x);
        if units > MAX_TEXT {
            return Err(ErrCode::Value);
        }
        Ok(())
    })?;
    t(s)
}
fn textjoin(a: &[Value], c: &Ctx) -> R {
    let mut delims = Vec::new();
    each_text(c, &a[..1], &mut |x| {
        delims.push(x);
        Ok(())
    })?;
    let ignore = boolean(c, a.get(1), None)?;
    let mut parts = Vec::new();
    each_text(c, &a[2..], &mut |x| {
        if !(ignore && x.is_empty()) {
            parts.push(x);
        }
        Ok(())
    })?;
    let mut s = String::new();
    let mut units = 0;
    for (i, p) in parts.iter().enumerate() {
        if i > 0 && !delims.is_empty() {
            let d = &delims[(i - 1) % delims.len()];
            units += len16(d);
            s.push_str(d);
        }
        units += len16(p);
        s.push_str(p);
        if units > MAX_TEXT {
            return Err(ErrCode::Value);
        }
    }
    t(s)
}

// ----- substrings (code points, as v0's Array.from) -----

fn left(a: &[Value], c: &Ctx) -> R {
    let s = s_arg(c, a, 0)?;
    let k = opt_int(c, a, 1, 1.0)?;
    if k < 0.0 {
        return Err(ErrCode::Value);
    }
    t(s.chars().take(k.min(1e9) as usize).collect())
}
fn right(a: &[Value], c: &Ctx) -> R {
    let s: Vec<char> = s_arg(c, a, 0)?.chars().collect();
    let k = opt_int(c, a, 1, 1.0)?;
    if k < 0.0 {
        return Err(ErrCode::Value);
    }
    if k == 0.0 {
        return t(String::new());
    }
    let from = (s.len() as f64 - k).max(0.0) as usize;
    t(s[from..].iter().collect())
}
fn mid(a: &[Value], c: &Ctx) -> R {
    let s: Vec<char> = s_arg(c, a, 0)?.chars().collect();
    let (st, k) = (arg(c, a, 1)?.trunc(), arg(c, a, 2)?.trunc());
    if st < 1.0 || k < 0.0 {
        return Err(ErrCode::Value);
    }
    let from = ((st - 1.0) as usize).min(s.len());
    let to = (st - 1.0 + k).min(s.len() as f64).max(from as f64) as usize;
    t(s[from..to].iter().collect())
}
fn len(a: &[Value], c: &Ctx) -> R {
    n(s_arg(c, a, 0)?.chars().count() as f64)
}

// ----- case & cleanup -----

fn upper(a: &[Value], c: &Ctx) -> R {
    t(s_arg(c, a, 0)?.to_uppercase())
}
fn lower(a: &[Value], c: &Ctx) -> R {
    t(js_lower(&s_arg(c, a, 0)?))
}
fn is_letter(ch: char) -> bool {
    !ch.to_lowercase().eq(ch.to_uppercase())
}
fn proper(a: &[Value], c: &Ctx) -> R {
    let s = s_arg(c, a, 0)?;
    let mut out = String::with_capacity(s.len());
    let mut prev_letter = false;
    for ch in s.chars() {
        if is_letter(ch) {
            if prev_letter {
                out.extend(ch.to_lowercase());
            } else {
                out.extend(ch.to_uppercase());
            }
            prev_letter = true;
        } else {
            out.push(ch);
            prev_letter = false;
        }
    }
    t(out)
}
fn trim(a: &[Value], c: &Ctx) -> R {
    let s = s_arg(c, a, 0)?;
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        if ch == ' ' && out.ends_with(' ') {
            continue;
        }
        out.push(ch);
    }
    let out = out.strip_prefix(' ').unwrap_or(&out);
    let out = out.strip_suffix(' ').unwrap_or(out);
    t(out.to_string())
}
fn clean(a: &[Value], c: &Ctx) -> R {
    t(s_arg(c, a, 0)?.chars().filter(|&ch| ch > '\u{1f}').collect())
}

// ----- replace -----

fn substitute(a: &[Value], c: &Ctx) -> R {
    let (s, old, new) = (s_arg(c, a, 0)?, s_arg(c, a, 1)?, s_arg(c, a, 2)?);
    if old.is_empty() {
        return t(s);
    }
    if has(a, 3) {
        let k = arg(c, a, 3)?.trunc();
        if k < 1.0 {
            return Err(ErrCode::Value);
        }
        let mut pos: Option<usize> = None;
        let mut i = 0.0;
        while i < k {
            let from = pos.map_or(0, |p| p + old.len());
            match s.get(from..).and_then(|rest| rest.find(&old)) {
                Some(p) => pos = Some(from + p),
                None => return t(s),
            }
            i += 1.0;
        }
        let p = pos.unwrap_or(0);
        return t(lim(format!("{}{new}{}", &s[..p], &s[p + old.len()..]))?);
    }
    t(lim(s.replace(&old, &new))?)
}
fn replace(a: &[Value], c: &Ctx) -> R {
    let s: Vec<char> = s_arg(c, a, 0)?.chars().collect();
    let (st, k, ins) = (arg(c, a, 1)?.trunc(), arg(c, a, 2)?.trunc(), s_arg(c, a, 3)?);
    if st < 1.0 || k < 0.0 {
        return Err(ErrCode::Value);
    }
    let head = ((st - 1.0) as usize).min(s.len());
    let tail = (st - 1.0 + k).min(s.len() as f64) as usize;
    let mut out: String = s[..head].iter().collect();
    out.push_str(&ins);
    out.extend(&s[tail..]);
    t(lim(out)?)
}
fn rept(a: &[Value], c: &Ctx) -> R {
    let s = s_arg(c, a, 0)?;
    let k = arg(c, a, 1)?.trunc();
    if k < 0.0 {
        return Err(ErrCode::Value);
    }
    if len16(&s) as f64 * k > MAX_TEXT as f64 {
        return Err(ErrCode::Value);
    }
    t(s.repeat(k as usize))
}

// ----- searching (UTF-16 positions, as v0) -----

fn start_arg(c: &Ctx, a: &[Value], i: usize, s_len: usize) -> R<f64> {
    let st = opt_int(c, a, i, 1.0)?;
    if st < 1.0 || st > s_len as f64 + 1.0 {
        return Err(ErrCode::Value);
    }
    Ok(st)
}
fn find(a: &[Value], c: &Ctx) -> R {
    let (f, s) = (u16s(&s_arg(c, a, 0)?), u16s(&s_arg(c, a, 1)?));
    let st = start_arg(c, a, 2, s.len())?;
    if f.is_empty() {
        return n(st);
    }
    if st > s.len() as f64 {
        return Err(ErrCode::Value);
    }
    let i = index_of(&s, &f, st as usize - 1).ok_or(ErrCode::Value)?;
    n(i as f64 + 1.0)
}

/// JavaScript's case-insensitive regex comparison key for one UTF-16 unit (`Canonicalize` without the `u`
/// flag): the unit's upper case when that is one unit, unless it would turn a non-ASCII unit into ASCII.
fn canonicalize(u: u16) -> u16 {
    let Some(ch) = char::from_u32(u32::from(u)) else { return u };
    let mut up = ch.to_uppercase();
    let (Some(cu), None) = (up.next(), up.next()) else { return u };
    let Ok(cu) = u16::try_from(u32::from(cu)) else { return u };
    if u >= 128 && cu < 128 {
        u
    } else {
        cu
    }
}
#[derive(Clone, Copy)]
enum Pat {
    Unit(u16),
    One,
    Any,
}
/// A SEARCH pattern: `?` one unit, `*` any run, `~` escapes `*`, `?` and `~` (v0 `searchRegex`).
fn search_pattern(p: &[u16]) -> Vec<Pat> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < p.len() {
        let ch = p[i];
        let is = |c: char| u32::from(ch) == c as u32;
        if is('~') && i + 1 < p.len() && [u16::from(b'*'), u16::from(b'?'), u16::from(b'~')].contains(&p[i + 1]) {
            out.push(Pat::Unit(canonicalize(p[i + 1])));
            i += 2;
            continue;
        }
        out.push(if is('*') {
            Pat::Any
        } else if is('?') {
            Pat::One
        } else {
            Pat::Unit(canonicalize(ch))
        });
        i += 1;
    }
    out
}
/// Whether the pattern matches a prefix of `s[start..]`.
fn matches_at(pat: &[Pat], s: &[u16], start: usize) -> bool {
    let (mut i, mut j) = (start, 0);
    let mut star: Option<(usize, usize)> = None;
    loop {
        if j == pat.len() {
            return true;
        }
        match pat[j] {
            Pat::Any => {
                star = Some((j + 1, i));
                j += 1;
                continue;
            }
            Pat::One if i < s.len() => {
                i += 1;
                j += 1;
                continue;
            }
            Pat::Unit(u) if i < s.len() && canonicalize(s[i]) == u => {
                i += 1;
                j += 1;
                continue;
            }
            _ => {}
        }
        match star {
            Some((sj, si)) if si < s.len() => {
                star = Some((sj, si + 1));
                i = si + 1;
                j = sj;
            }
            _ => return false,
        }
    }
}
/// The first UTF-16 position at or after `from` where a SEARCH pattern matches.
pub(crate) fn search_at(pattern: &str, s: &str, from: usize) -> Option<usize> {
    let pat = search_pattern(&u16s(pattern));
    let s = u16s(s);
    let leading_star = matches!(pat.first(), Some(Pat::Any));
    for start in from..=s.len() {
        if matches_at(&pat, &s, start) {
            return Some(start);
        }
        if leading_star {
            // a pattern starting with * that fails here fails at every later start too
            return None;
        }
    }
    None
}
fn search(a: &[Value], c: &Ctx) -> R {
    let (f, s) = (s_arg(c, a, 0)?, s_arg(c, a, 1)?);
    let s_len = len16(&s);
    let st = start_arg(c, a, 2, s_len)?;
    if f.is_empty() {
        return n(st);
    }
    if st > s_len as f64 {
        return Err(ErrCode::Value);
    }
    let i = search_at(&f, &s, st as usize - 1).ok_or(ErrCode::Value)?;
    n(i as f64 + 1.0)
}
fn exact(a: &[Value], c: &Ctx) -> R {
    Ok(Value::Bool(s_arg(c, a, 0)? == s_arg(c, a, 1)?))
}

// ----- number <-> text -----

fn text_fn(a: &[Value], c: &Ctx) -> R {
    let mut v = scalar(c, &a[0])?;
    let code = s_arg(c, a, 1)?;
    if matches!(v, Value::Blank) {
        v = Value::Num(0.0);
    }
    if let Value::Text(s) = &v {
        if let Some(x) = parse_number_like(s, c.host.current_year()) {
            v = Value::Num(x);
        }
    }
    if code.is_empty() {
        return t(String::new());
    }
    let r = match &v {
        Value::Num(x) => format(FmtValue::Num(*x), &code),
        Value::Text(s) => format(FmtValue::Text(s), &code),
        Value::Bool(b) => format(FmtValue::Bool(*b), &code),
        _ => return Err(ErrCode::Value),
    };
    if r.overflow {
        return Err(ErrCode::Value);
    }
    t(r.text)
}
fn value_fn(a: &[Value], c: &Ctx) -> R {
    match scalar(c, &a[0])? {
        Value::Blank => n(0.0),
        Value::Num(x) => n(x),
        Value::Text(s) => n(parse_number_like(&s, c.host.current_year()).ok_or(ErrCode::Value)?),
        _ => Err(ErrCode::Value),
    }
}
fn is_js_space(u: u16) -> bool {
    char::from_u32(u32::from(u)).is_some_and(|ch| ch.is_whitespace() || ch == '\u{FEFF}')
}
fn numbervalue(a: &[Value], c: &Ctx) -> R {
    let s = match scalar(c, &a[0])? {
        Value::Num(x) => return n(x),
        Value::Bool(_) => return Err(ErrCode::Value),
        Value::Blank => String::new(),
        other => to_text(&other)?,
    };
    let dec = if has(a, 1) { s_arg(c, a, 1)? } else { ".".into() };
    let grp = if has(a, 2) { s_arg(c, a, 2)? } else { ",".into() };
    if (has(a, 1) && dec.is_empty()) || (has(a, 2) && grp.is_empty()) {
        return Err(ErrCode::Value);
    }
    let (d, g) = (u16s(&dec)[0], u16s(&grp)[0]);
    let mut s: Vec<u16> = u16s(&s).into_iter().filter(|&u| !is_js_space(u)).collect();
    if s.is_empty() {
        return n(0.0);
    }
    let mut pct = 0.0;
    while s.last() == Some(&u16::from(b'%')) {
        pct += 1.0;
        s.pop();
    }
    let di = s.iter().position(|&u| u == d);
    if let Some(di) = di {
        if s[di + 1..].contains(&d) {
            return Err(ErrCode::Value);
        }
    }
    let mut body = Vec::new();
    for (i, &ch) in s.iter().enumerate() {
        if ch == d && Some(i) == di {
            body.push(u16::from(b'.'));
        } else if ch == g && d != g {
            if di.is_some_and(|di| i > di) {
                return Err(ErrCode::Value);
            }
        } else {
            body.push(ch);
        }
    }
    let body = from16(&body);
    let x = if is_numeric_string(&body) {
        body.parse::<f64>().unwrap_or(f64::NAN)
    } else {
        parse_number_like(&body, c.host.current_year()).ok_or(ErrCode::Value)?
    };
    n(x / js_pow(100.0, pct))
}

/// Fixed-decimal text of x rounded half away to d decimals (d may be negative): (negative, digits).
fn fixed_text(x: f64, d: f64, commas: bool) -> (bool, String) {
    let r = round_half_away(x, d);
    let (ip, fp) = fixed_parts(r, d.max(0.0) as usize);
    let ip = if commas { group_thousands(&ip) } else { ip };
    let body = if d > 0.0 { format!("{ip}.{fp}") } else { ip };
    let zero = body.bytes().all(|b| matches!(b, b'0' | b'.' | b','));
    (r < 0.0 && !zero, body)
}
fn fixed(a: &[Value], c: &Ctx) -> R {
    let x = arg(c, a, 0)?;
    let d = opt_int(c, a, 1, 2.0)?;
    let no_commas = if has(a, 2) { boolean(c, a.get(2), None)? } else { false };
    if d > 127.0 {
        return Err(ErrCode::Value);
    }
    let (neg, body) = fixed_text(x, d, !no_commas);
    t(format!("{}{body}", if neg { "-" } else { "" }))
}
fn dollar(a: &[Value], c: &Ctx) -> R {
    let x = arg(c, a, 0)?;
    let d = opt_int(c, a, 1, 2.0)?;
    if d > 127.0 {
        return Err(ErrCode::Value);
    }
    let (neg, body) = fixed_text(x, d, true);
    t(if neg { format!("(${body})") } else { format!("${body}") })
}

// ----- character codes (Windows-1252 for 128..159) -----

const CP1252: [u16; 32] = [
    0x20AC, 0x81, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0x8D, 0x017D,
    0x8F, 0x90, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014, 0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x9D,
    0x017E, 0x0178,
];
fn char_fn(a: &[Value], c: &Ctx) -> R {
    let k = arg(c, a, 0)?.trunc();
    if !(1.0..=255.0).contains(&k) {
        return Err(ErrCode::Value);
    }
    let k = k as u16;
    let u = if (128..=159).contains(&k) { CP1252[usize::from(k - 128)] } else { k };
    t(from16(&[u]))
}
fn code(a: &[Value], c: &Ctx) -> R {
    let s = s_arg(c, a, 0)?;
    let Some(u) = s.encode_utf16().next() else { return Err(ErrCode::Value) };
    if u < 128 || (160..=255).contains(&u) {
        return n(f64::from(u));
    }
    n(CP1252.iter().position(|&x| x == u).map_or(63.0, |i| 128.0 + i as f64))
}
fn unichar(a: &[Value], c: &Ctx) -> R {
    let k = arg(c, a, 0)?.trunc();
    if !(1.0..=1_114_111.0).contains(&k) {
        return Err(ErrCode::Value);
    }
    if (55296.0..=57343.0).contains(&k) {
        return Err(ErrCode::NA);
    }
    t(char::from_u32(k as u32).map(String::from).unwrap_or_default())
}
fn unicode(a: &[Value], c: &Ctx) -> R {
    let s = s_arg(c, a, 0)?;
    let ch = s.chars().next().ok_or(ErrCode::Value)?;
    n(f64::from(u32::from(ch)))
}
fn t_fn(a: &[Value], _: &Ctx) -> R {
    match &a[0] {
        Value::Err(e) => Err(*e),
        Value::Text(s) => Ok(Value::Text(s.clone())),
        _ => t(String::new()),
    }
}

// ----- TEXTBEFORE / TEXTAFTER / TEXTSPLIT -----

fn delim_list(c: &Ctx, v: &Value) -> R<Vec<String>> {
    if matches!(v, Value::Ref(_) | Value::Arr(_)) {
        flatten(c, v).iter().map(raw_text).collect()
    } else {
        Ok(vec![raw_text(v)?])
    }
}
/// Non-overlapping delimiter matches scanning left to right (the longest delimiter at each position), as
/// UTF-16 (start, end) positions.
fn find_delims(text: &str, delims: &[String], ci: bool) -> Vec<(usize, usize)> {
    let t = u16s(&if ci { js_lower(text) } else { text.to_string() });
    let ds: Vec<Vec<u16>> =
        delims.iter().filter(|d| !d.is_empty()).map(|d| u16s(&if ci { js_lower(d) } else { d.clone() })).collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < t.len() {
        let mut best: Option<&Vec<u16>> = None;
        for d in &ds {
            if t[i..].starts_with(d) && best.is_none_or(|b| d.len() > b.len()) {
                best = Some(d);
            }
        }
        if let Some(b) = best {
            out.push((i, i + b.len()));
            i += b.len();
        } else {
            i += 1;
        }
    }
    out
}
fn text_before_after(a: &[Value], c: &Ctx, after: bool) -> R {
    let text = s_arg(c, a, 0)?;
    let delims = delim_list(c, &a[1])?;
    let k = if given(a, 2) { arg(c, a, 2)?.trunc() } else { 1.0 };
    let ci = if given(a, 3) { arg(c, a, 3)? } else { 0.0 };
    let match_end = if given(a, 4) { arg(c, a, 4)? } else { 0.0 };
    let tu = u16s(&text);
    if k == 0.0 || k.abs() > (tu.len() as f64).max(1.0) {
        return Err(ErrCode::Value);
    }
    if (ci != 0.0 && ci != 1.0) || (match_end != 0.0 && match_end != 1.0) {
        return Err(ErrCode::Value);
    }
    let m: Option<(usize, usize)> = if delims.iter().any(String::is_empty) {
        // an empty delimiter matches at once (at the start, or at the end searching backwards)
        let mut m = Some(if k > 0.0 { (0, 0) } else { (tu.len(), tu.len()) });
        if k.abs() > 1.0 {
            let all = find_delims(&text, &delims, ci == 1.0);
            let idx = k.abs() as usize - 2;
            m = if k > 0.0 {
                all.get(idx).copied()
            } else {
                all.len().checked_sub(1 + idx).and_then(|i| all.get(i).copied())
            };
        }
        m
    } else {
        let mut all = find_delims(&text, &delims, ci == 1.0);
        if match_end != 0.0 {
            if k > 0.0 {
                all.push((tu.len(), tu.len()));
            } else {
                all.insert(0, (0, 0));
            }
        }
        if k > 0.0 {
            all.get(k as usize - 1).copied()
        } else {
            let i = all.len() as f64 + k;
            if i >= 0.0 {
                all.get(i as usize).copied()
            } else {
                None
            }
        }
    };
    let Some((s, e)) = m else {
        if given(a, 5) {
            return match &a[5] {
                Value::Err(e) => Err(*e),
                v => Ok(v.clone()),
            };
        }
        return Err(ErrCode::NA);
    };
    let (s, e) = (s.min(tu.len()), e.min(tu.len()));
    t(if after { from16(&tu[e..]) } else { from16(&tu[..s]) })
}
fn textbefore(a: &[Value], c: &Ctx) -> R {
    text_before_after(a, c, false)
}
fn textafter(a: &[Value], c: &Ctx) -> R {
    text_before_after(a, c, true)
}
fn split_by(text: &str, delims: &[String], ci: bool) -> Vec<String> {
    let tu = u16s(text);
    let mut out = Vec::new();
    let mut p = 0;
    for (s, e) in find_delims(text, delims, ci) {
        out.push(from16(&tu[p.min(tu.len())..s.min(tu.len()).max(p.min(tu.len()))]));
        p = e;
    }
    out.push(from16(&tu[p.min(tu.len())..]));
    out
}
fn textsplit(a: &[Value], c: &Ctx) -> R {
    let text = s_arg(c, a, 0)?;
    let (col_given, row_given) = (given(a, 1), given(a, 2));
    if !col_given && !row_given {
        return Err(ErrCode::Value);
    }
    let nonempty = |v: Vec<String>| v.into_iter().filter(|d| !d.is_empty()).collect::<Vec<_>>();
    let cd = if col_given { nonempty(delim_list(c, &a[1])?) } else { Vec::new() };
    let rd = if row_given { nonempty(delim_list(c, &a[2])?) } else { Vec::new() };
    if cd.is_empty() && rd.is_empty() {
        return Err(ErrCode::Value);
    }
    let ignore = if given(a, 3) { boolean(c, a.get(3), None)? } else { false };
    let ci = if given(a, 4) { arg(c, a, 4)? == 1.0 } else { false };
    let pad = if given(a, 5) { scalar_or_value(c, &a[5]) } else { Value::Err(ErrCode::NA) };
    let mut rows = if rd.is_empty() { vec![text] } else { split_by(&text, &rd, ci) };
    if ignore {
        rows.retain(|r| !r.is_empty());
    }
    let mut out: Vec<Vec<String>> = rows
        .iter()
        .map(|r| {
            let mut cells = if cd.is_empty() { vec![r.clone()] } else { split_by(r, &cd, ci) };
            if ignore {
                cells.retain(|x| !x.is_empty());
            }
            cells
        })
        .collect();
    if ignore {
        out.retain(|r| !r.is_empty());
    }
    if out.is_empty() {
        return Err(ErrCode::Calc);
    }
    let w = out.iter().map(Vec::len).max().unwrap_or(0);
    let rows = out
        .into_iter()
        .map(|r| {
            let k = r.len();
            r.into_iter().map(|s| Value::text(&s)).chain(std::iter::repeat_n(pad.clone(), w - k)).collect()
        })
        .collect();
    Ok(Value::arr(Matrix::from_rows(rows)))
}

// ----- value -> text -----

fn value_text(v: &Value, strict: bool) -> R<String> {
    Ok(match v {
        Value::Blank | Value::Missing => String::new(),
        Value::Err(e) => e.text().to_string(),
        Value::Text(s) => {
            if strict {
                format!("\"{}\"", s.replace('"', "\"\""))
            } else {
                s.to_string()
            }
        }
        other => to_text(other)?,
    })
}
fn fmt_arg(c: &Ctx, a: &[Value], i: usize) -> R<bool> {
    let f = opt_int(c, a, i, 0.0)?;
    if f != 0.0 && f != 1.0 {
        return Err(ErrCode::Value);
    }
    Ok(f == 1.0)
}
fn valuetotext(a: &[Value], c: &Ctx) -> R {
    let strict = fmt_arg(c, a, 1)?;
    t(value_text(&a[0], strict)?)
}
fn arraytotext(a: &[Value], c: &Ctx) -> R {
    let strict = fmt_arg(c, a, 1)?;
    let m = matrix(c, &a[0]);
    if !strict {
        let parts: Vec<String> = m.cells.iter().map(|v| value_text(v, false)).collect::<R<_>>()?;
        return t(lim(parts.join(", "))?);
    }
    let rows: Vec<String> = (0..m.rows)
        .map(|i| Ok(m.row(i).iter().map(|v| value_text(v, true)).collect::<R<Vec<_>>>()?.join(",")))
        .collect::<R<_>>()?;
    t(lim(format!("{{{}}}", rows.join(";")))?)
}

// ----- web -----

fn encodeurl(a: &[Value], c: &Ctx) -> R {
    let s = s_arg(c, a, 0)?;
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(char::from(b));
        } else {
            let _ = write!(out, "%{b:02X}");
        }
    }
    t(out)
}
fn hyperlink(a: &[Value], c: &Ctx) -> R {
    let link = scalar(c, &a[0])?;
    let v = if has(a, 1) { scalar(c, &a[1])? } else { link };
    Ok(if matches!(v, Value::Blank) { Value::Num(0.0) } else { v })
}

pub(super) fn register(m: &mut Reg) {
    use FnKind::{Plain, Scalar};
    let s = |f| Scalar(f, &[]);
    for (name, min, max, kind) in [
        ("CONCATENATE", 1, Some(255), s(concatenate)),
        ("CONCAT", 1, Some(254), Plain(concat)),
        ("TEXTJOIN", 3, Some(254), Plain(textjoin)),
        ("LEFT", 1, Some(2), s(left)),
        ("LEFTB", 1, Some(2), s(left)),
        ("RIGHT", 1, Some(2), s(right)),
        ("RIGHTB", 1, Some(2), s(right)),
        ("MID", 3, Some(3), s(mid)),
        ("MIDB", 3, Some(3), s(mid)),
        ("LEN", 1, Some(1), s(len)),
        ("LENB", 1, Some(1), s(len)),
        ("UPPER", 1, Some(1), s(upper)),
        ("LOWER", 1, Some(1), s(lower)),
        ("PROPER", 1, Some(1), s(proper)),
        ("TRIM", 1, Some(1), s(trim)),
        ("CLEAN", 1, Some(1), s(clean)),
        ("SUBSTITUTE", 3, Some(4), s(substitute)),
        ("REPLACE", 4, Some(4), s(replace)),
        ("REPLACEB", 4, Some(4), s(replace)),
        ("REPT", 2, Some(2), s(rept)),
        ("FIND", 2, Some(3), s(find)),
        ("FINDB", 2, Some(3), s(find)),
        ("SEARCH", 2, Some(3), s(search)),
        ("SEARCHB", 2, Some(3), s(search)),
        ("EXACT", 2, Some(2), s(exact)),
        ("TEXT", 2, Some(2), s(text_fn)),
        ("VALUE", 1, Some(1), s(value_fn)),
        ("NUMBERVALUE", 1, Some(3), s(numbervalue)),
        ("FIXED", 1, Some(3), s(fixed)),
        ("DOLLAR", 1, Some(2), s(dollar)),
        ("CHAR", 1, Some(1), s(char_fn)),
        ("CODE", 1, Some(1), s(code)),
        ("UNICHAR", 1, Some(1), s(unichar)),
        ("UNICODE", 1, Some(1), s(unicode)),
        ("T", 1, Some(1), s(t_fn)),
        ("TEXTBEFORE", 2, Some(6), Scalar(textbefore, &[1])),
        ("TEXTAFTER", 2, Some(6), Scalar(textafter, &[1])),
        ("TEXTSPLIT", 2, Some(6), Plain(textsplit)),
        ("VALUETOTEXT", 1, Some(2), s(valuetotext)),
        ("ARRAYTOTEXT", 1, Some(2), Plain(arraytotext)),
        ("ENCODEURL", 1, Some(1), s(encodeurl)),
        ("HYPERLINK", 1, Some(2), s(hyperlink)),
    ] {
        super::def(m, name, min, max, kind);
    }
}
