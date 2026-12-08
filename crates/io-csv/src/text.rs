// SPDX-License-Identifier: MIT OR Apache-2.0
//! v0 Text Import (`OX.TextImport`, legacy/js/io/textimport.js) for workbooks: the encoding guess, decoding, the
//! record/field split and the per-column conversion of the Import Text wizard, with exactly the page's results.
//! The wizard's preview (its guesses on the first megabyte) stays in the page; loading the whole file runs here.
//!
//! Text is UTF-8 here where the page has UTF-16 strings: the splitting works on bytes, which gives the same
//! fields because every character it looks for is ASCII (or, for a custom delimiter, a whole character).
//! Unpaired UTF-16 surrogates, which a JavaScript string can hold, become U+FFFD.

use std::collections::HashMap;
use std::cell::RefCell;
use std::rc::Rc;
use std::sync::LazyLock;

use io_native::book::{key, Book, Cell, CellStyle, Sheet, Value, MAX_COLS, MAX_ROWS};
use io_native::json::J;
use numfmt::input::{js_trim, parse_input, Input};
use regex::Regex;

/// ECMAScript `\s` (WhiteSpace and LineTerminator), as the inside of a character class.
const WS: &str = r"\t\n\x0B\x0C\r \xA0\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}";
/// ECMAScript `.` (anything but a line terminator).
const DOT: &str = r"[^\n\r\x{2028}\x{2029}]";

fn re(src: &str) -> Regex {
    Regex::new(&src.replace("WS", WS).replace("DOT", DOT)).expect("valid pattern")
}

// ------------------------------------------------------------------------------------------------ encodings

/// `sniff(bytes)`: the encoding to read a file with, the byte-order mark length, and a note for the user.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sniffed {
    /// Encoding id (`utf-8`, `utf-16le`, `utf-16be`, `windows-1252`).
    pub encoding: &'static str,
    /// Length of the byte-order mark.
    pub bom: usize,
    /// What the guess was based on, when it is a guess.
    pub note: Option<&'static str>,
}

/// `validUtf8(b, s, e, sampleEnd)` -> ok (a sequence cut off at the very end of a sample counts as valid).
fn valid_utf8(b: &[u8], s: usize, e: usize, sample_end: bool) -> bool {
    let mut i = s;
    while i < e {
        let x = b[i];
        if x < 0x80 {
            i += 1;
            continue;
        }
        let (n, min) = match x {
            0xC2..=0xDF => (1, 0x80),
            0xE0..=0xEF => (2, 0x800),
            0xF0..=0xF4 => (3, 0x10000),
            _ => return false,
        };
        if i + n >= e {
            return sample_end;
        }
        let mut cp = u32::from(x & if n == 1 { 0x1F } else if n == 2 { 0x0F } else { 0x07 });
        for k in 1..=n {
            let y = b[i + k];
            if y & 0xC0 != 0x80 {
                return false;
            }
            cp = (cp << 6) | u32::from(y & 0x3F);
        }
        if cp < min || cp > 0x10_FFFF || (0xD800..=0xDFFF).contains(&cp) {
            return false;
        }
        i += n + 1;
    }
    true
}

/// `OX.TextImport.sniff`.
pub fn sniff(b: &[u8]) -> Sniffed {
    if b.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return Sniffed { encoding: "utf-8", bom: 3, note: None };
    }
    if b.starts_with(&[0xFF, 0xFE]) {
        return Sniffed { encoding: "utf-16le", bom: 2, note: None };
    }
    if b.starts_with(&[0xFE, 0xFF]) {
        return Sniffed { encoding: "utf-16be", bom: 2, note: None };
    }
    let n = b.len().min(4096);
    let (mut z0, mut z1) = (0usize, 0usize);
    let mut i = 0;
    while i + 1 < n {
        if b[i] == 0 {
            z0 += 1;
        }
        if b[i + 1] == 0 {
            z1 += 1;
        }
        i += 2;
    }
    let (nf, z0f, z1f) = (n as f64, z0 as f64, z1 as f64);
    if n >= 4 && z1f > nf / 2.0 * 0.4 && z0f < z1f / 8.0 {
        return Sniffed { encoding: "utf-16le", bom: 0, note: Some("Detected UTF-16 (little-endian) text without a byte-order mark.") };
    }
    if n >= 4 && z0f > nf / 2.0 * 0.4 && z1f < z0f / 8.0 {
        return Sniffed { encoding: "utf-16be", bom: 0, note: Some("Detected UTF-16 (big-endian) text without a byte-order mark.") };
    }
    let lim = b.len().min(4 << 20);
    if valid_utf8(b, 0, lim, lim < b.len()) {
        return Sniffed { encoding: "utf-8", bom: 0, note: None };
    }
    Sniffed {
        encoding: "windows-1252",
        bom: 0,
        note: Some("This file is not valid UTF-8, so it was read as Windows-1252 (Western European). If characters look wrong, choose a different File origin."),
    }
}

