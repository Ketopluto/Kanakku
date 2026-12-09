// SPDX-License-Identifier: MIT OR Apache-2.0
//! JSON import and export for normal sheets: a port of the page's `OX.JSONIO` (legacy/js/io/json.js) that
//! gives exactly its results.
//!
//! - [`parse`]: JSON text to header and rows (`OX.JSONIO.parse`): the strict parser with line/column errors,
//!   numbers with more than 15 significant digits kept as their exact text, records flattened to `a.b.c`
//!   columns, and the notes the page shows.
//! - [`to_book`] / [`to_sheet`]: the rows as cells (`OX.JSONIO.toSheet`), as an .osheet workbook.
//! - [`from_sheet`]: a sheet as JSON text (`OX.JSONIO.fromSheet`), from a document and the values the page
//!   calculated.
//!
//! JavaScript object semantics are kept where they show: keys that are array indices (`"2024"`) come first
//! in ascending order, a repeated key keeps its first place, `__proto__` is not a key when the strict parser
//! reads it, and header names that `Object.prototype` already has (`toString`, `constructor`...) count as
//! taken when exported.

#![allow(
    clippy::many_single_char_names,
    clippy::too_many_lines,
    clippy::float_cmp,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_precision_loss,
    clippy::similar_names
)]

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;

use rustc_hash::FxHashMap;

use io_native::json::{number_len, unicode_escape, write_str};
use io_native::text::{decode_utf8, sheet_name_from, utf16_len};
use io_native::{Book, Cell, CellStyle, Sheet, Value, View, J};

/// A value read from JSON, with the page's distinctions (a number too long for a double stays text).
#[derive(Debug, Clone, PartialEq)]
pub enum Jv {
    /// `null`.
    Null,
    /// `true` / `false`.
    Bool(bool),
    /// A number.
    Num(f64),
    /// A number with more than 15 significant digits, as written.
    Big(String),
    /// A string.
    Str(String),
    /// An array.
    Arr(Vec<Jv>),
    /// An object: properties in the order they were added (see [`keys`]).
    Obj(Vec<(String, Jv)>, bool),
}

/// Whether a key is an array index (`"0"`..`"4294967294"`, no leading zeros): JavaScript lists those first.
fn is_index(k: &str) -> bool {
    let b = k.as_bytes();
    if b.is_empty() || b.len() > 10 || !b.iter().all(u8::is_ascii_digit) || (b.len() > 1 && b[0] == b'0') {
        return false;
    }
    k.parse::<u64>().is_ok_and(|n| n < 4_294_967_295)
}

/// `Object.keys(o)`: array indices in ascending order, then the other keys in the order they were added.
pub fn keys(kv: &[(String, Jv)]) -> Vec<usize> {
    let mut idx: Vec<(u64, usize)> = Vec::new();
    let mut rest: Vec<usize> = Vec::new();
    for (i, (k, _)) in kv.iter().enumerate() {
        if is_index(k) {
            idx.push((k.parse().unwrap_or(0), i));
        } else {
            rest.push(i);
        }
    }
    idx.sort_unstable();
    idx.into_iter().map(|(_, i)| i).chain(rest).collect()
}

fn obj_set(kv: &mut Vec<(String, Jv)>, k: String, v: Jv) {
    if let Some(e) = kv.iter_mut().find(|(x, _)| *x == k) {
        e.1 = v;
    } else {
        kv.push((k, v));
    }
}

// ---------------------------------------------------------------------------------------------------- parse

/// `parseJSON`'s errors: the message the page shows, with the line and column in UTF-16 units.
fn fail<T>(src: &str, at: usize, msg: &str) -> Result<T, String> {
    let (mut line, mut col) = (1usize, 1usize);
    for c in src[..at.min(src.len())].chars() {
        if c == '\n' {
            line += 1;
            col = 1;
        } else {
            col += c.len_utf16();
        }
    }
    Err(format!("Invalid JSON: {msg} at line {line}, column {col}"))
}

