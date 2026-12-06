// SPDX-License-Identifier: MIT OR Apache-2.0
//! Excel number format codes: compiled once, then used to render values (v0 `numfmt.js` `format`, line by
//! line, so cells, TEXT() and exports show exactly what v0 showed).
//!
//! Format codes are read by character; v0 read UTF-16 code units, which only differs for characters outside
//! the Basic Multilingual Plane placed right after `\`, `_` or `*`.

// A line-by-line port: exact float tests, integer casts and the v0 control flow are deliberate.
#![allow(
    clippy::if_same_then_else,
    clippy::bool_to_int_with_if,
    clippy::float_cmp,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_precision_loss,
    clippy::cast_possible_wrap,
    clippy::too_many_lines,
    clippy::if_not_else,
    clippy::needless_range_loop,
    clippy::many_single_char_names
)]

use std::cell::RefCell;
use std::collections::HashMap;
use std::fmt::Write as _;
use std::rc::Rc;

use crate::jsnum::{format_general, js_pow, js_round, js_string, to_exponential, to_fixed};

const COLORS: [(&str, &str); 8] = [
    ("black", "#000000"),
    ("blue", "#0000FF"),
    ("cyan", "#00FFFF"),
    ("green", "#00FF00"),
    ("magenta", "#FF00FF"),
    ("red", "#FF0000"),
    ("white", "#FFFFFF"),
    ("yellow", "#FFFF00"),
];
const INDEXED: [&str; 56] = [
    "#000000", "#FFFFFF", "#FF0000", "#00FF00", "#0000FF", "#FFFF00", "#FF00FF", "#00FFFF", "#800000", "#008000",
    "#000080", "#808000", "#800080", "#008080", "#C0C0C0", "#808080", "#9999FF", "#993366", "#FFFFCC", "#CCFFFF",
    "#660066", "#FF8080", "#0066CC", "#CCCCFF", "#000080", "#FF00FF", "#FFFF00", "#00FFFF", "#800080", "#800000",
    "#008080", "#0000FF", "#00CCFF", "#CCFFFF", "#CCFFCC", "#FFFF99", "#99CCFF", "#FF99CC", "#CC99FF", "#FFCC99",
    "#3366FF", "#33CCCC", "#99CC00", "#FFCC00", "#FF9900", "#FF6600", "#666699", "#969696", "#003366", "#339966",
    "#003300", "#333300", "#993300", "#993366", "#333399", "#333333",
];
/// Month names (v0 `OX.MONTHS`).
pub const MONTHS: [&str; 12] = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];
/// Day names, Sunday first (v0 `OX.DAYS`).
pub const DAYS: [&str; 7] = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// ---------- Exact decimal rounding (half away from zero at 15 significant digits) ----------

/// `abs(x)` rounded to `n` decimals, half away from zero at 15 significant digits: (integer digits, decimal
/// digits) (v0 `fixedParts`).
pub fn fixed_parts(x: f64, n: usize) -> (String, String) {
    let x = x.abs();
    if x == 0.0 {
        return ("0".into(), "0".repeat(n));
    }
    let ex = to_exponential(x, 14);
    let (mant, e) = ex.split_once('e').unwrap_or((&ex, "0"));
    let mut d: Vec<u8> = mant.bytes().filter(u8::is_ascii_digit).collect();
    while d.len() > 1 && d.last() == Some(&b'0') {
        d.pop();
    }
    let mut exp: i64 = e.parse::<i64>().unwrap_or(0) + 1;
    let mut keep = exp + n as i64;
    if keep < 0 {
        return ("0".into(), "0".repeat(n));
    }
    let k = usize::try_from(keep).unwrap_or(0);
    if d.len() > k {
        let up = d[k] >= b'5';
        d.truncate(k);
        if up {
            let mut i = d.len();
            loop {
                if i == 0 {
                    d.insert(0, b'1');
                    exp += 1;
                    keep += 1;
                    break;
                }
                i -= 1;
                if d[i] == b'9' {
                    d[i] = b'0';
                } else {
                    d[i] += 1;
                    break;
                }
            }
        }
    }
    let keep = usize::try_from(keep).unwrap_or(0);
    while d.len() < keep {
        d.push(b'0');
    }
    let s = String::from_utf8(d).unwrap_or_default();
    let (mut ip, mut fp) = if exp > 0 {
        let e = usize::try_from(exp).unwrap_or(0);
        (s[..e].to_string(), s[e..].to_string())
    } else {
        let mut f = "0".repeat(usize::try_from(-exp).unwrap_or(0)) + &s;
        f.truncate(n);
        ("0".to_string(), f)
    };
    let trimmed = ip.trim_start_matches('0');
    ip = if trimmed.is_empty() { "0".into() } else { trimmed.to_string() };
    while fp.len() < n {
        fp.push('0');
    }
    (ip, fp)
}

/// Round to `n` decimals (negative: tens, hundreds, ...), half away from zero (v0 `roundHalfAway`).
pub fn round_half_away(x: f64, n: f64) -> f64 {
    if !x.is_finite() || n > 15.0 {
        return x;
    }
    let sign = |v: f64| if x < 0.0 { -v } else { v };
    if n >= 0.0 {
        let (ip, fp) = fixed_parts(x, n as usize);
        let s = if n > 0.0 { format!("{ip}.{fp}") } else { ip };
        return sign(s.parse::<f64>().unwrap_or(0.0));
    }
    let f = js_pow(10.0, -n);
    let (ip, _) = fixed_parts(x / f, 0);
    sign(ip.parse::<f64>().unwrap_or(0.0) * f)
}