const CP1252: [u16; 32] = [
    0x20AC, 0x81, 0x201A, 0x192, 0x201E, 0x2026, 0x2020, 0x2021, 0x2C6, 0x2030, 0x160, 0x2039, 0x152, 0x8D, 0x17D, 0x8F, 0x90,
    0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014, 0x2DC, 0x2122, 0x161, 0x203A, 0x153, 0x9D, 0x17E, 0x178,
];

fn latin9(x: u8) -> u16 {
    match x {
        0xA4 => 0x20AC,
        0xA6 => 0x160,
        0xA8 => 0x161,
        0xB4 => 0x17D,
        0xB8 => 0x17E,
        0xBC => 0x152,
        0xBD => 0x153,
        0xBE => 0x178,
        _ => u16::from(x),
    }
}

fn single_byte(b: &[u8], map: impl Fn(u8) -> u16) -> String {
    b.iter().map(|&x| char::from_u32(u32::from(map(x))).unwrap_or('\u{FFFD}')).collect()
}

/// `OX.TextImport.decode(bytes, encoding)` (a leading byte-order mark matching the encoding is removed).
///
/// # Errors
/// For an encoding the page's browser engine doesn't have either.
pub fn decode(b: &[u8], encoding: &str) -> Result<String, String> {
    let enc = encoding.to_lowercase();
    match enc.as_str() {
        "utf-8" => {
            let s = if b.starts_with(&[0xEF, 0xBB, 0xBF]) { 3 } else { 0 };
            Ok(io_native::text::decode_utf8(b, s, b.len()))
        }
        "utf-16le" | "utf-16be" => {
            let le = enc == "utf-16le";
            let s = if (le && b.starts_with(&[0xFF, 0xFE])) || (!le && b.starts_with(&[0xFE, 0xFF])) { 2 } else { 0 };
            let units: Vec<u16> = b[s..]
                .chunks_exact(2)
                .map(|p| if le { u16::from_le_bytes([p[0], p[1]]) } else { u16::from_be_bytes([p[0], p[1]]) })
                .collect();
            Ok(String::from_utf16_lossy(&units))
        }
        "windows-1252" => Ok(single_byte(b, |x| if (0x80..0xA0).contains(&x) { CP1252[usize::from(x - 0x80)] } else { u16::from(x) })),
        "iso-8859-1" => Ok(single_byte(b, u16::from)),
        "iso-8859-15" => Ok(single_byte(b, latin9)),
        _ => {
            // the page uses TextDecoder (the WHATWG Encoding Standard, which encoding_rs implements)
            let Some(e) = encoding_rs::Encoding::for_label(enc.as_bytes()) else {
                return Err(format!("The \"{encoding}\" encoding is not supported by this browser."));
            };
            let (text, _) = e.decode_without_bom_handling(b);
            let text = if e == encoding_rs::UTF_8 || e == encoding_rs::UTF_16LE || e == encoding_rs::UTF_16BE {
                e.decode_with_bom_removal(b).0
            } else {
                text
            };
            Ok(text.strip_prefix('\u{FEFF}').unwrap_or(&text).to_string())
        }
    }
}

// ------------------------------------------------------------------------------------------------ parsing

/// Options of `OX.TextImport.parse`.
#[derive(Debug, Clone)]
pub struct ParseOpts {
    /// Field delimiter (one or more characters; empty means a comma).
    pub delimiter: String,
    /// Treat consecutive delimiters as one.
    pub consecutive: bool,
    /// Text qualifier (`"` or `'`), or none.
    pub qualifier: Option<u8>,
    /// Records to skip.
    pub start_row: usize,
    /// At most this many records (0: all).
    pub max_rows: usize,
}

impl Default for ParseOpts {
    fn default() -> Self {
        ParseOpts { delimiter: ",".into(), consecutive: false, qualifier: Some(b'"'), start_row: 0, max_rows: 0 }
    }
}