/// Significant digits of a number token (`sigDigits`).
fn sig_digits(t: &str) -> usize {
    let t = t.strip_prefix('-').unwrap_or(t);
    let t = t.split(['e', 'E']).next().unwrap_or("");
    let dot = t.contains('.');
    let m = t.replacen('.', "", 1);
    let m = m.trim_start_matches('0');
    if dot {
        m.trim_end_matches('0').len()
    } else {
        m.len()
    }
}

struct P<'a> {
    s: &'a str,
    b: &'a [u8],
    i: usize,
    /// The page's fast path (`JSON.parse`): no big-number markers, `__proto__` is an ordinary key.
    fast: bool,
}

impl P<'_> {
    fn ws(&mut self) {
        while self.i < self.b.len() && matches!(self.b[self.i], b' ' | b'\t' | b'\n' | b'\r') {
            self.i += 1;
        }
    }
    fn err<T>(&self, msg: &str) -> Result<T, String> {
        fail(self.s, self.i, msg)
    }
    /// `JSON.stringify(src[i])` (a lone surrogate half of a pair as an escape).
    fn char_json(&self) -> String {
        let c = self.s[self.i..].chars().next().unwrap_or('\u{FFFD}');
        if c.len_utf16() == 2 {
            let mut u = [0u16; 2];
            c.encode_utf16(&mut u);
            return format!("\"\\u{:04x}\"", u[0]);
        }
        let mut o = String::new();
        write_str(&mut o, c.encode_utf8(&mut [0; 4]));
        o
    }
    fn string(&mut self) -> Result<String, String> {
        self.i += 1;
        let mut out = String::new();
        let mut s = self.i;
        loop {
            let Some(&c) = self.b.get(self.i) else { return self.err("unterminated string") };
            match c {
                b'"' => {
                    out.push_str(&self.s[s..self.i]);
                    self.i += 1;
                    return Ok(out);
                }
                0..=0x1F => return self.err("control character in string"),
                b'\\' => {
                    out.push_str(&self.s[s..self.i]);
                    let e = self.b.get(self.i + 1).copied();
                    if e == Some(b'u') {
                        let Some((ch, used)) = unicode_escape(self.b, self.i) else {
                            self.i += 1;
                            return self.err("bad \\u escape");
                        };
                        out.push(ch);
                        self.i += used;
                    } else {
                        let m = match e {
                            Some(b'"') => '"',
                            Some(b'\\') => '\\',
                            Some(b'/') => '/',
                            Some(b'b') => '\u{8}',
                            Some(b'f') => '\u{c}',
                            Some(b'n') => '\n',
                            Some(b'r') => '\r',
                            Some(b't') => '\t',
                            _ => {
                                self.i += 1;
                                let what = self.s[self.i..].chars().next().map(|c| {
                                    if c.len_utf16() == 2 {
                                        '\u{FFFD}'.to_string()
                                    } else {
                                        c.to_string()
                                    }
                                });
                                return self.err(&format!("bad escape \\{}", what.unwrap_or_default()));
                            }
                        };
                        out.push(m);
                        self.i += 2;
                    }
                    s = self.i;
                }
                _ => self.i += 1,
            }
        }
    }
    fn value(&mut self, depth: usize) -> Result<Jv, String> {
        if depth > 5000 {
            return self.err("nesting too deep");
        }
        self.ws();
        let Some(&ch) = self.b.get(self.i) else { return self.err("unexpected end of input") };
        match ch {
            b'{' => {
                self.i += 1;
                let mut o: Vec<(String, Jv)> = Vec::new();
                let mut proto: Option<String> = None;
                // the `__proto__` setter is inherited from Object.prototype until the prototype chain loses it
                let mut setter = true;
                self.ws();
                if self.b.get(self.i) == Some(&b'}') {
                    self.i += 1;
                    return Ok(Jv::Obj(o, false));
                }
                loop {
                    self.ws();
                    if self.b.get(self.i) != Some(&b'"') {
                        return self.err("expected a property name");
                    }
                    let k = self.string()?;
                    self.ws();
                    if self.b.get(self.i) != Some(&b':') {
                        return self.err("expected \":\"");
                    }
                    self.i += 1;
                    let v = self.value(depth + 1)?;
                    if self.fast || k != "__proto__" || !setter {
                        obj_set(&mut o, k, v);
                    } else {
                        // the strict parser's `o.__proto__ = v` sets the prototype (objects and null) or does
                        // nothing (other values): not an own key. With a big number (or an object inheriting
                        // from one) as prototype, the object *is* a big number to the page (`instanceof`, `.text`);
                        // with null (or an object without Object.prototype), a later `__proto__` is an own key
                        match v {
                            Jv::Big(t) => {
                                proto = Some(t);
                                setter = true;
                            }
                            Jv::Obj(_, nullp) => {
                                proto = None;
                                setter = !nullp;
                            }
                            Jv::Arr(_) => {
                                proto = None;
                                setter = true;
                            }
                            Jv::Null => {
                                proto = None;
                                setter = false;
                            }
                            _ => {}
                        }
                    }
                    self.ws();
                    match self.b.get(self.i) {
                        Some(b',') => self.i += 1,
                        Some(b'}') => {
                            self.i += 1;
                            return Ok(match proto {
                                Some(t) => Jv::Big(t),
                                None => Jv::Obj(o, !setter),
                            });
                        }
                        _ => return self.err("expected \",\" or \"}\""),
                    }
                }
            }
            b'[' => {
                self.i += 1;
                let mut a = Vec::new();
                self.ws();
                if self.b.get(self.i) == Some(&b']') {
                    self.i += 1;
                    return Ok(Jv::Arr(a));
                }
                loop {
                    a.push(self.value(depth + 1)?);
                    self.ws();
                    match self.b.get(self.i) {
                        Some(b',') => self.i += 1,
                        Some(b']') => {
                            self.i += 1;
                            return Ok(Jv::Arr(a));
                        }
                        _ => return self.err("expected \",\" or \"]\""),
                    }
                }
            }
            b'"' => Ok(Jv::Str(self.string()?)),
            _ if self.b[self.i..].starts_with(b"true") => {
                self.i += 4;
                Ok(Jv::Bool(true))
            }
            _ if self.b[self.i..].starts_with(b"false") => {
                self.i += 5;
                Ok(Jv::Bool(false))
            }
            _ if self.b[self.i..].starts_with(b"null") => {
                self.i += 4;
                Ok(Jv::Null)
            }
            _ => {
                // the page matches the number in the next 400 characters
                let lim = (self.i + 400).min(self.b.len());
                let n = number_len(&self.b[self.i..lim]);
                if n == 0 {
                    return self.err(&format!("unexpected character {}", self.char_json()));
                }
                let t = &self.s[self.i..self.i + n];
                self.i += n;
                if !self.fast && sig_digits(t) > 15 {
                    return Ok(Jv::Big(t.to_string()));
                }
                Ok(Jv::Num(t.parse().unwrap_or(f64::NAN)))
            }
        }
    }
}