/// Thousands separators in a digit string.
pub fn group_thousands(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = String::with_capacity(b.len() + b.len() / 3);
    for (i, &ch) in b.iter().enumerate() {
        if i > 0 && (b.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(char::from(ch));
    }
    out
}

// ---------- General format in a narrow column ----------

fn count_leading_zeros(mut a: f64) -> i64 {
    let mut n = 0;
    while a < 0.1 && n < 20 {
        a *= 10.0;
        n += 1;
    }
    n
}
fn strip_trailing_zeros(s: &mut String) {
    if s.contains('.') {
        while s.ends_with('0') {
            s.pop();
        }
        if s.ends_with('.') {
            s.pop();
        }
    }
}
/// General format fitted into `max_len` characters, dropping decimals first (v0 `formatGeneral(v, maxLen)`;
/// 11 is the standard width, [`format_general`]).
pub fn format_general_fit(v: f64, max_len: usize) -> String {
    if max_len == 0 || max_len == 11 {
        return format_general(v);
    }
    if v == 0.0 {
        return "0".into();
    }
    let (neg, a) = (v < 0.0, v.abs());
    let sign = if neg { "-" } else { "" };
    let budget = max_len as i64 - i64::from(neg);
    if (1e-9..1e11).contains(&a) {
        let int_digits = if a >= 1.0 { a.log10().floor() as i64 + 1 } else { 1 };
        let mut dec = (budget - int_digits - 1).max(0);
        dec = dec.min((15 - int_digits + if a < 1.0 { count_leading_zeros(a) } else { 0 }).max(0));
        let (ip, fp) = fixed_parts(a, dec as usize);
        let mut s = if dec > 0 { format!("{ip}.{fp}") } else { ip };
        strip_trailing_zeros(&mut s);
        if (s.len() as i64) <= budget && !(s == "0" && a != 0.0) {
            return format!("{sign}{s}");
        }
    }
    // scientific
    let e = a.log10().floor();
    let mut mant_digits = (budget - 6).max(0); // "d.ddE+XX"
    loop {
        let m = a / js_pow(10.0, e);
        let mut p = fixed_parts(m, mant_digits as usize);
        let mut ee = e;
        if p.0 == "10" {
            ee += 1.0;
            p = fixed_parts(a / js_pow(10.0, ee), mant_digits as usize);
        }
        let mut ms = if mant_digits > 0 { format!("{}.{}", p.0, p.1) } else { p.0 };
        strip_trailing_zeros(&mut ms);
        let es = format!(
            "{}{}{}",
            if ee < 0.0 { '-' } else { '+' },
            if ee.abs() < 10.0 { "0" } else { "" },
            js_string(ee.abs())
        );
        let out = format!("{ms}E{es}");
        if (out.len() as i64) <= budget || mant_digits == 0 {
            return format!("{sign}{out}");
        }
        mant_digits -= 1;
    }
}

// ---------- Dates ----------

/// A serial number's calendar date and time of day (v0 `serialToDate`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DateParts {
    /// Year.
    pub y: i64,
    /// Month 1-12.
    pub m: u32,
    /// Day of month (0 for serial 0, "1900-01-00").
    pub d: u32,
    /// Hours, minutes, seconds, milliseconds.
    pub h: u32,
    /// Minutes.
    pub mi: u32,
    /// Seconds.
    pub s: u32,
    /// Milliseconds.
    pub ms: u32,
    /// Day of week, 0 = Sunday.
    pub dow: u32,
}

/// Proleptic Gregorian date of a day count from 1970-01-01 (Howard Hinnant's algorithm).
const fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// The date and time of a serial number; `None` outside 0 ..= 9999-12-31.
pub fn serial_to_date(serial: f64) -> Option<DateParts> {
    const DAY_MS: f64 = 86_400_000.0;
    if !serial.is_finite() || !(0.0..2_958_466.0).contains(&serial) {
        return None;
    }
    let mut day = serial.floor();
    let mut ms = js_round((serial - day) * DAY_MS);
    if ms >= DAY_MS {
        day += 1.0;
        ms -= DAY_MS;
    }
    let ms = ms as u32;
    let day = day as i64;
    let (h, mi, s, msr) = (ms / 3_600_000, (ms % 3_600_000) / 60_000, (ms % 60_000) / 1000, ms % 1000);
    let dow = ((day + 6) % 7) as u32;
    let (y, m, d) = if day == 60 {
        (1900, 2, 29)
    } else if day == 0 {
        (1900, 1, 0)
    } else {
        let days = if day > 60 { day - 1 } else { day };
        // 1899-12-31 is day -25568 from 1970-01-01
        civil_from_days(days - 25_568)
    };
    Some(DateParts { y, m, d, h, mi, s, ms: msr, dow })
}

// ---------- Format code compiler ----------

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Lit(String),
    Fill(char),
    Elapsed(char, usize),
    General,
    AmPm,
    Ap(bool),
    Date(char, usize),
    Dig(char),
    Dot,
    Comma,
    Pct,
    Exp(char),
    Text,
    Slash,
    Fsec(usize),
    Nop,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum CondOp {
    Lt,
    Gt,
    Eq,
    Le,
    Ge,
    Ne,
}

#[derive(Debug, Default)]
struct Frac {
    num_start: usize,
    den_end: usize,
    num_ph: Vec<char>,
    den_ph: Vec<char>,
    /// The fixed denominator; NaN or 0 when none (v0 `parseInt` of the denominator tokens).
    den_fixed: f64,
    int_idx: Vec<usize>,
}

/// A compiled format section (v0's section object).
#[allow(clippy::struct_excessive_bools)]
#[derive(Debug, Default)]
struct Section {
    tokens: Vec<Tok>,
    color: Option<&'static str>,
    cond: Option<(CondOp, f64)>,
    is_date: bool,
    is_text: bool,
    has_am_pm: bool,
    is_general: bool,
    pct: usize,
    has_exp: bool,
    is_fraction: bool,
    group: bool,
    scale: usize,
    int_ph: Vec<char>,
    frac_ph: Vec<char>,
    dot_idx: Option<usize>,
    exp_ph: Vec<char>,
    frac: Frac,
}