/// `OX.TextImport.parse(text, opts)` -> (records, more).
pub fn parse(text: &str, o: &ParseOpts) -> (Vec<Vec<String>>, bool) {
    let delim: &[u8] = if o.delimiter.is_empty() { b"," } else { o.delimiter.as_bytes() };
    let (dl, d0) = (delim.len(), delim[0]);
    let b = text.as_bytes();
    let n = b.len();
    let q = o.qualifier;
    let max = if o.max_rows > 0 { o.max_rows } else { usize::MAX };
    let is_delim = |k: usize| b[k] == d0 && (dl == 1 || b[k..].starts_with(delim));
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut i = if text.starts_with('\u{FEFF}') { 3 } else { 0 };
    let mut rec = 0usize;
    while i < n {
        if rows.len() >= max {
            return (rows, true);
        }
        let mut row: Vec<String> = Vec::new();
        let keep = rec >= o.start_row;
        if o.consecutive && d0 == b' ' {
            while i < n && is_delim(i) {
                i += dl;
            }
        }
        loop {
            if i < n && Some(b[i]) == q {
                let qc = b[i];
                let mut value = String::new();
                let mut s = i + 1;
                i = s;
                loop {
                    while i < n && b[i] != qc {
                        i += 1;
                    }
                    if keep {
                        value.push_str(&text[s..i]);
                    }
                    if i >= n {
                        break;
                    }
                    if i + 1 < n && b[i + 1] == qc {
                        value.push(char::from(qc));
                        i += 2;
                        s = i;
                        continue;
                    }
                    i += 1;
                    break;
                }
                let s2 = i;
                while i < n && !(b[i] == b'\n' || b[i] == b'\r' || is_delim(i)) {
                    i += 1;
                }
                if keep {
                    value.push_str(&text[s2..i]);
                    row.push(value);
                }
            } else {
                let s = i;
                while i < n && !(b[i] == b'\n' || b[i] == b'\r' || is_delim(i)) {
                    i += 1;
                }
                if keep {
                    row.push(text[s..i].to_string());
                }
            }
            if i >= n {
                break;
            }
            if is_delim(i) {
                i += dl;
                if o.consecutive {
                    while i < n && is_delim(i) {
                        i += dl;
                    }
                }
                if i >= n || b[i] == b'\n' || b[i] == b'\r' {
                    if keep && !o.consecutive {
                        row.push(String::new());
                    }
                    if i >= n {
                        break;
                    }
                } else {
                    continue;
                }
            }
            if b[i] == b'\r' && i + 1 < n && b[i + 1] == b'\n' {
                i += 2;
            } else {
                i += 1;
            }
            break;
        }
        if keep {
            rows.push(row);
        }
        rec += 1;
    }
    (rows, false)
}

// ------------------------------------------------------------------------------------------------ values

/// Number and date conventions of the import.
#[derive(Debug, Clone)]
pub struct Conv {
    /// `MDY`, `DMY` or `YMD`.
    pub date_order: String,
    /// Decimal separator.
    pub decimal: String,
    /// Thousands separator (empty: none).
    pub thousands: String,
}

impl Default for Conv {
    fn default() -> Self {
        Conv { date_order: "MDY".into(), decimal: ".".into(), thousands: ",".into() }
    }
}

/// A converted value.
#[derive(Debug, Clone, PartialEq)]
pub enum V {
    /// Nothing.
    Null,
    /// A number.
    Num(f64),
    /// Text.
    Str(String),
    /// TRUE / FALSE.
    Bool(bool),
}

/// Why a value was kept as text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Flag {
    /// Leading zeros.
    LeadingZero,
    /// More than 15 significant digits.
    Precision,
    /// Starts with `=`.
    Formula,
}

/// `{v, nf, flag}` of parseNumber / parseDate / parseTime.
#[derive(Debug, Clone, PartialEq)]
pub struct Num {
    /// The value.
    pub v: f64,
    /// The number format it implies.
    pub nf: Option<String>,
    /// Kept-as-text reason.
    pub flag: Option<Flag>,
    /// (parseTime) seconds were given.
    pub sec: bool,
}

static PAREN: LazyLock<Regex> = LazyLock::new(|| re(r"^\((DOT*)\)$"));
static CURRENCY: LazyLock<Regex> = LazyLock::new(|| re(r"^[$€£¥₹]|[$€£¥₹]$|^(?:US\$|USD|EUR|GBP)[WS]?|[WS]?(?:USD|EUR|GBP)$"));
static TIME: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?i)^([0-9]{1,2}):([0-9]{2})(?::([0-9]{2})(?:[.,]([0-9]+))?)?[WS]*([ap]\.?m?\.?)?$"));
static ISO: LazyLock<Regex> =
    LazyLock::new(|| re(r"^([0-9]{4})-([0-9]{2})-([0-9]{2})(?:[T ]([0-9]{1,2}:[0-9]{2}(?::[0-9]{2}(?:\.[0-9]+)?)?))?$"));
static DATE_TIME: LazyLock<Regex> = LazyLock::new(|| {
    re(r"(?i)^(DOT*?[0-9])[ T]+([0-9]{1,2}:[0-9]{2}(?::[0-9]{2}(?:[.,][0-9]+)?)?[WS]*(?:[ap]\.?m?\.?)?)$")
});
static NUMERIC_DATE: LazyLock<Regex> = LazyLock::new(|| re(r"^([0-9]{1,4})([/.-])([0-9]{1,2})([/.-])([0-9]{1,4})$"));
static DAY_MONTH: LazyLock<Regex> =
    LazyLock::new(|| re(r"^([0-9]{1,2})[WS.-]*([A-Za-z]{3,9}\.?)[WS.,-]*([0-9]{2}|[0-9]{4})$"));