/// Parses JSON text as the page does (`JSON.parse` when no number in the text can lose digits, the strict
/// parser otherwise and for its error messages).
///
/// # Errors
/// `Invalid JSON: ... at line L, column C`.
pub fn parse_json(text: &str) -> Result<Jv, String> {
    let fast = !has_long_number(text);
    let mut p = P { s: text, b: text.as_bytes(), i: 0, fast };
    let v = p.value(0)?;
    p.ws();
    if p.i < p.b.len() {
        return p.err("unexpected text after the JSON value");
    }
    Ok(v)
}

/// `/\d[\d.]{15,}/.test(text)`.
fn has_long_number(text: &str) -> bool {
    let b = text.as_bytes();
    let mut run = 0usize; // length of the current [\d.] run that started with a digit
    let mut started = false;
    for &c in b {
        if started && (c.is_ascii_digit() || c == b'.') {
            run += 1;
            if run >= 16 {
                return true;
            }
        } else if c.is_ascii_digit() {
            started = true;
            run = 1;
        } else {
            started = false;
            run = 0;
        }
    }
    false
}

// ------------------------------------------------------------------------------------------------ to rows

/// A cell value from JSON (`conv`).
#[derive(Debug, Clone, PartialEq)]
pub enum Leaf {
    /// Nothing.
    Null,
    /// A number.
    Num(f64),
    /// Text.
    Str(String),
    /// TRUE / FALSE.
    Bool(bool),
}