fn split_sections(code: &[char]) -> Vec<Vec<char>> {
    let mut out = Vec::new();
    let mut cur = Vec::new();
    let (mut in_q, mut in_b) = (false, false);
    let mut i = 0;
    while i < code.len() {
        let ch = code[i];
        if ch == '\\' && !in_q && i + 1 < code.len() {
            cur.push(ch);
            cur.push(code[i + 1]);
            i += 2;
            continue;
        }
        if ch == '"' && !in_b {
            in_q = !in_q;
        } else if ch == '[' && !in_q {
            in_b = true;
        } else if ch == ']' && !in_q {
            in_b = false;
        }
        if ch == ';' && !in_q && !in_b {
            out.push(std::mem::take(&mut cur));
            i += 1;
            continue;
        }
        cur.push(ch);
        i += 1;
    }
    out.push(cur);
    out
}

fn is_js_space(c: char) -> bool {
    c.is_whitespace() || c == '\u{FEFF}'
}
/// JavaScript `parseFloat` of text matching `-?[\d.]+`.
fn parse_float_simple(s: &str) -> f64 {
    let b = s.as_bytes();
    let mut i = usize::from(b.first() == Some(&b'-'));
    let start = i;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    let int_end = i;
    if i < b.len() && b[i] == b'.' {
        i += 1;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
    }
    if int_end == start && i <= int_end + 1 {
        return f64::NAN;
    }
    s[..i].parse::<f64>().unwrap_or(f64::NAN)
}
/// JavaScript `parseInt(s, 10)`: leading space, a sign, then digits; NaN without digits.
fn parse_int_js(s: &str) -> f64 {
    let t = s.trim_start_matches(is_js_space);
    let (neg, t) = match t.as_bytes().first() {
        Some(b'-') => (true, &t[1..]),
        Some(b'+') => (false, &t[1..]),
        _ => (false, t),
    };
    let digits: &str = &t[..t.bytes().take_while(u8::is_ascii_digit).count()];
    if digits.is_empty() {
        return f64::NAN;
    }
    let v = digits.parse::<f64>().unwrap_or(f64::NAN);
    if neg {
        -v
    } else {
        v
    }
}
/// `[<=5]`-style condition.
fn parse_cond(inner: &str) -> Option<(CondOp, f64)> {
    let (op, rest) = [
        ("<=", CondOp::Le),
        (">=", CondOp::Ge),
        ("<>", CondOp::Ne),
        ("<", CondOp::Lt),
        (">", CondOp::Gt),
        ("=", CondOp::Eq),
    ]
    .iter()
    .find_map(|(p, op)| inner.strip_prefix(p).map(|r| (*op, r)))?;
    let num = rest.trim_start_matches(is_js_space);
    let body = num.strip_prefix('-').unwrap_or(num);
    if body.is_empty() || !body.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        return None;
    }
    Some((op, parse_float_simple(num)))
}