static MONTH_DAY: LazyLock<Regex> =
    LazyLock::new(|| re(r"^([A-Za-z]{3,9}\.?)[WS.-]*([0-9]{1,2})(?:st|nd|rd|th)?,?[WS.-]*([0-9]{4})$"));
/// This thread's copy of a pattern: the regex crate keeps its search caches fast for one thread only, and a
/// clone starts with empty caches (so one copy per thread, made once).
fn local(re: &'static LazyLock<Regex>) -> Rc<Regex> {
    thread_local! {
        static LOCAL: RefCell<Vec<(usize, Rc<Regex>)>> = const { RefCell::new(Vec::new()) };
    }
    let k = std::ptr::from_ref(re) as usize;
    LOCAL.with(|l| {
        let mut l = l.borrow_mut();
        if let Some((_, r)) = l.iter().find(|x| x.0 == k) {
            return Rc::clone(r);
        }
        let r = Rc::new(Regex::clone(re));
        l.push((k, Rc::clone(&r)));
        r
    })
}

fn number_re(dec: &str, th: &str) -> Rc<Regex> {
    thread_local! {
        static NUMBER_RES: RefCell<HashMap<(String, String), Rc<Regex>>> = RefCell::new(HashMap::new());
    }
    NUMBER_RES.with(|m| {
        let mut m = m.borrow_mut();
        if let Some(r) = m.get(&(dec.to_string(), th.to_string())) {
            return Rc::clone(r);
        }
        let d = regex::escape(dec);
        let int = if th.is_empty() {
            "[0-9]+".to_string()
        } else {
            format!("(?:[0-9]{{1,3}}(?:{}[0-9]{{3}})+|[0-9]+)", regex::escape(th))
        };
        let r = Rc::new(Regex::new(&format!("^({int})?(?:{d}([0-9]*))?(?:[eE]([+-]?[0-9]+))?$")).expect("valid pattern"));
        m.insert((dec.to_string(), th.to_string()), Rc::clone(&r));
        r
    })
}

fn has_digit(s: &str) -> bool {
    s.bytes().any(|c| c.is_ascii_digit())
}

/// JavaScript `parseFloat` of digits, a point and an exponent (`|| 0` when there are none).
fn parse_float(s: &str) -> f64 {
    let v: f64 = s.parse().unwrap_or(f64::NAN);
    if v.is_nan() || v == 0.0 {
        0.0
    } else {
        v
    }
}

/// `parseNumber(s, opts)`.
pub fn parse_number(s: &str, o: &Conv) -> Option<Num> {
    // fast path, the same result: plain digits (no leading zero, at most 15) with an optional `.` fraction
    {
        let b = s.as_bytes();
        let dot = b.iter().position(|&c| c == b'.');
        let (ip, fp) = dot.map_or((b, &b[..0]), |i| (&b[..i], &b[i + 1..]));
        let point_ok = dot.is_none() || ((o.decimal.is_empty() || o.decimal == ".") && o.thousands != "." && !fp.is_empty());
        if point_ok
            && !ip.is_empty()
            && ip.len() + fp.len() <= 15
            && (ip.len() == 1 || ip[0] != b'0')
            && ip.iter().chain(fp).all(u8::is_ascii_digit)
        {
            return Some(Num { v: s.parse().unwrap_or(f64::NAN), nf: None, flag: None, sec: false });
        }
    }
    let mut t: String = js_trim(s).to_string();
    if t.is_empty() {
        return None;
    }
    let dec = if o.decimal.is_empty() { "." } else { o.decimal.as_str() };
    let th = o.thousands.as_str();
    let (mut neg, mut pct) = (false, false);
    let mut cur: Option<String> = None;
    if let Some(m) = local(&PAREN).captures(&t) {
        neg = true;
        t = js_trim(&m[1]).to_string();
    }
    if t.starts_with(['-', '+', '−']) {
        if !t.starts_with('+') {
            neg = !neg;
        }
        let first = t.chars().next().map_or(0, char::len_utf8);
        t = js_trim(&t[first..]).to_string();
    }
    {
        let mut cs = t.chars().rev();
        if let (Some(last), Some(prev)) = (cs.next(), cs.next()) {
            if (last == '-' || last == '−') && prev.is_ascii_digit() {
                neg = !neg;
                t.truncate(t.len() - last.len_utf8());
            }
        }
    }
    if let Some(cm) = local(&CURRENCY).find(&t) {
        cur = Some(js_trim(cm.as_str()).to_string());
        let rest = if cm.start() == 0 { &t[cm.end()..] } else { &t[..cm.start()] };
        t = js_trim(rest).to_string();
        if t.starts_with('-') {
            neg = !neg;
            t.remove(0);
        }
    }
    if t.ends_with('%') {
        pct = true;
        t.pop();
        t = js_trim(&t).to_string();
    }
    if t.is_empty() || !has_digit(&t) {
        return None;
    }
    let tt = if th == " " { t.replace(['\u{A0}', '\u{202F}'], " ") } else { t.clone() };
    let re = number_re(dec, th);
    let m = re.captures(&tt)?;
    let g1 = m.get(1).map(|x| x.as_str());
    let g2 = m.get(2).map(|x| x.as_str());
    let g3 = m.get(3).map(|x| x.as_str());
    if g1.is_none_or(str::is_empty) && g2.is_none_or(str::is_empty) {
        return None;
    }
    let ip: String = match g1 {
        Some(x) if !th.is_empty() => x.replace(th, ""),
        Some(x) => x.replace('\0', ""),
        None => String::new(),
    };
    let fp = g2.unwrap_or("");
    let digits = format!("{ip}{fp}");
    let digits = digits.trim_start_matches('0');
    let flag = if ip.len() >= 2 && ip.starts_with('0') && ip.as_bytes()[1].is_ascii_digit() && g3.is_none() {
        Some(Flag::LeadingZero)
    } else if digits.trim_end_matches('0').len() > 15 && g3.is_none() {
        Some(Flag::Precision)
    } else {
        None
    };
    let mut num = format!("{ip}{}{}", if fp.is_empty() { String::new() } else { format!(".{fp}") }, g3.map_or(String::new(), |e| format!("e{e}")));
    if num.starts_with('.') {
        num.insert(0, '0');
    }
    let mut v = parse_float(&num);
    if neg {
        v = -v;
    }
    let decs = fp.len();
    let grouped = !th.is_empty() && g1.is_some_and(|x| x.contains(th));
    let nf = if pct {
        v /= 100.0;
        Some(if decs > 0 { format!("0.{}%", "0".repeat(decs)) } else { "0%".into() })
    } else if let Some(cur) = cur {
        let tail = if decs > 0 { ".00" } else { "" };
        Some(match cur.as_str() {
            "€" | "EUR" => format!("#,##0{tail} €"),
            "£" | "GBP" => format!("£#,##0{tail}"),
            "¥" => format!("¥#,##0{tail}"),
            "₹" => format!("₹#,##0{tail}"),
            _ => format!("$#,##0{tail}"),
        })
    } else if g3.is_some() {
        Some("0.00E+00".into())
    } else if grouped {
        Some(if decs > 0 { format!("#,##0.{}", "0".repeat(decs.min(10))) } else { "#,##0".into() })
    } else {
        None
    };
    Some(Num { v, nf, flag, sec: false })
}

