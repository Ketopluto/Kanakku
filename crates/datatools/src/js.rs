// SPDX-License-Identifier: MIT OR Apache-2.0
//! The JavaScript semantics the v0 engines rely on (loose values from configurations, `String()`,
//! `Number()`, truthiness, `localeCompare`, `Array.prototype.sort`), and the wire format of cell values.
//!
//! Cell values travel as JSON: `null` (blank), numbers, strings, booleans, `{"e": "#N/A"}` for errors and
//! `{"f": "Infinity" | "-Infinity" | "NaN"}` for numbers JSON can't write.

// Ports of JavaScript: exact float tests mirror it.
#![allow(clippy::float_cmp, clippy::many_single_char_names)]

use std::cmp::Ordering;
use std::sync::Arc;

use calc::{ErrCode, Value};
use serde_json::{json, Value as J};

/// A cell value from its wire form.
pub fn from_json(j: &J) -> Value {
    match j {
        J::Null | J::Array(_) => Value::Blank,
        J::Bool(b) => Value::Bool(*b),
        J::Number(n) => Value::Num(n.as_f64().unwrap_or(0.0)),
        J::String(s) => Value::Text(Arc::from(s.as_str())),
        J::Object(o) => {
            // {"code"} is a v0 FormulaError as JSON.stringify writes it
            if let Some(e) = o.get("e").or_else(|| o.get("code")).and_then(J::as_str) {
                Value::Err(ErrCode::from_text(e).unwrap_or(ErrCode::NA))
            } else if let Some(f) = o.get("f").and_then(J::as_str) {
                Value::Num(match f {
                    "Infinity" => f64::INFINITY,
                    "-Infinity" => f64::NEG_INFINITY,
                    _ => f64::NAN,
                })
            } else {
                Value::Blank
            }
        }
    }
}

/// A number in wire form.
pub fn num_json(x: f64) -> J {
    if x.is_finite() {
        // -0 goes as 0, as JSON.stringify writes it
        json!(if x == 0.0 { 0.0 } else { x })
    } else {
        json!({ "f": js_num_string(x) })
    }
}

/// A cell value in wire form.
pub fn to_json(v: &Value) -> J {
    match v {
        Value::Num(x) => num_json(*x),
        Value::Text(s) => J::String(s.to_string()),
        Value::Bool(b) => J::Bool(*b),
        Value::Err(e) => json!({ "e": e.text() }),
        _ => J::Null,
    }
}

/// `String(x)` for a number.
pub fn js_num_string(x: f64) -> String {
    numfmt::jsnum::js_string(x)
}

/// `String(v)` for a cell value (errors print their code; blank is `null`, as `String(null)`).
pub fn value_string(v: &Value) -> String {
    match v {
        Value::Num(x) => js_num_string(*x),
        Value::Text(s) => s.to_string(),
        Value::Bool(b) => if *b { "true" } else { "false" }.into(),
        Value::Err(e) => e.text().into(),
        _ => "null".into(),
    }
}

