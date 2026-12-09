// SPDX-License-Identifier: MIT OR Apache-2.0
//! A JSON value that keeps object keys in the order they were written, read and written with the rules of
//! JavaScript's `JSON.parse` and `JSON.stringify` (numbers as `String(x)` writes them, the same escapes), so
//! a document written here is byte for byte what the page would write for the same value.

use std::fmt::Write as _;

/// A JSON value. Objects keep their keys in order (a repeated key keeps its first place, last value wins).
#[derive(Debug, Clone, PartialEq)]
pub enum J {
    /// `null`.
    Null,
    /// `true` / `false`.
    Bool(bool),
    /// A number.
    Num(f64),
    /// A string.
    Str(String),
    /// An array.
    Arr(Vec<J>),
    /// An object, keys in order.
    Obj(Vec<(String, J)>),
}

impl J {
    /// The value of `key` in an object.
    pub fn get(&self, key: &str) -> Option<&J> {
        match self {
            J::Obj(kv) => kv.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }
    /// The number, if this is one.
    pub fn num(&self) -> Option<f64> {
        if let J::Num(n) = self {
            Some(*n)
        } else {
            None
        }
    }
    /// The string, if this is one.
    pub fn str(&self) -> Option<&str> {
        if let J::Str(s) = self {
            Some(s)
        } else {
            None
        }
    }
    /// The array items, if this is an array.
    pub fn arr(&self) -> Option<&[J]> {
        if let J::Arr(a) = self {
            Some(a)
        } else {
            None
        }
    }
    /// JavaScript truthiness.
    pub fn truthy(&self) -> bool {
        match self {
            J::Null => false,
            J::Bool(b) => *b,
            J::Num(n) => *n != 0.0 && !n.is_nan(),
            J::Str(s) => !s.is_empty(),
            J::Arr(_) | J::Obj(_) => true,
        }
    }
    /// Sets `key` (in place when present, else appended).
    pub fn set(&mut self, key: &str, v: J) {
        if let J::Obj(kv) = self {
            if let Some(e) = kv.iter_mut().find(|(k, _)| k == key) {
                e.1 = v;
            } else {
                kv.push((key.to_string(), v));
            }
        }
    }
    /// `JSON.stringify(value)`.
    pub fn to_json(&self) -> String {
        let mut s = String::new();
        write_json(&mut s, self);
        s
    }
}

/// Appends `JSON.stringify(s)` for a string.
pub fn write_str(out: &mut String, s: &str) {
    out.push('"');
    let mut start = 0;
    for (i, b) in s.bytes().enumerate() {
        let esc: Option<&str> = match b {
            b'"' => Some("\\\""),
            b'\\' => Some("\\\\"),
            b'\n' => Some("\\n"),
            b'\r' => Some("\\r"),
            b'\t' => Some("\\t"),
            0x08 => Some("\\b"),
            0x0C => Some("\\f"),
            0..=0x1F => None,
            _ => continue,
        };
        out.push_str(&s[start..i]);
        match esc {
            Some(e) => out.push_str(e),
            None => {
                let _ = write!(out, "\\u{b:04x}");
            }
        }
        start = i + 1;
    }
    out.push_str(&s[start..]);
    out.push('"');
}

/// Appends a number as `JSON.stringify` writes it (`null` when not finite).
pub fn write_num(out: &mut String, n: f64) {
    // whole numbers below 2^53 print as integers (`String(n)`), without the general algorithm
    if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
        if n < 0.0 {
            out.push('-');
        }
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        push_uint(out, n.abs() as u64);
    } else if n.is_finite() {
        out.push_str(&numfmt::jsnum::js_string(n));
    } else {
        out.push_str("null");
    }
}

/// Appends the decimal form of `n`.
pub fn push_uint(out: &mut String, mut n: u64) {
    let mut buf = [0u8; 20];
    let mut i = buf.len();
    loop {
        i -= 1;
        #[allow(clippy::cast_possible_truncation)]
        let d = (n % 10) as u8;
        buf[i] = b'0' + d;
        n /= 10;
        if n == 0 {
            break;
        }
    }
    for &b in &buf[i..] {
        out.push(char::from(b));
    }
}

/// Appends `JSON.stringify(v)`.
pub fn write_json(out: &mut String, v: &J) {
    match v {
        J::Null => out.push_str("null"),
        J::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        J::Num(n) => write_num(out, *n),
        J::Str(s) => write_str(out, s),
        J::Arr(a) => {
            out.push('[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_json(out, x);
            }
            out.push(']');
        }
        J::Obj(kv) => {
            out.push('{');
            for (i, (k, x)) in kv.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_str(out, k);
                out.push(':');
                write_json(out, x);
            }
            out.push('}');
        }
    }
}