/// What JSON text becomes: column names (none for an array of arrays), rows, and notes for the user.
#[derive(Debug, Clone, PartialEq)]
pub struct Parsed {
    /// Column names.
    pub headers: Option<Vec<String>>,
    /// Rows.
    pub rows: Vec<Vec<Leaf>>,
    /// Notes.
    pub notes: Vec<String>,
}

fn is_plain(v: &Jv) -> bool {
    matches!(v, Jv::Obj(..))
}

/// `stringifyExact`.
fn stringify_exact(v: &Jv, out: &mut String) {
    match v {
        Jv::Big(t) => out.push_str(t),
        Jv::Arr(a) => {
            out.push('[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                stringify_exact(x, out);
            }
            out.push(']');
        }
        Jv::Obj(kv, _) => {
            out.push('{');
            for (n, i) in keys(kv).into_iter().enumerate() {
                if n > 0 {
                    out.push(',');
                }
                write_str(out, &kv[i].0);
                out.push(':');
                stringify_exact(&kv[i].1, out);
            }
            out.push('}');
        }
        Jv::Null => out.push_str("null"),
        Jv::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Jv::Num(n) => io_native::json::write_num(out, *n),
        Jv::Str(s) => write_str(out, s),
    }
}

#[derive(Default)]
struct Counts {
    big: usize,
    arr: usize,
    obj_arr: usize,
}

fn conv(v: &Jv, n: &mut Counts) -> Leaf {
    match v {
        Jv::Null => Leaf::Null,
        Jv::Big(t) => {
            n.big += 1;
            Leaf::Str(t.clone())
        }
        Jv::Arr(a) => {
            if a.iter().any(is_plain) {
                n.obj_arr += 1;
            } else {
                n.arr += 1;
            }
            let mut s = String::new();
            stringify_exact(v, &mut s);
            Leaf::Str(s)
        }
        Jv::Obj(kv, _) => {
            if kv.is_empty() {
                Leaf::Str("{}".into())
            } else {
                let mut s = String::new();
                stringify_exact(v, &mut s);
                Leaf::Str(s)
            }
        }
        Jv::Num(x) => Leaf::Num(*x),
        Jv::Str(s) => Leaf::Str(s.clone()),
        Jv::Bool(b) => Leaf::Bool(*b),
    }
}

fn map_set<'v>(o: &mut Vec<(String, &'v Jv)>, pos: &mut FxHashMap<String, usize>, k: String, v: &'v Jv) {
    if let Some(&p) = pos.get(&k) {
        o[p].1 = v;
    } else {
        pos.insert(k.clone(), o.len());
        o.push((k, v));
    }
}

/// `walk` in `parse`: nested non-empty objects become `a.b` paths.
fn flatten<'v>(kv: &'v [(String, Jv)], prefix: &str, o: &mut Vec<(String, &'v Jv)>, pos: &mut FxHashMap<String, usize>) {
    for i in keys(kv) {
        let (k, v) = (&kv[i].0, &kv[i].1);
        let key = if prefix.is_empty() { k.clone() } else { format!("{prefix}{k}") };
        match v {
            Jv::Obj(inner, _) if !inner.is_empty() => flatten(inner, &format!("{key}."), o, pos),
            _ => map_set(o, pos, key, v),
        }
    }
}

/// The text of JSON bytes (`toText`: a UTF-8 byte-order mark is skipped).
pub fn text_of(bytes: &[u8]) -> String {
    let start = if bytes.starts_with(b"\xEF\xBB\xBF") { 3 } else { 0 };
    decode_utf8(bytes, start, bytes.len())
}