fn num_of(s: &str) -> f64 {
    s.parse::<f64>().unwrap_or(0.0)
}

/// `parseTime(t)`.
pub fn parse_time(t: &str) -> Option<Num> {
    if !t.contains(':') {
        return None;
    }
    let m = local(&TIME).captures(t)?;
    let mut h = num_of(&m[1]);
    let mi = num_of(&m[2]);
    let s = m.get(3).map_or(0.0, |x| num_of(x.as_str()));
    let frac = m.get(4).map_or(0.0, |x| num_of(&format!("0.{}", x.as_str())));
    if mi > 59.0 || s > 59.0 {
        return None;
    }
    let ampm = m.get(5).map(|x| x.as_str());
    if let Some(ap) = ampm {
        if !(1.0..=12.0).contains(&h) {
            return None;
        }
        let pm = ap.starts_with(['p', 'P']);
        if h == 12.0 {
            h = if pm { 12.0 } else { 0.0 };
        } else if pm {
            h += 12.0;
        }
    } else if h > 23.0 {
        return None;
    }
    let sec = m.get(3).is_some();
    let nf = match (ampm.is_some(), sec) {
        (true, true) => "h:mm:ss AM/PM",
        (true, false) => "h:mm AM/PM",
        (false, true) => "h:mm:ss",
        (false, false) => "h:mm",
    };
    Some(Num { v: (h * 3600.0 + mi * 60.0 + s + frac) / 86400.0, nf: Some(nf.into()), flag: None, sec })
}

fn valid_ymd(y: f64, mo: f64, d: f64) -> bool {
    (1900.0..=9999.0).contains(&y)
        && (1.0..=12.0).contains(&mo)
        && d >= 1.0
        && d <= f64::from(numfmt::dates::days_in_month(y as i32, mo as u32))
}

fn full_year(y: f64, digits: usize) -> f64 {
    if digits <= 2 {
        if y < 30.0 {
            2000.0 + y
        } else {
            1900.0 + y
        }
    } else {
        y
    }
}

const MONTHS: [&str; 12] =
    ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

fn month_of(s: &str) -> f64 {
    let l = s.to_lowercase();
    let l = l.strip_suffix('.').unwrap_or(&l);
    if l.len() < 3 {
        return 0.0;
    }
    let Some(i) = MONTHS.iter().position(|m| m[..3] == l[..3]) else { return 0.0 };
    if l.len() > 3 && !MONTHS[i].starts_with(l) && !(i == 8 && l == "sept") {
        return 0.0;
    }
    (i + 1) as f64
}