/// JavaScript truthiness of an optional JSON value (`undefined` when absent).
pub fn truthy(j: Option<&J>) -> bool {
    match j {
        None | Some(J::Null) => false,
        Some(J::Bool(b)) => *b,
        Some(J::Number(n)) => n.as_f64().is_some_and(|x| x != 0.0 && !x.is_nan()),
        Some(J::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `String(v)` for an optional JSON value.
pub fn jstr(j: Option<&J>) -> String {
    match j {
        None => "undefined".into(),
        Some(J::Null) => "null".into(),
        Some(J::Bool(b)) => if *b { "true" } else { "false" }.into(),
        Some(J::Number(n)) => js_num_string(n.as_f64().unwrap_or(0.0)),
        Some(J::String(s)) => s.clone(),
        Some(J::Array(a)) => a
            .iter()
            .map(|x| if x.is_null() { String::new() } else { jstr(Some(x)) })
            .collect::<Vec<_>>()
            .join(","),
        Some(J::Object(o)) => {
            if let Some(e) = o.get("e").or_else(|| o.get("code")).and_then(J::as_str) {
                e.to_string()
            } else {
                "[object Object]".into()
            }
        }
    }
}

/// `Number(v)` for an optional JSON value.
pub fn jnum(j: Option<&J>) -> f64 {
    match j {
        None | Some(J::Object(_)) => f64::NAN,
        Some(J::Null) => 0.0,
        Some(J::Bool(b)) => f64::from(u8::from(*b)),
        Some(J::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(J::String(s)) => str_to_number(s),
        Some(J::Array(_)) => str_to_number(&jstr(j)),
    }
}

/// `Number(s)` for a string (StringToNumber).
pub fn str_to_number(s: &str) -> f64 {
    let t = numfmt::input::js_trim(s);
    if t.is_empty() {
        return 0.0;
    }
    let radix = |p: &str, r: u32| -> f64 {
        if p.is_empty() || !p.chars().all(|c| c.is_digit(r)) {
            return f64::NAN;
        }
        p.chars().fold(0.0, |acc, c| acc * f64::from(r) + f64::from(c.to_digit(r).unwrap_or(0)))
    };
    let lower = t.get(..2).map(str::to_ascii_lowercase);
    match lower.as_deref() {
        Some("0x") => return radix(&t[2..], 16),
        Some("0o") => return radix(&t[2..], 8),
        Some("0b") => return radix(&t[2..], 2),
        _ => {}
    }
    let (sign, body) = match t.as_bytes()[0] {
        b'+' => (1.0, &t[1..]),
        b'-' => (-1.0, &t[1..]),
        _ => (1.0, t),
    };
    if body == "Infinity" {
        return sign * f64::INFINITY;
    }
    // StrUnsignedDecimalLiteral: digits [. digits] | . digits, then an optional exponent
    let b = body.as_bytes();
    let mut i = 0;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    let int_d = i;
    let mut frac_d = 0;
    if i < b.len() && b[i] == b'.' {
        i += 1;
        let f0 = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        frac_d = i - f0;
    }
    if int_d == 0 && frac_d == 0 {
        return f64::NAN;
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
            return f64::NAN;
        }
    }
    if i != b.len() {
        return f64::NAN;
    }
    sign * body.parse::<f64>().unwrap_or(f64::NAN)
}

/// An array index as JavaScript reads `arr[x]` (a whole number in range, or the canonical text of one).
pub fn js_index(j: &J, len: usize) -> Option<usize> {
    let x = match j {
        J::Number(n) => n.as_f64()?,
        J::String(s) => {
            let x = str_to_number(s);
            if js_num_string(x) != *s {
                return None;
            }
            x
        }
        _ => return None,
    };
    index_of_num(x, len)
}

/// `arr[x]` for a number `x`.
pub fn index_of_num(x: f64, len: usize) -> Option<usize> {
    if x.fract() != 0.0 || x < 0.0 || !x.is_finite() {
        return None;
    }
    // whole and non-negative: the conversion is exact below 2^53
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let i = x as usize;
    (i < len).then_some(i)
}

/// JavaScript `toLowerCase`.
pub fn lower(s: &str) -> String {
    s.to_lowercase()
}

/// `a.localeCompare(b)` with the default options (ICU root collation, tertiary strength).
pub fn locale_compare(a: &str, b: &str) -> Ordering {
    use icu_collator::options::CollatorOptions;
    use icu_collator::{Collator, CollatorBorrowed, CollatorPreferences};
    static C: std::sync::OnceLock<Option<CollatorBorrowed<'static>>> = std::sync::OnceLock::new();
    let c = C.get_or_init(|| Collator::try_new(CollatorPreferences::default(), CollatorOptions::default()).ok());
    match c {
        Some(c) => c.compare(a, b),
        None => a.encode_utf16().cmp(b.encode_utf16()),
    }
}

/// An ordering as the number a JavaScript comparator returns.
pub fn ord_num(o: Ordering) -> f64 {
    match o {
        Ordering::Less => -1.0,
        Ordering::Equal => 0.0,
        Ordering::Greater => 1.0,
    }
}

/// `Array.prototype.sort` with a comparator: a stable sort that puts `b` before `a` only when
/// `cmp(b, a) < 0`, as V8's TimSort decides (so comparators that are not quite antisymmetric, such as
/// "nulls last" returning 1 both ways, sort as they do there).
pub fn js_sort<T: Copy>(v: &mut [T], mut cmp: impl FnMut(&T, &T) -> f64) {
    let mut less = |a: &T, b: &T| cmp(a, b) < 0.0;
    let n = v.len();
    if n < 2 {
        return;
    }
    if n <= 16 {
        insertion(v, &mut less);
        return;
    }
    let mut buf: Vec<T> = v.to_vec();
    merge_sort(v, &mut buf, &mut less);
}

fn insertion<T: Copy>(v: &mut [T], less: &mut impl FnMut(&T, &T) -> bool) {
    for i in 1..v.len() {
        let x = v[i];
        let mut j = i;
        while j > 0 && less(&x, &v[j - 1]) {
            v[j] = v[j - 1];
            j -= 1;
        }
        v[j] = x;
    }
}

/// Sorts `v` (with `buf` as scratch of the same length).
fn merge_sort<T: Copy>(v: &mut [T], buf: &mut [T], less: &mut impl FnMut(&T, &T) -> bool) {
    let n = v.len();
    if n <= 16 {
        insertion(v, less);
        return;
    }
    let mid = n / 2;
    {
        let (a, b) = v.split_at_mut(mid);
        let (ba, bb) = buf.split_at_mut(mid);
        merge_sort(a, ba, less);
        merge_sort(b, bb, less);
    }
    buf[..n].copy_from_slice(v);
    let (mut i, mut j, mut k) = (0, mid, 0);
    while i < mid && j < n {
        if less(&buf[j], &buf[i]) {
            v[k] = buf[j];
            j += 1;
        } else {
            v[k] = buf[i];
            i += 1;
        }
        k += 1;
    }
    while i < mid {
        v[k] = buf[i];
        i += 1;
        k += 1;
    }
    while j < n {
        v[k] = buf[j];
        j += 1;
        k += 1;
    }
}

/// A loose JavaScript value, for comparisons that mix cell values and configuration values.
#[derive(Debug, Clone, PartialEq)]
pub enum Jv {
    /// `undefined`.
    Undef,
    /// `null`.
    Null,
    /// A number.
    Num(f64),
    /// A string.
    Str(String),
    /// A boolean.
    Bool(bool),
    /// An object whose `String()` is this (error values print their code).
    Obj(String),
}

impl Jv {
    /// From an optional JSON value.
    pub fn of(j: Option<&J>) -> Self {
        match j {
            None => Self::Undef,
            Some(J::Null) => Self::Null,
            Some(J::Bool(b)) => Self::Bool(*b),
            Some(J::Number(n)) => Self::Num(n.as_f64().unwrap_or(0.0)),
            Some(J::String(s)) => Self::Str(s.clone()),
            Some(x) => Self::Obj(jstr(Some(x))),
        }
    }
    /// From a cell value.
    pub fn of_value(v: &Value) -> Self {
        match v {
            Value::Num(x) => Self::Num(*x),
            Value::Text(s) => Self::Str(s.to_string()),
            Value::Bool(b) => Self::Bool(*b),
            Value::Err(e) => Self::Obj(e.text().into()),
            _ => Self::Null,
        }
    }
    /// `String(v)`.
    pub fn string(&self) -> String {
        match self {
            Self::Undef => "undefined".into(),
            Self::Null => "null".into(),
            Self::Num(x) => js_num_string(*x),
            Self::Str(s) | Self::Obj(s) => s.clone(),
            Self::Bool(b) => if *b { "true" } else { "false" }.into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_from_strings() {
        assert_eq!(str_to_number(" 12 "), 12.0);
        assert_eq!(str_to_number("0x1A"), 26.0);
        assert_eq!(str_to_number("-1e3"), -1000.0);
        assert_eq!(str_to_number(""), 0.0);
        assert!(str_to_number("1,2").is_nan());
        assert!(str_to_number("inf").is_nan());
        assert_eq!(str_to_number("-Infinity"), f64::NEG_INFINITY);
        assert_eq!(str_to_number(".5"), 0.5);
        assert!(str_to_number("-0x1").is_nan());
    }

    #[test]
    fn sorts_stably() {
        let mut v = [(3, 'a'), (1, 'b'), (3, 'c'), (2, 'd'), (1, 'e')];
        js_sort(&mut v, |a, b| f64::from(a.0 - b.0));
        assert_eq!(v, [(1, 'b'), (1, 'e'), (2, 'd'), (3, 'a'), (3, 'c')]);
        let mut big: Vec<(i32, usize)> = (0..200usize).map(|i| ((i32::try_from(i).unwrap() * 7919) % 13, i)).collect();
        let mut want = big.clone();
        want.sort_by_key(|x| x.0);
        js_sort(&mut big, |a, b| f64::from(a.0 - b.0));
        assert_eq!(big, want);
    }

    #[test]
    fn indexes() {
        assert_eq!(js_index(&json!(1), 3), Some(1));
        assert_eq!(js_index(&json!("2"), 3), Some(2));
        assert_eq!(js_index(&json!("02"), 3), None);
        assert_eq!(js_index(&json!(1.5), 3), None);
        assert_eq!(js_index(&json!(3), 3), None);
    }
}