/// `OX.JSONIO.parse`.
///
/// # Errors
/// The parser's message.
pub fn parse(bytes: &[u8]) -> Result<Parsed, String> {
    let text = text_of(bytes);
    let doc = parse_json(&text)?;
    let mut notes = Vec::new();
    let mut n = Counts::default();
    let doc: Vec<Jv> = match doc {
        Jv::Obj(kv, nullp) => {
            let order = keys(&kv);
            let arr_keys: Vec<usize> = order
                .iter()
                .copied()
                .filter(|&i| matches!(&kv[i].1, Jv::Arr(a) if !a.is_empty() && a.iter().all(is_plain)))
                .collect();
            if arr_keys.len() == 1 {
                let k = arr_keys[0];
                let mut note = format!("Imported the records in \"{}\"", kv[k].0);
                if order.len() > 1 {
                    let others: Vec<&str> = order.iter().filter(|&&i| i != k).take(5).map(|&i| kv[i].0.as_str()).collect();
                    let _ = write!(note, "; the other top-level properties ({}) were not imported", others.join(", "));
                }
                note.push('.');
                notes.push(note);
                let mut kv = kv;
                match kv.swap_remove(k).1 {
                    Jv::Arr(a) => a,
                    _ => Vec::new(),
                }
            } else {
                vec![Jv::Obj(kv, nullp)]
            }
        }
        Jv::Arr(a) => a,
        other => vec![other],
    };
    let all_arrays = !doc.is_empty() && doc.iter().all(|r| matches!(r, Jv::Arr(_)));
    let mut headers = None;
    let rows: Vec<Vec<Leaf>>;
    if all_arrays {
        rows = doc.iter().map(|r| if let Jv::Arr(a) = r { a.iter().map(|v| conv(v, &mut n)).collect() } else { Vec::new() }).collect();
    } else if doc.iter().any(is_plain) {
        let mut keys_seen: Vec<String> = Vec::new();
        let mut index: FxHashMap<String, usize> = FxHashMap::default();
        let mut flat: Vec<Vec<(String, &Jv)>> = Vec::with_capacity(doc.len());
        for rec in &doc {
            // a Map in insertion order; a repeated path keeps its first place
            let mut o: Vec<(String, &Jv)> = Vec::new();
            let mut pos: FxHashMap<String, usize> = FxHashMap::default();
            if let Jv::Obj(kv, _) = rec {
                flatten(kv, "", &mut o, &mut pos);
            } else {
                map_set(&mut o, &mut pos, "value".into(), rec);
            }
            for (k, _) in &o {
                if !index.contains_key(k) {
                    index.insert(k.clone(), keys_seen.len());
                    keys_seen.push(k.clone());
                }
            }
            flat.push(o);
        }
        rows = flat
            .iter()
            .map(|o| {
                let mut row = vec![Leaf::Null; keys_seen.len()];
                for (k, v) in o {
                    row[index[k]] = conv(v, &mut n);
                }
                row
            })
            .collect();
        headers = Some(keys_seen);
    } else {
        headers = Some(vec!["value".to_string()]);
        rows = doc.iter().map(|v| vec![conv(v, &mut n)]).collect();
    }
    if n.big > 0 {
        notes.push(format!("{} number(s) with more than 15 significant digits were kept as text so no digits are lost.", n.big));
    }
    if n.arr > 0 {
        notes.push(format!("{} list value(s) were imported as JSON text.", n.arr));
    }
    if n.obj_arr > 0 {
        notes.push(format!("{} nested list(s) of objects were imported as JSON text.", n.obj_arr));
    }
    Ok(Parsed { headers, rows, notes })
}

// ------------------------------------------------------------------------------------------------ to cells

fn two(b: &[u8]) -> Option<u32> {
    (b.len() == 2 && b.iter().all(u8::is_ascii_digit)).then(|| u32::from(b[0] - b'0') * 10 + u32::from(b[1] - b'0'))
}