fn serial(y: f64, mo: f64, d: f64) -> f64 {
    numfmt::dates::date_to_serial(y as i32, mo as u32, d as u32)
}

/// `parseDate(s, order)`.
pub fn parse_date(s: &str, order: &str) -> Option<Num> {
    let mut t: String = js_trim(s).to_string();
    if t.is_empty() || t.encode_utf16().count() > 40 {
        return None;
    }
    if let Some(m) = (t.as_bytes().get(4) == Some(&b'-')).then(|| local(&ISO).captures(&t)).flatten() {
        let (y, mo, d) = (num_of(&m[1]), num_of(&m[2]), num_of(&m[3]));
        if !valid_ymd(y, mo, d) {
            return None;
        }
        let mut v = serial(y, mo, d);
        let mut nf = "yyyy-mm-dd".to_string();
        if let Some(tm) = m.get(4) {
            let tm = parse_time(tm.as_str())?;
            v += tm.v;
            nf = format!("yyyy-mm-dd h:mm{}", if tm.sec { ":ss" } else { "" });
        }
        return Some(Num { v, nf: Some(nf), flag: None, sec: false });
    }
    let mut time = None;
    if let Some(m) = t.contains(':').then(|| local(&DATE_TIME).captures(&t)).flatten() {
        time = Some(parse_time(&m[2])?);
        t = js_trim(&m[1]).to_string();
    }
    let (y, mo, d, nf);
    if let Some(m) = local(&NUMERIC_DATE).captures(&t).filter(|m| m[2] == m[4]) {
        let (a, b, c) = (&m[1], &m[3], &m[5]);
        if a.len() == 4 || order == "YMD" && a.len() != 4 && c.len() != 4 {
            y = full_year(num_of(a), a.len());
            mo = num_of(b);
            d = num_of(c);
            nf = "yyyy-mm-dd";
            if c.len() > 2 {
                return None;
            }
        } else if c.len() == 3 || a.len() > 2 || b.len() > 2 {
            return None;
        } else if order == "DMY" {
            d = num_of(a);
            mo = num_of(b);
            y = full_year(num_of(c), c.len());
            nf = "d/m/yyyy";
        } else {
            mo = num_of(a);
            d = num_of(b);
            y = full_year(num_of(c), c.len());
            nf = "m/d/yyyy";
        }
    } else if let Some(m) = local(&DAY_MONTH).captures(&t) {
        d = num_of(&m[1]);
        mo = month_of(&m[2]);
        y = full_year(num_of(&m[3]), m[3].len());
        nf = "d-mmm-yyyy";
    } else if let Some(m) = local(&MONTH_DAY).captures(&t) {
        mo = month_of(&m[1]);
        d = num_of(&m[2]);
        y = num_of(&m[3]);
        nf = "mmm d, yyyy";
    } else {
        return None;
    }
    if mo == 0.0 || !valid_ymd(y, mo, d) {
        return None;
    }
    let mut v = serial(y, mo, d);
    let mut nf = nf.to_string();
    if let Some(tm) = time {
        v += tm.v;
        nf = format!("{nf} h:mm{}", if tm.sec { ":ss" } else { "" });
    }
    Some(Num { v, nf: Some(nf), flag: None, sec: false })
}

/// What `classify` makes of a field.
#[derive(Debug, Clone, PartialEq)]
pub enum Kind {
    /// Blank.
    Empty,
    /// A number.
    Number(Num),
    /// A date (with or without a time).
    Date(Num),
    /// A time of day.
    Time(Num),
    /// TRUE / FALSE.
    Bool(bool),
    /// Anything else.
    Text,
}

/// `classify(s, opts)`.
pub fn classify(s: &str, o: &Conv) -> Kind {
    let t = js_trim(s);
    if t.is_empty() {
        return Kind::Empty;
    }
    if t.len() <= 15 {
        let u = t.to_uppercase();
        if u == "TRUE" || u == "FALSE" {
            return Kind::Bool(u == "TRUE");
        }
    }
    if t.as_bytes()[0].is_ascii_digit()
        || t.starts_with(['-', '+', '(', '−', '$', '€', '£', '¥', '₹', '.', ','])
        || ["US$", "USD", "EUR", "GBP"].iter().any(|p| t.starts_with(p))
    {
        if let Some(n) = parse_number(t, o) {
            return Kind::Number(n);
        }
    }
    if has_digit(t) {
        if let Some(tm) = parse_time(t) {
            return Kind::Time(tm);
        }
        if let Some(d) = parse_date(t, if o.date_order.is_empty() { "MDY" } else { &o.date_order }) {
            return Kind::Date(d);
        }
    }
    Kind::Text
}

