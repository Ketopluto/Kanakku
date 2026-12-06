// SPDX-License-Identifier: MIT OR Apache-2.0
//! Typed-input parsing: what a piece of text becomes when it is typed into a cell or imported from CSV.
//!
//! This is a faithful port of the v0 prototype's `NumFmt.parseInput` (legacy/js/core/numfmt.js), so the
//! native CSV importer gives exactly the values the v0 importer gives. Its behaviour is a regression
//! reference, not verified against Excel (see legacy/tests/README.md); Excel-verified cases arrive with the
//! golden tests. JavaScript semantics are kept where they differ from Rust's defaults: whitespace is the
//! ECMAScript set (`trim`, `\s`), `.` in patterns excludes line terminators, and `\d` is ASCII.

use std::borrow::Cow;
use std::sync::LazyLock;

use regex::Regex;

use crate::dates::{date_to_serial, days_in_month, time_to_serial};

/// Error values, in the order the data-table store numbers them.
pub const ERRORS: [&str; 10] =
    ["#NULL!", "#DIV/0!", "#VALUE!", "#REF!", "#NAME?", "#NUM!", "#N/A", "#SPILL!", "#CALC!", "#GETTING_DATA"];

/// The value a piece of input text stands for.
#[derive(Debug, Clone, PartialEq)]
pub enum Input<'a> {
    /// Nothing (the empty string).
    Empty,
    /// A formula (`=...`, longer than just `=`); the text is kept as typed.
    Formula(&'a str),
    /// A number, with the number format the input implies (`None` = General).
    Number(f64, Option<Cow<'static, str>>),
    /// Text. `apostrophe` is true when a leading `'` forced text (the apostrophe is removed).
    Text {
        /// The text value.
        value: &'a str,
        /// The input started with an apostrophe.
        apostrophe: bool,
    },
    /// TRUE or FALSE.
    Bool(bool),
    /// An error value; the index into [`ERRORS`].
    Error(u8),
}

/// ECMAScript `WhiteSpace` and `LineTerminator` characters (what `String.prototype.trim` removes).
pub const fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}' | '\u{FEFF}'
    )
}

/// `String.prototype.trim`.
pub fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

// ECMAScript `\s` and `.` (without the s flag) as regex classes.
macro_rules! ws {
    () => {
        r"[\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]"
    };
}
macro_rules! dot {
    () => {
        r"[^\n\r\x{2028}\x{2029}]"
    };
}

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("built-in pattern is valid")
}

static NUMERIC: LazyLock<Regex> =
    LazyLock::new(|| re(concat!("^", ws!(), r"*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?", ws!(), "*$")));
static PAREN: LazyLock<Regex> = LazyLock::new(|| re(concat!(r"^\((", dot!(), r"*)\)$")));
static PLAIN: LazyLock<Regex> = LazyLock::new(|| re(r"^(\d{1,3}(?:,\d{3})+|\d+)?(\.\d*)?$"));
static FRACTION: LazyLock<Regex> = LazyLock::new(|| re(concat!(r"^(-?)(\d+)", ws!(), r"+(\d+)/(\d+)$")));
static TIME: LazyLock<Regex> =
    LazyLock::new(|| re(concat!(r"(?i)^(\d{1,2}):(\d{1,2})(?::(\d{1,2}(?:\.\d+)?))?", ws!(), r"*(am|pm|a|p)?$")));
static DATE_YMD: LazyLock<Regex> = LazyLock::new(|| re(r"^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$"));
static DATE_MDY: LazyLock<Regex> = LazyLock::new(|| re(r"^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})$"));
static DATE_MD: LazyLock<Regex> = LazyLock::new(|| re(r"^(\d{1,2})/(\d{1,2})$"));
static DATE_D_MON_Y: LazyLock<Regex> =
    LazyLock::new(|| re(concat!(r"^(\d{1,2})[-", ws!(), r"]([A-Za-z]{3,9})(?:[-,]|", ws!(), r")*(\d{2}|\d{4})?$")));