fn tokenize_section(src: &[char]) -> Section {
    let mut toks: Vec<Tok> = Vec::new();
    let mut sec = Section::default();
    let lower: Vec<char> = src.iter().map(char::to_ascii_lowercase).collect();
    let starts = |i: usize, w: &str| w.chars().enumerate().all(|(k, c)| lower.get(i + k) == Some(&c));
    let mut i = 0;
    while i < src.len() {
        let ch = src[i];
        let lc = lower[i];
        if ch == '"' {
            let mut j = i + 1;
            let mut s = String::new();
            while j < src.len() && src[j] != '"' {
                s.push(src[j]);
                j += 1;
            }
            toks.push(Tok::Lit(s));
            i = j + 1;
            continue;
        }
        if ch == '\\' {
            if i + 1 < src.len() {
                toks.push(Tok::Lit(src[i + 1].to_string()));
            }
            i += 2;
            continue;
        }
        if ch == '_' {
            toks.push(Tok::Lit(" ".into()));
            i += 2;
            continue;
        }
        if ch == '*' {
            toks.push(Tok::Fill(src.get(i + 1).copied().unwrap_or(' ')));
            i += 2;
            continue;
        }
        if ch == '[' {
            let Some(j) = src[i..].iter().position(|&c| c == ']').map(|p| p + i) else {
                toks.push(Tok::Lit(src[i..].iter().collect()));
                break;
            };
            let inner: String = src[i + 1..j].iter().collect();
            let il = inner.to_ascii_lowercase();
            if let Some((_, hex)) = COLORS.iter().find(|(name, _)| *name == il) {
                sec.color = Some(hex);
            } else if let Some(rest) = il.strip_prefix("color") {
                let digits = rest.trim_start_matches(is_js_space);
                if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
                    let n: f64 = digits.parse().unwrap_or(0.0);
                    sec.color = if n >= 1.0 { Some(INDEXED[((n - 1.0) % 56.0) as usize]) } else { None };
                }
            } else if let Some(cond) = parse_cond(&inner) {
                sec.cond = Some(cond);
            } else if !inner.is_empty()
                && (il.bytes().all(|b| b == b'h') || il.bytes().all(|b| b == b'm') || il.bytes().all(|b| b == b's'))
            {
                toks.push(Tok::Elapsed(il.chars().next().unwrap_or('h'), inner.encode_utf16().count()));
                sec.is_date = true;
            } else if let Some(rest) = inner.strip_prefix('$') {
                toks.push(Tok::Lit(rest.split('-').next().unwrap_or("").to_string()));
            }
            i = j + 1;
            continue;
        }
        if starts(i, "general") {
            toks.push(Tok::General);
            sec.is_general = true;
            i += 7;
            continue;
        }
        if starts(i, "am/pm") {
            toks.push(Tok::AmPm);
            sec.has_am_pm = true;
            sec.is_date = true;
            i += 5;
            continue;
        }
        if starts(i, "a/p") {
            toks.push(Tok::Ap(src[i] == 'a'));
            sec.has_am_pm = true;
            sec.is_date = true;
            i += 3;
            continue;
        }
        let e_date = lc == 'e'
            && {
                // /^e{1,4}(?![+-])/ fails only for a single e followed by + or -
                let run = lower[i..].iter().take_while(|&&c| c == 'e').count();
                !(run == 1 && matches!(lower.get(i + 1), Some('+' | '-')))
            }
            && !lower[..i].iter().any(|c| matches!(c, '0' | '#' | '?'));
        if matches!(lc, 'y' | 'd' | 'h' | 's' | 'm') || e_date {
            let mut j = i;
            while j < src.len() && lower[j] == lc {
                j += 1;
            }
            toks.push(Tok::Date(if lc == 'e' { 'y' } else { lc }, j - i));
            sec.is_date = true;
            i = j;
            continue;
        }
        if lc == 'b' && sec.is_date {
            let mut j = i;
            while j < src.len() && lower[j] == 'b' {
                j += 1;
            }
            toks.push(Tok::Date('y', j - i));
            i = j;
            continue;
        }
        match ch {
            '0' | '#' | '?' => toks.push(Tok::Dig(ch)),
            '.' => toks.push(Tok::Dot),
            ',' => toks.push(Tok::Comma),
            '%' => toks.push(Tok::Pct),
            'E' | 'e' if matches!(src.get(i + 1), Some('+' | '-')) => {
                toks.push(Tok::Exp(src[i + 1]));
                i += 2;
                continue;
            }
            '@' => {
                toks.push(Tok::Text);
                sec.is_text = true;
            }
            '/' => toks.push(Tok::Slash),
            _ => toks.push(Tok::Lit(ch.to_string())),
        }
        i += 1;
    }
    // Resolve m/mm as minutes: after an hour token or before a seconds token
    for k in 0..toks.len() {
        if let Tok::Date('m', n) = toks[k] {
            if n > 2 {
                continue;
            }
            let unit = |t: &Tok| match t {
                Tok::Date(v, _) | Tok::Elapsed(v, _) => Some(*v),
                _ => None,
            };
            let prev = toks[..k].iter().rev().find_map(unit);
            let next = toks[k + 1..].iter().find_map(unit);
            if prev == Some('h') || next == Some('s') {
                toks[k] = Tok::Date('M', n);
            }
        }
    }
    if sec.is_date {
        // Fractional seconds: ".0", ".00" right after seconds in date formats
        let mut k = 0;
        while k < toks.len() {
            if toks[k] == Tok::Dot && toks.get(k + 1) == Some(&Tok::Dig('0')) {
                let mut j = k + 1;
                while toks.get(j) == Some(&Tok::Dig('0')) {
                    j += 1;
                }
                let n = j - k - 1;
                toks.splice(k..j, [Tok::Fsec(n)]);
            }
            k += 1;
        }
        // in date sections remaining digit/comma tokens are literals
        for t in &mut toks {
            let lit = match t {
                Tok::Dig(c) => c.to_string(),
                Tok::Comma => ",".into(),
                Tok::Dot => ".".into(),
                Tok::Slash => "/".into(),
                _ => continue,
            };
            *t = Tok::Lit(lit);
        }
        sec.tokens = toks;
    } else {
        sec.tokens = toks;
        analyze_number(&mut sec);
    }
    sec
}

fn analyze_number(sec: &mut Section) {
    let toks = &mut sec.tokens;
    sec.pct = toks.iter().filter(|t| **t == Tok::Pct).count();
    let exp_idx = toks.iter().position(|t| matches!(t, Tok::Exp(_)));
    let slash_idx = toks.iter().position(|t| *t == Tok::Slash);
    sec.has_exp = exp_idx.is_some();
    sec.is_fraction = slash_idx.is_some() && !sec.has_exp && toks.iter().any(|t| matches!(t, Tok::Dig(_)));
    if let (false, Some(s)) = (sec.is_fraction, slash_idx) {
        toks[s] = Tok::Lit("/".into());
    }
    let dot_idx = toks.iter().position(|t| *t == Tok::Dot);
    // second dots are literals
    if let Some(d) = dot_idx {
        for t in &mut toks[d + 1..] {
            if *t == Tok::Dot {
                *t = Tok::Lit(".".into());
            }
        }
    }
    let mant_end = exp_idx.unwrap_or(toks.len());
    // digit placeholders
    let digs: Vec<usize> = (0..mant_end).filter(|&k| matches!(toks[k], Tok::Dig(_))).collect();
    let (first_dig, last_dig) = (digs.first().map_or(-1, |&k| k as i64), digs.last().map_or(-1, |&k| k as i64));
    // commas: thousands separator if between digit placeholders in integer part; trailing commas scale
    sec.group = false;
    sec.scale = 0;
    let int_end = dot_idx.unwrap_or(mant_end);
    let mut k = 0;
    while k < toks.len() {
        if toks[k] != Tok::Comma {
            k += 1;
            continue;
        }
        let mut after = k + 1;
        while after < toks.len() && toks[after] == Tok::Comma {
            after += 1;
        }
        let prev_is_dig = k > 0 && matches!(toks[k - 1], Tok::Dig(_) | Tok::Comma);
        let next_is_dig = after < toks.len() && matches!(toks[after], Tok::Dig(_));
        if prev_is_dig && !next_is_dig && (k < int_end || dot_idx.is_none() || k as i64 > last_dig) {
            sec.scale += after - k;
            for t in &mut toks[k..after] {
                *t = Tok::Nop;
            }
            k = after;
            continue;
        }
        if (k as i64) > first_dig && k < int_end && first_dig >= 0 {
            sec.group = true;
            toks[k] = Tok::Nop;
        } else {
            toks[k] = Tok::Lit(",".into());
        }
        k += 1;
    }
    if sec.is_fraction {
        analyze_fraction(sec);
        return;
    }
    // count integer & fractional placeholders
    for k in 0..mant_end {
        if let Tok::Dig(c) = sec.tokens[k] {
            if dot_idx.is_some_and(|d| k > d) {
                sec.frac_ph.push(c);
            } else {
                sec.int_ph.push(c);
            }
        }
    }
    sec.dot_idx = dot_idx;
    if let Some(e) = exp_idx {
        sec.exp_ph =
            sec.tokens[e + 1..].iter().filter_map(|t| if let Tok::Dig(c) = t { Some(*c) } else { None }).collect();
    }
}