/// `isoDate`: a strict ISO date or date-time without a zone -> (serial, number format).
pub fn iso_date(s: &str) -> Option<(f64, &'static str)> {
    let b = s.as_bytes();
    if b.len() < 10 || !b[..4].iter().all(u8::is_ascii_digit) || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let y: i32 = s[..4].parse().ok()?;
    let mo = two(&b[5..7])?;
    let d = two(&b[8..10])?;
    let (mut h, mut mi, mut sec, mut time) = (0.0, 0.0, 0.0, false);
    if b.len() > 10 {
        // [T ]HH:MM(:SS(.fff)?)?
        if !matches!(b[10], b'T' | b' ') || b.len() < 16 || b[13] != b':' {
            return None;
        }
        h = f64::from(two(&b[11..13])?);
        mi = f64::from(two(&b[14..16])?);
        let mut i = 16;
        if b.len() > 16 {
            if b[16] != b':' || b.len() < 19 {
                return None;
            }
            sec = f64::from(two(&b[17..19])?);
            i = 19;
            if b.len() > 19 {
                if b[19] != b'.' || b.len() == 20 || !b[20..].iter().all(u8::is_ascii_digit) {
                    return None;
                }
                sec += s[19..].parse::<f64>().ok()?;
                i = b.len();
            }
        }
        if i != b.len() {
            return None;
        }
        time = true;
    }
    if y < 1900 || !(1..=12).contains(&mo) || d < 1 || d > numfmt::dates::days_in_month(y, mo) || h > 23.0 || mi > 59.0 || sec >= 60.0 {
        return None;
    }
    let mut v = numfmt::dates::date_to_serial(y, mo, d);
    if time {
        v += numfmt::dates::time_to_serial(h, mi, sec);
    }
    Some((v, if time { "yyyy-mm-dd hh:mm:ss" } else { "yyyy-mm-dd" }))
}

/// `OX.JSONIO.toSheet` on a new, empty sheet: headers in bold, ISO dates as dates. -> (rows, cols)
pub fn to_sheet(book: &mut Book, si: usize, parsed: &Parsed) -> (usize, usize) {
    const MAX_ROWS: usize = io_native::book::MAX_ROWS as usize;
    const MAX_COLS: usize = io_native::book::MAX_COLS as usize;
    let bold = book.intern(vec![("b".into(), J::Bool(true))]);
    let mut styles: HashMap<&'static str, Option<usize>> = HashMap::new();
    let mut max_c = parsed.headers.as_ref().map_or(0, Vec::len);
    let mut r = 0usize;
    let n: usize = parsed.rows.iter().map(Vec::len).sum::<usize>() + max_c;
    book.sheets[si].cells.reserve(n);
    let put = |book: &mut Book, r: usize, c: usize, cell: Cell| {
        book.sheets[si].cells.insert(io_native::book::key(r as u32, c as u32), cell);
    };
    if let Some(h) = &parsed.headers {
        for (j, name) in h.iter().enumerate() {
            if j < MAX_COLS {
                let s = bold.map_or(CellStyle::Absent, CellStyle::Id);
                put(book, r, j, Cell { v: Some(Value::Str(name.clone())), s, ..Cell::default() });
            }
        }
        r += 1;
    }
    for row in &parsed.rows {
        if r >= MAX_ROWS {
            break;
        }
        max_c = max_c.max(row.len());
        for (c, v) in row.iter().enumerate() {
            if c >= MAX_COLS {
                continue;
            }
            let cell = match v {
                Leaf::Null => continue,
                Leaf::Str(s) => {
                    if let Some((d, nf)) = iso_date(s) {
                        let s = *styles.entry(nf).or_insert_with(|| book.intern(vec![("nf".into(), J::Str(nf.into()))]));
                        Cell { v: Some(Value::Num(d)), s: s.map_or(CellStyle::Absent, CellStyle::Id), ..Cell::default() }
                    } else {
                        Cell { v: Some(Value::Str(s.clone())), ..Cell::default() }
                    }
                }
                Leaf::Num(x) => Cell { v: Some(Value::Num(*x)), ..Cell::default() },
                Leaf::Bool(b) => Cell { v: Some(Value::Bool(*b)), ..Cell::default() },
            };
            put(book, r, c, cell);
        }
        r += 1;
    }
    (parsed.rows.len() + usize::from(parsed.headers.is_some()), max_c)
}

/// What opening a .json file gives: a workbook with one sheet named after the file, and the notes.
pub struct Opened {
    /// The workbook document (.osheet bytes).
    pub osheet: Vec<u8>,
    /// Notes for the user.
    pub notes: Vec<String>,
    /// Rows written (headers included).
    pub rows: usize,
    /// The file was already an .osheet document (saved with a .json name): `osheet` is the file itself.
    pub native: bool,
}