/// A converted field: `{v, nf, ok, flag}`.
#[derive(Debug, Clone, PartialEq)]
pub struct Converted {
    /// The value.
    pub v: V,
    /// Its number format.
    pub nf: Option<String>,
    /// False when the field didn't fit the column type (kept as text).
    pub ok: bool,
    /// Why it was kept as text.
    pub flag: Option<Flag>,
}

fn ok(v: V, nf: Option<String>) -> Converted {
    Converted { v, nf, ok: true, flag: None }
}

/// `convert(text, type, opts)`.
pub fn convert(s: &str, ty: &str, o: &Conv) -> Converted {
    if s.is_empty() {
        return ok(V::Null, None);
    }
    if ty == "text" {
        return ok(V::Str(s.to_string()), Some("@".into()));
    }
    let t = js_trim(s);
    if t.is_empty() {
        return ok(V::Null, None);
    }
    let bad = || Converted { v: V::Str(s.to_string()), nf: None, ok: false, flag: None };
    match ty {
        "number" => match parse_number(t, o) {
            Some(n) => Converted { v: V::Num(n.v), nf: n.nf, ok: true, flag: n.flag },
            None => bad(),
        },
        "date" => match parse_date(t, if o.date_order.is_empty() { "MDY" } else { &o.date_order }).or_else(|| parse_time(t)) {
            Some(d) => ok(V::Num(d.v), d.nf),
            None => bad(),
        },
        _ => {
            if t.starts_with('=') && t.len() > 1 {
                return Converted { v: V::Str(s.to_string()), nf: None, ok: true, flag: Some(Flag::Formula) };
            }
            match classify(t, o) {
                Kind::Number(n) if n.flag.is_some() => Converted { v: V::Str(s.to_string()), nf: None, ok: true, flag: n.flag },
                Kind::Number(n) | Kind::Date(n) | Kind::Time(n) => ok(V::Num(n.v), n.nf),
                Kind::Bool(b) => ok(V::Bool(b), None),
                _ => ok(V::Str(s.to_string()), None),
            }
        }
    }
}

// ------------------------------------------------------------------------------------------------ loading

/// Options of `load` beyond the conventions.
#[derive(Debug, Clone, Default)]
pub struct LoadOpts {
    /// The conventions.
    pub conv: Conv,
    /// Column types (`general`, `text`, `number`, `date`, `skip`); missing ones are `general`.
    pub columns: Vec<String>,
    /// The first row is a header (kept as text, bold).
    pub has_header: bool,
}

/// What `load` reports: rows and columns written, and notes for the user.
#[derive(Debug, Clone, Default)]
pub struct Loaded {
    /// Rows written.
    pub rows: usize,
    /// Columns written.
    pub cols: usize,
    /// Notes (values kept as text, rows cut, ...).
    pub notes: Vec<String>,
}

fn current_year() -> i32 {
    let days = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() / 86_400);
    i32::try_from(1970 + days * 400 / 146_097).unwrap_or(2026)
}