fn analyze_fraction(sec: &mut Section) {
    let toks = &sec.tokens;
    let Some(slash) = toks.iter().position(|t| *t == Tok::Slash) else { return };
    // numerator digits: contiguous digits immediately before the slash
    let mut ns = slash;
    while ns > 0 && matches!(toks[ns - 1], Tok::Dig(_)) {
        ns -= 1;
    }
    let mut de = slash + 1;
    let mut den_fixed = String::new();
    while de < toks.len() {
        match &toks[de] {
            Tok::Dig(_) => {}
            Tok::Lit(v) if v.bytes().any(|b| b.is_ascii_digit()) => den_fixed.push_str(v),
            _ => break,
        }
        de += 1;
    }
    let den_toks = &toks[slash + 1..de];
    let joined: String = den_toks
        .iter()
        .map(|t| match t {
            Tok::Dig(c) => c.to_string(),
            Tok::Lit(v) => v.clone(),
            _ => String::new(),
        })
        .collect();
    let chars = |ts: &[Tok]| ts.iter().filter_map(|t| if let Tok::Dig(c) = t { Some(*c) } else { None }).collect();
    sec.frac = Frac {
        num_start: ns,
        den_end: de,
        num_ph: chars(&toks[ns..slash]),
        den_ph: chars(den_toks),
        den_fixed: if den_fixed.is_empty() { 0.0 } else { parse_int_js(&joined) },
        int_idx: (0..ns).filter(|&k| matches!(toks[k], Tok::Dig(_))).collect(),
    };
}

struct Compiled {
    sections: Vec<Section>,
}

fn compile(code: &str) -> Rc<Compiled> {
    thread_local! {
        static CACHE: RefCell<HashMap<String, Rc<Compiled>>> = RefCell::new(HashMap::new());
    }
    CACHE.with(|c| {
        if let Some(hit) = c.borrow().get(code) {
            return Rc::clone(hit);
        }
        let chars: Vec<char> = code.chars().collect();
        let compiled =
            Rc::new(Compiled { sections: split_sections(&chars).iter().map(|s| tokenize_section(s)).collect() });
        let mut map = c.borrow_mut();
        if map.len() > 4096 {
            map.clear();
        }
        map.insert(code.to_string(), Rc::clone(&compiled));
        compiled
    })
}

// ---------- Formatting ----------

/// Placeholders filled with digits (v0 `fillDigits`): one string per placeholder (the first integer one takes
/// any extra digits).
fn fill_digits(ph: &[char], digits: &str, is_int: bool) -> Vec<String> {
    let d = digits.as_bytes();
    let pad = |c: char| match c {
        '0' => "0",
        '?' => " ",
        _ => "",
    };
    let mut out = vec![String::new(); ph.len()];
    if is_int {
        let mut di = d.len() as i64 - 1;
        for k in (0..ph.len()).rev() {
            if di >= 0 {
                out[k] = char::from(d[di as usize]).to_string();
                di -= 1;
            } else {
                out[k] = pad(ph[k]).to_string();
            }
        }
        if di >= 0 {
            let head = String::from_utf8_lossy(&d[..=di as usize]).into_owned();
            if ph.is_empty() {
                out.insert(0, head);
            } else {
                out[0] = head + &out[0];
            }
        }
    } else {
        // decimals: already rounded to ph.len(); trailing zeros dropped for '#', spaced for '?'
        let last_sig = d.iter().rposition(|&b| b != b'0').map_or(-1, |p| p as i64);
        for k in 0..ph.len() {
            let ch = d.get(k).map_or('0', |&b| char::from(b));
            out[k] = if (k as i64) <= last_sig { ch.to_string() } else { pad(ph[k]).to_string() };
        }
    }
    out
}

fn tok_text(t: &Tok, v: f64) -> String {
    match t {
        Tok::Lit(s) => s.clone(),
        Tok::Pct => "%".into(),
        Tok::Fill(_) => "\u{1}".into(),
        Tok::General => format_general(v.abs()),
        _ => String::new(),
    }
}

fn has_nonzero_digit(s: &str) -> bool {
    s.bytes().any(|b| (b'1'..=b'9').contains(&b))
}