/// `isNativeJSON`: the file is the app's own document.
pub fn is_native(bytes: &[u8]) -> bool {
    let head = decode_utf8(bytes, 0, bytes.len().min(400));
    let h = head.strip_prefix('\u{FEFF}').unwrap_or(&head);
    let h = h.trim_start_matches(io_native::text::is_js_space);
    let Some(h) = h.strip_prefix('{') else { return false };
    let h = h.trim_start_matches(io_native::text::is_js_space);
    let Some(h) = h.strip_prefix("\"format\"") else { return false };
    let h = h.trim_start_matches(io_native::text::is_js_space);
    let Some(h) = h.strip_prefix(':') else { return false };
    h.trim_start_matches(io_native::text::is_js_space).starts_with("\"opensheet\"")
}

/// Opens a .json file (`jsonWorkbook` in import.js, or the document itself when it is one).
///
/// # Errors
/// The parser's message.
pub fn open(bytes: &[u8], file_name: &str) -> Result<Opened, String> {
    if is_native(bytes) {
        return Ok(Opened { osheet: bytes.to_vec(), notes: Vec::new(), rows: 0, native: true });
    }
    let parsed = parse(bytes)?;
    let (book, rows) = to_book(&parsed, &sheet_name_from(file_name));
    Ok(Opened { osheet: book.emit(), notes: parsed.notes, rows, native: false })
}

/// A new workbook with the rows on one sheet named `name`. -> (workbook, rows written)
pub fn to_book(parsed: &Parsed, name: &str) -> (Book, usize) {
    let mut book = Book::new();
    book.sheets.push(Sheet::new(name));
    let (rows, _) = to_sheet(&mut book, 0, parsed);
    (book, rows)
}

// ------------------------------------------------------------------------------------------------ export

/// Keys `Object.prototype` has: a header with one of these names counts as taken in the page's `seen` map.
const PROTO_KEYS: [&str; 12] = [
    "constructor",
    "__defineGetter__",
    "__defineSetter__",
    "hasOwnProperty",
    "__lookupGetter__",
    "__lookupSetter__",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toString",
    "valueOf",
    "__proto__",
    "toLocaleString",
];

fn pad(n: impl std::fmt::Display, w: usize) -> String {
    format!("{n:0>w$}")
}

/// `serialToIso` (json.js): a date serial as ISO text, by what the format shows.
fn serial_to_iso(v: f64, nf: &str) -> Option<String> {
    let d = numfmt::format::serial_to_date(v)?;
    let clean = strip_nf(nf);
    let lo = clean.to_ascii_lowercase();
    let hs = lo.contains('h') || lo.contains('s');
    let has_time = hs || v % 1.0 != 0.0;
    let has_date = lo.contains('d') || lo.contains('y') || lo.contains("mmm") || !hs;
    let date = format!("{}-{}-{}", pad(d.y, 4), pad(d.m, 2), pad(d.d, 2));
    let time = format!("{}:{}:{}", pad(d.h, 2), pad(d.mi, 2), pad(d.s, 2));
    Some(if has_date && has_time {
        format!("{date}T{time}")
    } else if has_time {
        time
    } else {
        date
    })
}

/// `nf.replace(/"[^"]*"|\[[^\]]*\]|\\./g, '')`.
fn strip_nf(nf: &str) -> String {
    let cs: Vec<char> = nf.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < cs.len() {
        let c = cs[i];
        if c == '"' {
            if let Some(e) = cs[i + 1..].iter().position(|&x| x == '"') {
                i += e + 2;
                continue;
            }
        } else if c == '[' {
            if let Some(e) = cs[i + 1..].iter().position(|&x| x == ']') {
                i += e + 2;
                continue;
            }
        } else if c == '\\' && i + 1 < cs.len() && !matches!(cs[i + 1], '\n' | '\r' | '\u{2028}' | '\u{2029}') {
            i += 2;
            continue;
        }
        out.push(c);
        i += 1;
    }
    out
}

/// An exported value.
enum Out {
    Null,
    Num(f64),
    Str(String),
    Bool(bool),
}