/// `load(wb, sheet, rows, {direct: true, ...})`: the records into sheet `si` of a brand-new workbook (no
/// transaction, no existing cells), as File › Open does.
pub fn load_new(book: &mut Book, si: usize, rows: &[Vec<String>], o: &LoadOpts) -> Loaded {
    let year = current_year();
    let max_cols = rows.iter().map(Vec::len).max().unwrap_or(0);
    let mut map: Vec<i64> = Vec::with_capacity(max_cols);
    let (mut out_c, mut cut_cols) = (0u32, 0usize);
    let ty = |j: usize| o.columns.get(j).map_or("general", String::as_str);
    for j in 0..max_cols {
        if ty(j) == "skip" {
            map.push(-1);
        } else if out_c >= MAX_COLS {
            map.push(-1);
            cut_cols += 1;
        } else {
            map.push(i64::from(out_c));
            out_c += 1;
        }
    }
    let n_rows = rows.len().min(MAX_ROWS as usize);
    let cut_rows = rows.len() - n_rows;
    let mut failed: Vec<(usize, usize)> = Vec::new(); // (column, count), in first-failure order
    let (mut protected, mut formulas) = (0usize, 0usize);
    let mut styles: Vec<(Option<String>, bool, Option<usize>)> = Vec::new(); // few: a list beats hashing each cell
    let mut cells: Vec<(u64, Cell)> = Vec::with_capacity(rows.iter().take(n_rows).map(Vec::len).sum());
    // converting the fields (and the page's input check for text) is independent per row: several threads for
    // large files; the cells are then made in order
    let conv_row = |i: usize| -> Vec<(usize, Converted, bool)> {
        let header = o.has_header && i == 0;
        let mut out = Vec::new();
        for (j, text) in rows[i].iter().enumerate() {
            let Some(&c) = map.get(j) else { continue };
            if c < 0 || text.is_empty() {
                continue;
            }
            let res = if header { ok(V::Str(text.clone()), None) } else { convert(text, ty(j), &o.conv) };
            let q = match &res.v {
                V::Str(v) if res.nf.as_deref() != Some("@") => {
                    v.starts_with('=') || !matches!(parse_input(v, year), Input::Text { value, apostrophe: false } if value == v.as_str())
                }
                _ => false,
            };
            out.push((j, res, q));
        }
        out
    };
    let threads = std::thread::available_parallelism().map_or(1, std::num::NonZero::get).min(8);
    let converted: Vec<Vec<(usize, Converted, bool)>> = if threads < 2 || n_rows < 20_000 {
        (0..n_rows).map(conv_row).collect()
    } else {
        let per = n_rows.div_ceil(threads);
        std::thread::scope(|sc| {
            let parts: Vec<_> = (0..threads)
                .map(|t| {
                    let conv_row = &conv_row;
                    sc.spawn(move || (t * per..((t + 1) * per).min(n_rows)).map(conv_row).collect::<Vec<_>>())
                })
                .collect();
            let mut all = Vec::with_capacity(n_rows);
            for p in parts {
                all.extend(p.join().unwrap_or_else(|e| std::panic::resume_unwind(e)));
            }
            all
        })
    };
    for (i, fields) in converted.into_iter().enumerate() {
        let header = o.has_header && i == 0;
        for (j, res, q) in fields {
            let c = map[j];
            if !res.ok {
                match failed.iter_mut().find(|f| f.0 == j) {
                    Some(f) => f.1 += 1,
                    None => failed.push((j, 1)),
                }
            }
            match res.flag {
                Some(Flag::LeadingZero | Flag::Precision) => protected += 1,
                Some(Flag::Formula) => formulas += 1,
                None => {}
            }
            let s = if res.nf.is_none() && !header {
                None
            } else {
                if let Some(x) = styles.iter().find(|x| x.1 == header && x.0 == res.nf) {
                    x.2
                } else {
                    let mut patch = Vec::new();
                    if header {
                        patch.push(("b".to_string(), J::Bool(true)));
                    }
                    if let Some(nf) = &res.nf {
                        patch.push(("nf".to_string(), J::Str(nf.clone())));
                    }
                    let id = book.intern(patch);
                    styles.push((res.nf.clone(), header, id));
                    id
                }
            };
            let v = match res.v {
                V::Null => None,
                V::Num(x) => Some(Value::Num(x)),
                V::Str(x) => Some(Value::Str(x)),
                V::Bool(b) => Some(Value::Bool(b)),
            };
            if v.is_none() && s.is_none() {
                continue;
            }
            let cell = Cell { f: None, v, s: s.map_or(CellStyle::Absent, CellStyle::Id), n: None, q };
            cells.push((key(i as u32, c as u32), cell));
        }
    }
    let sheet: &mut Sheet = &mut book.sheets[si];
    sheet.cells.reserve(cells.len());
    for (k, cell) in cells {
        sheet.cells.insert(k, cell);
    }
    failed.sort_by_key(|f| f.0);
    let mut notes = Vec::new();
    for (j, n) in failed {
        let what = if ty(j) == "date" { "dates" } else { "numbers" };
        let col = formula::refs::col_to_name(u32::try_from(map[j]).unwrap_or(0));
        notes.push(format!("{n} value(s) in column {col} could not be read as {what} and were kept as text."));
    }
    if protected > 0 {
        notes.push(format!("{protected} value(s) with leading zeros or more than 15 digits were kept as text to avoid losing digits."));
    }
    if formulas > 0 {
        notes.push(format!("{formulas} value(s) starting with \"=\" were imported as text, not as formulas."));
    }
    if cut_rows > 0 {
        notes.push(format!("{cut_rows} row(s) beyond the sheet limit of {MAX_ROWS} rows were not imported."));
    }
    if cut_cols > 0 {
        notes.push(format!("{cut_cols} column(s) beyond the sheet limit were not imported."));
    }
    Loaded { rows: n_rows, cols: out_c as usize, notes }
}

/// File › Open for delimited text: the workbook the Import Text wizard's Load gives (`sheet` named after the
/// file), as an .osheet document, or `Err(rows)` when the file has more rows than a sheet holds (the page then
/// offers a data table).
///
/// # Errors
/// `Ok(Err(rows))` for too many rows; `Err` for an encoding the page doesn't have.
pub fn open_text(bytes: &[u8], encoding: &str, p: &ParseOpts, o: &LoadOpts, sheet: &str) -> Result<Result<(Vec<u8>, Loaded), usize>, String> {
    let text = decode(bytes, encoding)?;
    let (rows, _) = parse(&text, p);
    drop(text);
    if rows.len() > MAX_ROWS as usize {
        return Ok(Err(rows.len()));
    }
    let mut book = Book::new();
    book.sheets.push(Sheet::new(sheet));
    let loaded = load_new(&mut book, 0, &rows, o);
    Ok(Ok((book.emit(), loaded)))
}