fn format_number_section(v: f64, sec: &Section, use_minus: bool) -> String {
    let mut x = v.abs();
    x = x * js_pow(100.0, sec.pct as f64) / js_pow(1000.0, sec.scale as f64);
    let toks = &sec.tokens;
    let mut out = String::new();
    if sec.is_fraction {
        return format!("{}{}", if use_minus && v < 0.0 { "-" } else { "" }, format_fraction(x, sec));
    }
    let hash_lead = sec.int_ph.len() > 1 && sec.int_ph[0] == '#';
    if sec.has_exp {
        let int_n = sec.int_ph.len().max(1) as f64;
        let frac_n = sec.frac_ph.len();
        let mut e = if x == 0.0 { 0.0 } else { x.log10().floor() };
        // engineering style with more than one integer placeholder led by '#': exponent a multiple of int_n
        if hash_lead {
            e = (e / int_n).floor() * int_n;
        } else {
            e -= int_n - 1.0;
        }
        let mut m = if x == 0.0 { 0.0 } else { x / js_pow(10.0, e) };
        let mut p = fixed_parts(m, frac_n);
        if x != 0.0 && p.0.len() as f64 > int_n && !hash_lead {
            e += 1.0;
            m = x / js_pow(10.0, e);
            p = fixed_parts(m, frac_n);
        }
        let int_ph: &[char] = if sec.int_ph.is_empty() { &['0'] } else { &sec.int_ph };
        let int_digits = if p.0 == "0" && sec.int_ph.first() == Some(&'#') { "" } else { p.0.as_str() };
        let int_d = fill_digits(int_ph, int_digits, true);
        let frac_d = fill_digits(&sec.frac_ph, &p.1, false);
        let exp_d = fill_digits(&sec.exp_ph, &js_string(e.abs()), true);
        let (mut ii, mut fi, mut ei, mut after_exp) = (0, 0, 0, false);
        for (k, t) in toks.iter().enumerate() {
            match t {
                Tok::Dig(_) => {
                    let part = if after_exp {
                        ei += 1;
                        exp_d.get(ei - 1)
                    } else if sec.dot_idx.is_some_and(|d| k > d) {
                        fi += 1;
                        frac_d.get(fi - 1)
                    } else {
                        ii += 1;
                        int_d.get(ii - 1)
                    };
                    out.push_str(part.map_or("", String::as_str));
                }
                Tok::Dot => out.push('.'),
                Tok::Exp(sign) => {
                    out.push('E');
                    if e < 0.0 {
                        out.push('-');
                    } else if *sign == '+' {
                        out.push('+');
                    }
                    after_exp = true;
                }
                _ => out.push_str(&tok_text(t, v)),
            }
        }
        let minus = use_minus && v < 0.0 && has_nonzero_digit(&out);
        return format!("{}{out}", if minus { "-" } else { "" });
    }
    let p = fixed_parts(x, sec.frac_ph.len());
    let mut int_str = if p.0 == "0" { String::new() } else { p.0.clone() };
    if sec.group && !int_str.is_empty() {
        int_str = group_thousands(&int_str);
    }
    let int_d = fill_digits(&sec.int_ph, &int_str, true);
    let frac_d = fill_digits(&sec.frac_ph, &p.1, false);
    let (mut ii, mut fi) = (0, 0);
    for (k, t) in toks.iter().enumerate() {
        match t {
            Tok::Dig(_) => {
                if sec.dot_idx.is_some_and(|d| k > d) {
                    out.push_str(frac_d.get(fi).map_or("undefined", String::as_str));
                    fi += 1;
                } else {
                    out.push_str(int_d.get(ii).map_or("undefined", String::as_str));
                    ii += 1;
                }
            }
            Tok::Dot => out.push('.'),
            _ => out.push_str(&tok_text(t, v)),
        }
    }
    if sec.int_ph.is_empty() && !int_str.is_empty() {
        out = int_str + &out; // e.g. format ".00" with value 12.5
    }
    let is_zero = !has_nonzero_digit(&p.0) && !has_nonzero_digit(&p.1);
    format!("{}{out}", if use_minus && v < 0.0 && !is_zero { "-" } else { "" })
}

fn best_fraction(x: f64, max_den: f64) -> (f64, f64) {
    let (mut best_n, mut best_d) = (js_round(x), 1.0);
    let mut best_err = (x - best_n).abs();
    let mut d = 1.0;
    while d <= max_den {
        let n = js_round(x * d);
        let err = (x - n / d).abs();
        if err < best_err - 1e-12 {
            best_err = err;
            best_n = n;
            best_d = d;
        }
        d += 1.0;
    }
    (best_n, best_d)
}

fn pad_ph(s: &str, ph: &[char]) -> String {
    let mut out = s.to_string();
    let mut k = ph.len() as i64 - s.len() as i64 - 1;
    while k >= 0 {
        let p = match ph[k as usize] {
            '0' => "0",
            '?' => " ",
            _ => "",
        };
        out.insert_str(0, p);
        k -= 1;
    }
    out
}
fn pad_ph_right(s: &str, ph: &[char]) -> String {
    let mut out = s.to_string();
    for k in s.len()..ph.len() {
        out.push_str(match ph[k] {
            '0' => "0",
            '?' => " ",
            _ => "",
        });
    }
    out
}

fn truthy(x: f64) -> bool {
    x != 0.0 && !x.is_nan()
}