/// `OX.JSONIO.fromSheet(sheet)` (the used range; the first row names the keys): pretty-printed JSON text.
pub fn from_sheet(view: &View<'_>) -> String {
    let sheet = view.sheet;
    let (mut r1, mut c1) = (u32::MAX, u32::MAX);
    for (k, cell) in &sheet.cells {
        if cell.has_content() {
            let (r, c) = io_native::book::rc(*k);
            r1 = r1.min(r);
            c1 = c1.min(c);
        }
    }
    let (er2, ec2) = view.used_extent();
    if er2 < 0 {
        return "[]".into();
    }
    let r1 = if r1 == u32::MAX { 0 } else { r1 };
    let c1 = if c1 == u32::MAX { 0 } else { c1 };
    let (r2, c2) = (er2 as u32, ec2 as u32);
    let mut keys_out: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = PROTO_KEYS.iter().map(|s| (*s).to_string()).collect();
    for c in c1..=c2 {
        let k = match view.value(r1, c) {
            None => format!("Column {}", c + 1),
            Some(Value::Str(s)) if s.is_empty() => format!("Column {}", c + 1),
            Some(Value::Str(s)) => s.clone(),
            Some(Value::Err(e)) => e.clone(),
            Some(Value::Num(x)) => formula::parse::num_to_string(*x),
            Some(Value::Bool(b)) => (if *b { "true" } else { "false" }).to_string(),
        };
        let k = if seen.contains(&k) {
            let mut n = 2;
            while seen.contains(&format!("{k}_{n}")) {
                n += 1;
            }
            format!("{k}_{n}")
        } else {
            k
        };
        if k != "__proto__" {
            seen.insert(k.clone());
        }
        keys_out.push(k);
    }
    // the object's key order: array indices first, ascending; a key given twice keeps its first place
    let mut first_at: HashMap<&str, usize> = HashMap::new();
    let mut uniq: Vec<(String, Jv)> = Vec::new();
    for (j, k) in keys_out.iter().enumerate() {
        if !first_at.contains_key(k.as_str()) {
            first_at.insert(k, j);
            uniq.push((k.clone(), Jv::Null));
        }
    }
    let order: Vec<usize> = keys(&uniq).into_iter().collect();
    let mut out = String::from("[");
    let mut any_row = false;
    for r in r1 + 1..=r2 {
        let mut vals: Vec<Out> = Vec::with_capacity(keys_out.len());
        let mut any = false;
        for c in c1..=c2 {
            let v = match view.value(r, c) {
                None => Out::Null,
                Some(Value::Err(e)) => Out::Str(e.clone()),
                Some(Value::Num(x)) if !x.is_finite() => Out::Str(numfmt::jsnum::js_string(*x)),
                Some(Value::Num(x)) => {
                    let nf = view.book.nf(view.style_at(r, c));
                    match nf.filter(|nf| numfmt::format::is_date_code(nf)) {
                        Some(nf) => serial_to_iso(*x, nf).map_or(Out::Num(*x), Out::Str),
                        None => Out::Num(*x),
                    }
                }
                Some(Value::Str(s)) => Out::Str(s.clone()),
                Some(Value::Bool(b)) => Out::Bool(*b),
            };
            let v = match v {
                Out::Str(s) if s.is_empty() => Out::Null,
                v => v,
            };
            if !matches!(v, Out::Null) {
                any = true;
            }
            vals.push(v);
        }
        if !any {
            continue;
        }
        // a key written twice: the last column's value wins
        let mut last: HashMap<&str, usize> = HashMap::new();
        for (j, k) in keys_out.iter().enumerate() {
            last.insert(k.as_str(), j);
        }
        out.push_str(if any_row { ",\n  {" } else { "\n  {" });
        any_row = true;
        for (n, &i) in order.iter().enumerate() {
            let k = &uniq[i].0;
            out.push_str(if n > 0 { ",\n    " } else { "\n    " });
            write_str(&mut out, k);
            out.push_str(": ");
            match &vals[last[k.as_str()]] {
                Out::Null => out.push_str("null"),
                Out::Num(x) => io_native::json::write_num(&mut out, *x),
                Out::Str(s) => write_str(&mut out, s),
                Out::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
            }
        }
        out.push_str("\n  }");
    }
    if any_row {
        out.push_str("\n]");
    } else {
        out.push(']');
    }
    out
}

/// The UTF-16 length of a string (the page's `length`), for callers that report sizes.
pub fn js_len(s: &str) -> usize {
    utf16_len(s)
}

#[cfg(test)]
mod tests;