/// `JSON.stringify` of the page's tagged encoding (`OX.Native` `enc`): as [`write_json`], with `Infinity`,
/// `-Infinity` and `NaN` written as `{"$num":"NaN"}` (style, page setup and property values).
pub fn write_enc(out: &mut String, v: &J) {
    match v {
        J::Num(n) if !n.is_finite() => {
            out.push_str("{\"$num\":");
            write_str(out, &numfmt::jsnum::js_string(*n));
            out.push('}');
        }
        J::Arr(a) => {
            out.push('[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_enc(out, x);
            }
            out.push(']');
        }
        J::Obj(kv) => {
            out.push('{');
            for (i, (k, x)) in kv.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_str(out, k);
                out.push(':');
                write_enc(out, x);
            }
            out.push('}');
        }
        _ => write_json(out, v),
    }
}

/// A JSON syntax error (where, in bytes).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsonError {
    /// What is wrong.
    pub msg: String,
    /// Byte offset.
    pub at: usize,
}

impl std::fmt::Display for JsonError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} at byte {}", self.msg, self.at)
    }
}

impl std::error::Error for JsonError {}

/// Parses JSON text (as `JSON.parse`, keys in written order).
///
/// # Errors
/// The first syntax error.
pub fn parse(src: &str) -> Result<J, JsonError> {
    let mut p = Parser { b: src.as_bytes(), s: src, i: 0 };
    p.ws();
    let v = p.value(0)?;
    p.ws();
    if p.i < p.b.len() {
        return Err(p.err("unexpected text after the JSON value"));
    }
    Ok(v)
}

/// One JSON value starting at byte `i` of `src` (after optional whitespace) -> (value, end).
///
/// # Errors
/// The first syntax error.
pub fn parse_at(src: &str, i: usize) -> Result<(J, usize), JsonError> {
    let mut p = Parser { b: src.as_bytes(), s: src, i };
    let v = p.value(0)?;
    Ok((v, p.i))
}

struct Parser<'a> {
    b: &'a [u8],
    s: &'a str,
    i: usize,
}

impl Parser<'_> {
    fn err(&self, m: &str) -> JsonError {
        JsonError { msg: m.to_string(), at: self.i }
    }
    fn ws(&mut self) {
        while self.i < self.b.len() && matches!(self.b[self.i], b' ' | b'\t' | b'\n' | b'\r') {
            self.i += 1;
        }
    }
    fn value(&mut self, depth: usize) -> Result<J, JsonError> {
        if depth > 100_000 {
            return Err(self.err("nesting too deep"));
        }
        self.ws();
        let Some(&c) = self.b.get(self.i) else { return Err(self.err("unexpected end of input")) };
        match c {
            b'{' => {
                self.i += 1;
                let mut kv: Vec<(String, J)> = Vec::new();
                self.ws();
                if self.b.get(self.i) == Some(&b'}') {
                    self.i += 1;
                    return Ok(J::Obj(kv));
                }
                loop {
                    self.ws();
                    if self.b.get(self.i) != Some(&b'"') {
                        return Err(self.err("expected a property name"));
                    }
                    let k = self.string()?;
                    self.ws();
                    if self.b.get(self.i) != Some(&b':') {
                        return Err(self.err("expected \":\""));
                    }
                    self.i += 1;
                    let v = self.value(depth + 1)?;
                    if let Some(e) = kv.iter_mut().find(|(x, _)| *x == k) {
                        e.1 = v;
                    } else {
                        kv.push((k, v));
                    }
                    self.ws();
                    match self.b.get(self.i) {
                        Some(b',') => self.i += 1,
                        Some(b'}') => {
                            self.i += 1;
                            return Ok(J::Obj(kv));
                        }
                        _ => return Err(self.err("expected \",\" or \"}\"")),
                    }
                }
            }
            b'[' => {
                self.i += 1;
                let mut a = Vec::new();
                self.ws();
                if self.b.get(self.i) == Some(&b']') {
                    self.i += 1;
                    return Ok(J::Arr(a));
                }
                loop {
                    a.push(self.value(depth + 1)?);
                    self.ws();
                    match self.b.get(self.i) {
                        Some(b',') => self.i += 1,
                        Some(b']') => {
                            self.i += 1;
                            return Ok(J::Arr(a));
                        }
                        _ => return Err(self.err("expected \",\" or \"]\"")),
                    }
                }
            }
            b'"' => Ok(J::Str(self.string()?)),
            b't' if self.b[self.i..].starts_with(b"true") => {
                self.i += 4;
                Ok(J::Bool(true))
            }
            b'f' if self.b[self.i..].starts_with(b"false") => {
                self.i += 5;
                Ok(J::Bool(false))
            }
            b'n' if self.b[self.i..].starts_with(b"null") => {
                self.i += 4;
                Ok(J::Null)
            }
            _ => {
                let n = number_len(&self.b[self.i..]);
                if n == 0 {
                    return Err(self.err("unexpected character"));
                }
                let t = &self.s[self.i..self.i + n];
                self.i += n;
                Ok(J::Num(t.parse().unwrap_or(f64::NAN)))
            }
        }
    }
    fn string(&mut self) -> Result<String, JsonError> {
        self.i += 1;
        let mut out = String::new();
        let mut s = self.i;
        loop {
            let Some(&c) = self.b.get(self.i) else { return Err(self.err("unterminated string")) };
            match c {
                b'"' => {
                    out.push_str(&self.s[s..self.i]);
                    self.i += 1;
                    return Ok(out);
                }
                0..=0x1F => return Err(self.err("control character in string")),
                b'\\' => {
                    out.push_str(&self.s[s..self.i]);
                    let e = self.b.get(self.i + 1).copied().unwrap_or(0);
                    if e == b'u' {
                        let (cp, used) = unicode_escape(self.b, self.i).ok_or_else(|| self.err("bad \\u escape"))?;
                        out.push(cp);
                        self.i += used;
                    } else {
                        out.push(match e {
                            b'"' => '"',
                            b'\\' => '\\',
                            b'/' => '/',
                            b'b' => '\u{8}',
                            b'f' => '\u{c}',
                            b'n' => '\n',
                            b'r' => '\r',
                            b't' => '\t',
                            _ => return Err(self.err("bad escape")),
                        });
                        self.i += 2;
                    }
                    s = self.i;
                }
                _ => self.i += 1,
            }
        }
    }
}