fn format_fraction(x: f64, sec: &Section) -> String {
    let (f, toks) = (&sec.frac, &sec.tokens);
    let has_int = !f.int_idx.is_empty();
    let mut whole = if has_int { x.floor() } else { 0.0 };
    let rem = x - whole;
    let (mut n, d) = if truthy(f.den_fixed) {
        (js_round(rem * f.den_fixed), f.den_fixed)
    } else {
        best_fraction(rem, js_pow(10.0, f.den_ph.len() as f64) - 1.0)
    };
    if n == d && has_int {
        whole += 1.0;
        n = 0.0;
    }
    let mut out = String::new();
    let whole_str = if whole == 0.0 && has_int && n != 0.0 { String::new() } else { js_string(whole) };
    let mut int_done = false;
    let mut k = 0;
    while k < toks.len() {
        let t = &toks[k];
        if k < f.num_start {
            if matches!(t, Tok::Dig(_)) {
                if !int_done {
                    if has_int {
                        if whole_str.is_empty() {
                            if toks[f.int_idx[0]] == Tok::Dig('0') {
                                out.push('0');
                            }
                        } else {
                            out.push_str(&whole_str);
                        }
                    }
                    int_done = true;
                }
            } else if n == 0.0 && has_int && *t == Tok::Lit(" ".into()) {
                out.push(' ');
            } else {
                out.push_str(&tok_text(t, x));
            }
            k += 1;
            continue;
        }
        if k == f.num_start {
            if n == 0.0 && has_int {
                // Excel blanks out the fraction part when it is zero
                let fixed_len = if truthy(f.den_fixed) { js_string(f.den_fixed).len() } else { 0 };
                let width = f.num_ph.len() + 1 + f.den_ph.len().max(fixed_len);
                out.push_str(&" ".repeat(width));
            } else {
                out.push_str(&pad_ph(&js_string(n), &f.num_ph));
                out.push('/');
                if truthy(f.den_fixed) {
                    out.push_str(&js_string(d));
                } else {
                    out.push_str(&pad_ph_right(&js_string(d), &f.den_ph));
                }
            }
            k = f.den_end;
            continue;
        }
        out.push_str(&tok_text(t, x));
        k += 1;
    }
    out
}

fn pad2(n: u32) -> String {
    format!("{n:02}")
}

fn format_date_section(v: f64, sec: &Section) -> Option<String> {
    if !(0.0..2_958_466.0).contains(&v) {
        return None;
    }
    // round to the precision shown: fractional seconds keep milliseconds, otherwise whole seconds
    let has_fsec = sec.tokens.iter().any(|t| matches!(t, Tok::Fsec(_)));
    let vv = if has_fsec { v } else { js_round(v * 86400.0) / 86400.0 };
    let dt = serial_to_date(vv)?;
    let mut out = String::new();
    for t in &sec.tokens {
        match t {
            Tok::Date(kind, n) => match kind {
                'y' => {
                    if *n <= 2 {
                        let _ = write!(out, "{:02}", dt.y % 100);
                    } else {
                        let _ = write!(out, "{:04}", dt.y);
                    }
                }
                'm' => match n {
                    1 => out.push_str(&dt.m.to_string()),
                    2 => out.push_str(&pad2(dt.m)),
                    3 => out.push_str(&MONTHS[dt.m as usize - 1][..3]),
                    5 => out.push_str(&MONTHS[dt.m as usize - 1][..1]),
                    _ => out.push_str(MONTHS[dt.m as usize - 1]),
                },
                'd' => match n {
                    1 => out.push_str(&dt.d.to_string()),
                    2 => out.push_str(&pad2(dt.d)),
                    3 => out.push_str(&DAYS[dt.dow as usize][..3]),
                    _ => out.push_str(DAYS[dt.dow as usize]),
                },
                'h' => {
                    let mut h = dt.h;
                    if sec.has_am_pm {
                        h %= 12;
                        if h == 0 {
                            h = 12;
                        }
                    }
                    out.push_str(&if *n >= 2 { pad2(h) } else { h.to_string() });
                }
                'M' => out.push_str(&if *n >= 2 { pad2(dt.mi) } else { dt.mi.to_string() }),
                's' => out.push_str(&if *n >= 2 { pad2(dt.s) } else { dt.s.to_string() }),
                _ => {}
            },
            Tok::Elapsed(kind, n) => {
                let val = match kind {
                    'h' => (vv * 24.0 + 1e-9).floor(),
                    'm' => (vv * 1440.0 + 1e-9).floor(),
                    _ => (vv * 86400.0 + 0.5).floor(),
                };
                let _ = write!(out, "{:0>n$}", js_string(val));
            }
            Tok::Fsec(n) => {
                let s = to_fixed(f64::from(dt.ms) / 1000.0, *n);
                out.push_str(&s[1..]);
            }
            Tok::AmPm => out.push_str(if dt.h < 12 { "AM" } else { "PM" }),
            Tok::Ap(lower) => out.push(match (dt.h < 12, *lower) {
                (true, true) => 'a',
                (true, false) => 'A',
                (false, true) => 'p',
                (false, false) => 'P',
            }),
            Tok::Text => {}
            _ => out.push_str(&tok_text(t, v)),
        }
    }
    Some(out)
}

fn cond_match((op, c): (CondOp, f64), v: f64) -> bool {
    match op {
        CondOp::Lt => v < c,
        CondOp::Gt => v > c,
        CondOp::Eq => v == c,
        CondOp::Le => v <= c,
        CondOp::Ge => v >= c,
        CondOp::Ne => v != c,
    }
}

/// A value to format.
#[derive(Debug, Clone, Copy)]
pub enum FmtValue<'a> {
    /// Empty cell.
    Blank,
    /// A number.
    Num(f64),
    /// Text.
    Text(&'a str),
    /// TRUE / FALSE.
    Bool(bool),
    /// An error, as its text (`#N/A`).
    Err(&'a str),
}

/// A formatted value.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Formatted {
    /// The text shown.
    pub text: String,
    /// The section's color (`#RRGGBB`), if any.
    pub color: Option<&'static str>,
    /// Where a `*x` repeat-fill expands to the cell width (a UTF-16 offset into `text`).
    pub fill: Option<usize>,
    /// The value can't be shown in this format (a date out of range): `text` is `##########`.
    pub overflow: bool,
}

/// Formats a value with an Excel number format code (v0 `NumFmt.format`).
pub fn format(v: FmtValue, code: &str) -> Formatted {
    let mut r = format_inner(v, code);
    if let Some(byte) = r.text.find('\u{1}') {
        r.fill = Some(r.text[..byte].encode_utf16().count());
        r.text = r.text.replace('\u{1}', "");
    }
    r
}