static DATE_MON_D_Y: LazyLock<Regex> =
    LazyLock::new(|| re(concat!(r"^([A-Za-z]{3,9})\.?", ws!(), r"+(\d{1,2}),?", ws!(), r"+(\d{4})$")));
static DATE_MON_Y: LazyLock<Regex> = LazyLock::new(|| re(concat!(r"^([A-Za-z]{3,9})[-", ws!(), r"](\d{2}|\d{4})$")));
static DATE_TIME: LazyLock<Regex> = LazyLock::new(|| {
    re(concat!(
        "(?i)^(",
        dot!(),
        "+?)",
        ws!(),
        r"+(\d{1,2}:\d{1,2}(?::\d{1,2}(?:\.\d+)?)?",
        ws!(),
        r"*(?:am|pm|a|p)?)$"
    ))
});

const MONTHS: [&str; 12] = [
    "january",
    "february",
    "march",
    "april",
    "may",
    "june",
    "july",
    "august",
    "september",
    "october",
    "november",
    "december",
];

/// Month number for a full or three-letter English month name (and "sept"), case-insensitive.
fn month_number(name: &str) -> Option<i32> {
    let l = name.to_ascii_lowercase();
    if l == "sept" {
        return Some(9);
    }
    MONTHS.iter().zip(1..).find(|(m, _)| **m == l || m[..3] == l).map(|(_, n)| n)
}

/// Integer value of an ASCII digit string (at most 4 digits here).
fn int(s: &str) -> i32 {
    s.parse().unwrap_or(0)
}

/// Two-digit years: 00–29 are 2000–2029, 30–99 are 1930–1999.
fn year2(y: &str) -> i32 {
    let n = int(y);
    if y.len() <= 2 {
        if n < 30 {
            2000 + n
        } else {
            1900 + n
        }
    } else {
        n
    }
}

fn valid_date(y: i32, m: i32, d: i32) -> bool {
    (1..=12).contains(&m)
        && d >= 1
        && (1900..=9999).contains(&y)
        && u32::try_from(d).is_ok_and(|d| d <= days_in_month(y, m.unsigned_abs()))
}

/// Parse a time of day. Returns the serial fraction and its format.
pub fn parse_time(s: &str) -> Option<(f64, &'static str)> {
    let c = TIME.captures(s)?;
    let mut h = int(&c[1]);
    let mi = int(&c[2]);
    let sec: f64 = c.get(3).map_or(0.0, |m| m.as_str().parse().unwrap_or(0.0));
    if mi > 59 || sec >= 60.0 {
        return None;
    }
    let ampm = c.get(4).map(|m| m.as_str());
    if let Some(ap) = ampm {
        if h > 12 || h == 0 {
            return None;
        }
        let pm = ap.as_bytes()[0].eq_ignore_ascii_case(&b'p');
        if h == 12 {
            h = 0;
        }
        if pm {
            h += 12;
        }
    }
    let has_sec = c.get(3).is_some();
    let fmt = match (ampm.is_some(), has_sec, h > 23) {
        (true, true, _) => "h:mm:ss AM/PM",
        (true, false, _) => "h:mm AM/PM",
        (false, true, false) => "h:mm:ss",
        (false, false, false) => "h:mm",
        (false, true, true) => "[h]:mm:ss",
        (false, false, true) => "[h]:mm",
    };
    Some((time_to_serial(f64::from(h), f64::from(mi), sec), fmt))
}