fn hex4(b: &[u8], at: usize) -> Option<u32> {
    let h = b.get(at..at + 4)?;
    let s = std::str::from_utf8(h).ok()?;
    if !s.bytes().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    u32::from_str_radix(s, 16).ok()
}

/// A `\uXXXX` escape at `i` (the backslash), joining a surrogate pair. A lone surrogate becomes U+FFFD
/// (JavaScript keeps it as an unpaired code unit, which a Rust string can't hold). -> (char, bytes used)
pub fn unicode_escape(b: &[u8], i: usize) -> Option<(char, usize)> {
    let u = hex4(b, i + 2)?;
    if (0xD800..0xDC00).contains(&u) && b.get(i + 6) == Some(&b'\\') && b.get(i + 7) == Some(&b'u') {
        if let Some(lo) = hex4(b, i + 8) {
            if (0xDC00..0xE000).contains(&lo) {
                let cp = 0x10000 + ((u - 0xD800) << 10) + (lo - 0xDC00);
                return Some((char::from_u32(cp).unwrap_or('\u{FFFD}'), 12));
            }
        }
    }
    Some((char::from_u32(u).unwrap_or('\u{FFFD}'), 6))
}

/// Length of a JSON number at the start of `b` (`-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?`), 0 when none.
pub fn number_len(b: &[u8]) -> usize {
    let mut i = 0;
    if b.first() == Some(&b'-') {
        i += 1;
    }
    match b.get(i) {
        Some(b'0') => i += 1,
        Some(b'1'..=b'9') => {
            while b.get(i).is_some_and(u8::is_ascii_digit) {
                i += 1;
            }
        }
        _ => return 0,
    }
    if b.get(i) == Some(&b'.') && b.get(i + 1).is_some_and(u8::is_ascii_digit) {
        i += 1;
        while b.get(i).is_some_and(u8::is_ascii_digit) {
            i += 1;
        }
    }
    if matches!(b.get(i), Some(b'e' | b'E')) {
        let mut j = i + 1;
        if matches!(b.get(j), Some(b'+' | b'-')) {
            j += 1;
        }
        if b.get(j).is_some_and(u8::is_ascii_digit) {
            while b.get(j).is_some_and(u8::is_ascii_digit) {
                j += 1;
            }
            i = j;
        }
    }
    i
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_like_json_stringify() {
        let v = J::Obj(vec![
            ("a".into(), J::Num(1.0)),
            ("b".into(), J::Str("x\"y\\\n\u{1}é".into())),
            ("c".into(), J::Arr(vec![J::Null, J::Bool(true), J::Num(1e21), J::Num(-0.0), J::Num(f64::NAN)])),
        ]);
        assert_eq!(v.to_json(), r#"{"a":1,"b":"x\"y\\\n\u0001é","c":[null,true,1e+21,0,null]}"#);
    }

    #[test]
    fn reads_keys_in_order() {
        let v = parse(r#" {"b":1,"a":[1,2.5e3,"é😀"],"b":2} "#).unwrap_or(J::Null);
        assert_eq!(v.to_json(), r#"{"b":2,"a":[1,2500,"é😀"]}"#);
        assert!(parse("[1,]").is_err());
        assert!(parse("01").is_err());
    }
}