fn plain(text: String, color: Option<&'static str>) -> Formatted {
    Formatted { text, color, ..Formatted::default() }
}

fn format_inner(v: FmtValue, code: &str) -> Formatted {
    let x = match v {
        FmtValue::Blank => return plain(String::new(), None),
        FmtValue::Err(e) => return plain(e.to_string(), None),
        FmtValue::Bool(b) => return plain(if b { "TRUE" } else { "FALSE" }.into(), None),
        FmtValue::Num(x) if code.is_empty() || code == "General" || code == "general" => {
            return plain(format_general(x), None)
        }
        FmtValue::Text(s) if code.is_empty() || code == "General" || code == "general" => {
            return plain(s.to_string(), None)
        }
        FmtValue::Text(s) => {
            let c = compile(code);
            let secs = &c.sections;
            let sec = if secs.len() >= 4 {
                &secs[3]
            } else if secs[0].is_text {
                &secs[0]
            } else {
                return plain(s.to_string(), None);
            };
            let mut out = String::new();
            for t in &sec.tokens {
                match t {
                    Tok::Text => out.push_str(s),
                    Tok::Lit(l) => out.push_str(l),
                    _ => {}
                }
            }
            return plain(out, sec.color);
        }
        FmtValue::Num(x) => x,
    };
    if !x.is_finite() {
        return plain(js_string(x), None);
    }
    let c = compile(code);
    let secs = &c.sections;
    // choose the section
    let num_secs = secs.len().min(3);
    let has_cond = secs[..num_secs].iter().any(|s| s.cond.is_some());
    let get = |i: usize| secs.get(i);
    let (idx, use_minus);
    if has_cond {
        idx = if secs[0].cond.is_some_and(|cd| cond_match(cd, x)) {
            0
        } else if get(1).is_some_and(|s| s.cond.is_some_and(|cd| cond_match(cd, x))) {
            1
        } else if get(1).is_some_and(|s| s.cond.is_none()) && secs[0].cond.is_none() {
            1
        } else if get(2).is_some_and(|s| !s.is_text) {
            2
        } else if get(1).is_some_and(|s| s.cond.is_none()) {
            1
        } else {
            0
        };
        // in conditional formats negative numbers keep their sign only in the first section
        use_minus = x < 0.0 && (idx == 0 || secs[idx].cond.is_some() || secs.len() < 2);
    } else if num_secs == 1 {
        idx = 0;
        use_minus = true;
    } else if x > 0.0 || (x == 0.0 && num_secs < 3) {
        idx = 0;
        use_minus = false;
    } else if x < 0.0 {
        idx = 1;
        use_minus = false;
    } else {
        idx = 2;
        use_minus = false;
    }
    let sec = &secs[idx];
    let has_digits = sec.tokens.iter().any(|t| matches!(t, Tok::Dig(_)));
    if sec.is_text
        && !sec.is_date
        && !sec.tokens.iter().any(|t| matches!(t, Tok::Dig(_) | Tok::General))
        && sec.tokens.len() == 1
        && sec.tokens[0] == Tok::Text
    {
        // a number shown with a text-only section: Excel shows the number
        return plain(format_general(x), sec.color);
    }
    if sec.is_date {
        return match format_date_section(x, sec) {
            Some(t) => plain(t, sec.color),
            None => Formatted { text: "#".repeat(10), color: sec.color, fill: None, overflow: true },
        };
    }
    if sec.is_general && !has_digits {
        let out: String = sec.tokens.iter().map(|t| tok_text(t, x)).collect();
        return plain(format!("{}{out}", if use_minus && x < 0.0 { "-" } else { "" }), sec.color);
    }
    if !has_digits {
        return plain(sec.tokens.iter().map(|t| tok_text(t, x)).collect(), sec.color);
    }
    plain(format_number_section(x, sec, use_minus), sec.color)
}

/// Whether a format code's first section shows dates or times (v0 `NumFmt.isDateFormat`).
pub fn is_date_code(code: &str) -> bool {
    if code.is_empty() || code == "General" {
        return false;
    }
    compile(code).sections[0].is_date
}

#[cfg(test)]
mod tests {
    use super::*;

    fn f(x: f64, code: &str) -> String {
        format(FmtValue::Num(x), code).text
    }

    #[test]
    fn common_formats() {
        assert_eq!(f(1234.567, "#,##0.00"), "1,234.57");
        assert_eq!(f(-1234.5, "#,##0.00;(#,##0.00)"), "(1,234.50)");
        assert_eq!(f(0.256, "0.0%"), "25.6%");
        assert_eq!(f(12345.0, "0.00E+00"), "1.23E+04");
        assert_eq!(f(1.25, "# ?/?"), "1 1/4");
        assert_eq!(f(45000.5, "yyyy-mm-dd hh:mm"), "2023-03-15 12:00");
        assert_eq!(f(1.5, "[h]:mm"), "36:00");
        assert_eq!(f(1_234_567.0, "#,##0,"), "1,235");
        assert_eq!(format(FmtValue::Text("ab"), "\"x\"@").text, "xab");
    }

    #[test]
    fn serial_dates() {
        let d = serial_to_date(60.0).unwrap_or_else(|| unreachable!());
        assert_eq!((d.y, d.m, d.d), (1900, 2, 29));
        let d = serial_to_date(61.0).unwrap_or_else(|| unreachable!());
        assert_eq!((d.y, d.m, d.d), (1900, 3, 1));
        let d = serial_to_date(45000.0).unwrap_or_else(|| unreachable!());
        assert_eq!((d.y, d.m, d.d, d.dow), (2023, 3, 15, 3));
    }
}