/// Parse a date. `current_year` fills in dates typed without a year. Returns the serial and its format.
pub fn parse_date(s: &str, current_year: i32) -> Option<(f64, &'static str)> {
    let (y, mo, d, fmt);
    if let Some(c) = DATE_YMD.captures(s) {
        (y, mo, d, fmt) = (int(&c[1]), int(&c[2]), int(&c[3]), "m/d/yyyy");
    } else if let Some(c) = DATE_MDY.captures(s) {
        (y, mo, d, fmt) = (year2(&c[3]), int(&c[1]), int(&c[2]), "m/d/yyyy");
    } else if let Some(c) = DATE_MD.captures(s) {
        (y, mo, d, fmt) = (current_year, int(&c[1]), int(&c[2]), "d-mmm");
    } else if let Some((c, m)) = DATE_D_MON_Y.captures(s).and_then(|c| month_number(&c[2]).map(|m| (c, m))) {
        let yr = c.get(3).map(|y| year2(y.as_str()));
        (y, mo, d, fmt) = (yr.unwrap_or(current_year), m, int(&c[1]), if yr.is_some() { "d-mmm-yy" } else { "d-mmm" });
    } else if let Some((c, m)) = DATE_MON_D_Y.captures(s).and_then(|c| month_number(&c[1]).map(|m| (c, m))) {
        (y, mo, d, fmt) = (int(&c[3]), m, int(&c[2]), "d-mmm-yy");
    } else if let Some((c, m)) = DATE_MON_Y.captures(s).and_then(|c| month_number(&c[1]).map(|m| (c, m))) {
        (y, mo, d, fmt) = (year2(&c[2]), m, 1, "mmm-yy");
    } else {
        return None;
    }
    if !valid_date(y, mo, d) {
        return None;
    }
    Some((date_to_serial(y, mo.unsigned_abs(), d.unsigned_abs()), fmt))
}

/// True for the number formats [`parse_input`] produces that display dates or times.
pub fn is_date_format(fmt: &str) -> bool {
    matches!(
        fmt,
        "m/d/yyyy"
            | "d-mmm"
            | "d-mmm-yy"
            | "mmm-yy"
            | "m/d/yyyy h:mm"
            | "h:mm"
            | "h:mm:ss"
            | "h:mm AM/PM"
            | "h:mm:ss AM/PM"
            | "[h]:mm"
            | "[h]:mm:ss"
    )
}

/// Numbers with a sign, parentheses, currency symbol, percent sign or thousands separators.
fn parse_affixed(t: &str) -> Option<Input<'static>> {
    // negative in parentheses, then sign, currency and percent
    let mut neg = false;
    let mut body = t;
    if let Some(c) = PAREN.captures(body) {
        neg = true;
        body = js_trim(c.get(1).map_or("", |m| m.as_str()));
    }
    if let Some(rest) = body.strip_prefix(['-', '+']) {
        if body.starts_with('-') {
            neg = !neg;
        }
        body = js_trim(rest);
    }
    let mut currency = false;
    if let Some(rest) = body.strip_prefix('$') {
        currency = true;
        body = js_trim(rest);
        if let Some(rest) = body.strip_prefix('-') {
            neg = !neg;
            body = rest;
        }
    }
    let mut pct = false;
    if let Some(rest) = body.strip_suffix('%') {
        pct = true;
        body = js_trim(rest);
    }
    if let Some(c) = PLAIN.captures(body) {
        let int_part = c.get(1).map(|m| m.as_str());
        let frac = c.get(2).map(|m| m.as_str());
        if int_part.is_some() || frac.is_some_and(|f| f.len() > 1) {
            let mut num = int_part.unwrap_or("0").replace(',', "");
            if let Some(f) = frac.filter(|f| *f != ".") {
                num.push_str(f);
            }
            let mut v: f64 = num.parse().unwrap_or(0.0);
            let decs = frac.map_or(0, |f| f.len().saturating_sub(1));
            let grouped = int_part.is_some_and(|i| i.contains(','));
            if neg {
                v = -v;
            }
            if pct {
                let fmt = if decs > 0 { Cow::Owned(format!("0.{}%", "0".repeat(decs))) } else { Cow::Borrowed("0%") };
                return Some(Input::Number(v / 100.0, Some(fmt)));
            }
            if currency {
                return Some(Input::Number(v, Some(Cow::Borrowed(if decs > 0 { "$#,##0.00" } else { "$#,##0" }))));
            }
            if grouped {
                return Some(Input::Number(v, Some(Cow::Borrowed(if decs > 0 { "#,##0.00" } else { "#,##0" }))));
            }
            return Some(Input::Number(v, None));
        }
    }
    None
}

/// Interpret text typed into a cell (or a CSV field). `current_year` is the local year, used for dates
/// typed without one (such as `3/4`).
pub fn parse_input(s: &str, current_year: i32) -> Input<'_> {
    if s.is_empty() {
        return Input::Empty;
    }
    if s.starts_with('=') && s.len() > 1 {
        return Input::Formula(s);
    }
    if let Some(rest) = s.strip_prefix('\'') {
        return Input::Text { value: rest, apostrophe: true };
    }
    let t = js_trim(s);
    let text = Input::Text { value: s, apostrophe: false };
    if t.is_empty() {
        return text;
    }
    let u = t.to_uppercase();
    match u.as_str() {
        "TRUE" => return Input::Bool(true),
        "FALSE" => return Input::Bool(false),
        _ => {}
    }
    if let Some(i) = ERRORS.iter().position(|e| *e == u) {
        return Input::Error(u8::try_from(i).unwrap_or(0));
    }
    // every number form below needs an ASCII digit: plain text skips the date, time and fraction parsers
    if !t.bytes().any(|b| b.is_ascii_digit()) {
        return text;
    }
    if NUMERIC.is_match(t) {
        let v: f64 = t.parse().unwrap_or(0.0);
        if t.contains(['e', 'E']) {
            return Input::Number(v, Some(Cow::Borrowed("0.00E+00")));
        }
        return Input::Number(v, None);
    }
    if let Some(v) = parse_affixed(t) {
        return v;
    }
    // fraction "1 1/2" (only when it isn't a valid date)
    if let Some(c) = FRACTION.captures(t) {
        let den: f64 = c[4].parse().unwrap_or(0.0);
        if den > 0.0 {
            let whole: f64 = c[2].parse().unwrap_or(0.0);
            let num: f64 = c[3].parse().unwrap_or(0.0);
            let v = whole + num / den;
            return Input::Number(if c[1].is_empty() { v } else { -v }, Some(Cow::Borrowed("# ?/?")));
        }
    }
    if let Some((v, fmt)) = parse_time(t) {
        return Input::Number(v, Some(Cow::Borrowed(fmt)));
    }
    if let Some((v, fmt)) = parse_date(t, current_year) {
        return Input::Number(v, Some(Cow::Borrowed(fmt)));
    }
    if let Some(c) = DATE_TIME.captures(t) {
        if let (Some((d, _)), Some((tm, _))) = (parse_date(&c[1], current_year), parse_time(&c[2])) {
            return Input::Number(d + tm, Some(Cow::Borrowed("m/d/yyyy h:mm")));
        }
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    const Y: i32 = 2026;

    fn num(s: &str) -> (f64, Option<String>) {
        match parse_input(s, Y) {
            Input::Number(v, f) => (v, f.map(Cow::into_owned)),
            other => panic!("{s:?} -> {other:?}"),
        }
    }
    fn is_text(s: &str) -> bool {
        matches!(parse_input(s, Y), Input::Text { .. })
    }

    #[test]
    fn plain_numbers() {
        assert_eq!(num("42"), (42.0, None));
        assert_eq!(num(" -3.5 "), (-3.5, None));
        assert_eq!(num("1."), (1.0, None));
        assert_eq!(num(".5"), (0.5, None));
        assert_eq!(num("+7"), (7.0, None));
        assert_eq!(num("1.e5"), (100_000.0, Some("0.00E+00".into())));
        assert_eq!(num("1E-2"), (0.01, Some("0.00E+00".into())));
        assert_eq!(num("61126900166"), (61_126_900_166.0, None));
        assert!(num("-0").0.is_sign_negative());
    }

    #[test]
    fn currency_percent_grouping_parentheses() {
        assert_eq!(num("$1,234.50"), (1234.5, Some("$#,##0.00".into())));
        assert_eq!(num("$-5"), (-5.0, Some("$#,##0".into())));
        assert_eq!(num("(12)"), (-12.0, None));
        assert_eq!(num("- 12"), (-12.0, None));
        assert_eq!(num("12.5%"), (0.125, Some("0.0%".into())));
        assert_eq!(num("50 %"), (0.5, Some("0%".into())));
        assert_eq!(num("1,234"), (1234.0, Some("#,##0".into())));
        assert!(is_text("1,23"));
        assert!(is_text("$"));
        assert!(is_text("."));
    }

    #[test]
    fn fractions_times_dates() {
        assert_eq!(num("1 1/2"), (1.5, Some("# ?/?".into())));
        assert_eq!(num("-2 3/4"), (-2.75, Some("# ?/?".into())));
        assert_eq!(num("12:00"), (0.5, Some("h:mm".into())));
        assert_eq!(num("6:00 am"), (0.25, Some("h:mm AM/PM".into())));
        assert_eq!(num("12:00 AM"), (0.0, Some("h:mm AM/PM".into())));
        assert_eq!(num("25:00").1, Some("[h]:mm".into()));
        assert!(is_text("13:00 pm"));
        assert!(is_text("10:60"));
        assert_eq!(num("2024-02-20"), (45342.0, Some("m/d/yyyy".into())));
        assert_eq!(num("2/20/2024"), (45342.0, Some("m/d/yyyy".into())));
        assert_eq!(num("2/20/24"), (45342.0, Some("m/d/yyyy".into())));
        assert_eq!(num("20-Feb-2024"), (45342.0, Some("d-mmm-yy".into())));
        assert_eq!(num("20 feb"), (date_to_serial(Y, 2, 20), Some("d-mmm".into())));
        assert_eq!(num("20-Feb24"), (45342.0, Some("d-mmm-yy".into())));
        assert_eq!(num("Feb 20, 2024"), (45342.0, Some("d-mmm-yy".into())));
        assert_eq!(num("Sept-24").1, Some("mmm-yy".into()));
        assert_eq!(num("3/4"), (date_to_serial(Y, 3, 4), Some("d-mmm".into())));
        assert_eq!(num("1900-02-29"), (60.0, Some("m/d/yyyy".into())));
        assert!(is_text("2023-02-29"));
        assert!(is_text("1899-12-31"));
        assert_eq!(num("2/20/2024 6:00 PM"), (45342.75, Some("m/d/yyyy h:mm".into())));
        assert_eq!(num("Feb 20, 2024  18:00"), (45342.75, Some("m/d/yyyy h:mm".into())));
    }

    #[test]
    fn other_kinds() {
        assert_eq!(parse_input("", Y), Input::Empty);
        assert_eq!(parse_input("=A1", Y), Input::Formula("=A1"));
        assert_eq!(parse_input("=", Y), Input::Text { value: "=", apostrophe: false });
        assert_eq!(parse_input("'12", Y), Input::Text { value: "12", apostrophe: true });
        assert_eq!(parse_input(" true ", Y), Input::Bool(true));
        assert_eq!(parse_input("False", Y), Input::Bool(false));
        assert_eq!(parse_input("#n/a", Y), Input::Error(6));
        assert_eq!(parse_input("   ", Y), Input::Text { value: "   ", apostrophe: false });
        assert_eq!(parse_input("\u{FEFF}5", Y), Input::Number(5.0, None));
        assert!(is_text("STOP & SHOP"));
        assert!(is_text("abc 12"));
    }
}
