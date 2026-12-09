// SPDX-License-Identifier: MIT OR Apache-2.0
//! `OX.ODS.write` (legacy/js/io/ods.js): a workbook (the `.osheet` document and the values the page calculated,
//! as `OX.FilePayload` sends them) as an ODF 1.2 package, `mimetype` first and stored. The XML is what the page
//! writes, byte for byte, apart from the time stamps in meta.xml. Also the page's read-back check of a written
//! file (`OX.Persistence.validateExport`, legacy/js/ui/persistence.js).

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::io::Write as _;
use std::sync::LazyLock;

use formula::parse::{Node, Ref, RefKind};
use formula::refs::col_to_name;
use io_native::book::{Cell, CellStyle, Computed, Key, Rect, Sheet, StyleId, Value, MAX_COLS, MAX_ROWS};
use io_native::{Book, J};
use numfmt::format::{format, is_date_code, serial_to_date, FmtValue};
use numfmt::input::js_trim;
use regex::Regex;

use crate::js;
use crate::read::{hex6, PAPERS};

const MIME: &str = "application/vnd.oasis.opendocument.spreadsheet";

fn re(p: &str) -> Regex {
    Regex::new(p).unwrap_or_else(|e| unreachable!("{e}"))
}

// ---------------------------------------------------------------- JavaScript values

/// `String(v)`.
fn jstr(j: &J) -> String {
    match j {
        J::Null => "null".into(),
        J::Bool(b) => (if *b { "true" } else { "false" }).into(),
        J::Num(n) => js::num_str(*n),
        J::Str(s) => s.clone(),
        J::Arr(a) => a.iter().map(|x| if matches!(x, J::Null) { String::new() } else { jstr(x) }).collect::<Vec<_>>().join(","),
        J::Obj(_) => "[object Object]".into(),
    }
}

/// `Number(v)` (`None`: `undefined`).
fn jnum(j: Option<&J>) -> f64 {
    match j {
        None | Some(J::Obj(_)) => f64::NAN,
        Some(J::Null) => 0.0,
        Some(J::Bool(b)) => f64::from(u8::from(*b)),
        Some(J::Num(n)) => *n,
        Some(J::Str(s)) => js::number(s),
        Some(J::Arr(a)) => match a.len() {
            0 => 0.0,
            1 => js::number(&jstr(&a[0])),
            _ => f64::NAN,
        },
    }
}

fn truthy(j: Option<&J>) -> bool {
    j.is_some_and(J::truthy)
}

/// `Math.max(a, b)` (NaN wins).
fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.max(b)
    }
}

/// `Math.min(a, b)` (NaN wins).
fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.min(b)
    }
}

/// A style's property.
fn sp<'s>(s: &'s [(String, J)], k: &str) -> Option<&'s J> {
    s.iter().find(|(n, _)| n == k).map(|(_, v)| v)
}

// ---------------------------------------------------------------- XML text

fn invalid(c: char) -> bool {
    matches!(c, '\u{0}'..='\u{8}' | '\u{B}' | '\u{C}' | '\u{E}'..='\u{1F}' | '\u{FFFE}' | '\u{FFFF}')
}

/// `escX`: characters XML can't hold dropped, `& < >` escaped.
fn esc_x(s: &str) -> String {
    let mut o = String::with_capacity(s.len() + 8);
    push_x(&mut o, s);
    o
}

fn push_x(o: &mut String, s: &str) {
    for c in s.chars() {
        match c {
            '&' => o.push_str("&amp;"),
            '<' => o.push_str("&lt;"),
            '>' => o.push_str("&gt;"),
            c if invalid(c) => {}
            c => o.push(c),
        }
    }
}

/// `escA`: [`esc_x`] for an attribute value.
fn esc_a(s: &str) -> String {
    let mut o = String::with_capacity(s.len() + 8);
    for c in s.chars() {
        match c {
            '&' => o.push_str("&amp;"),
            '<' => o.push_str("&lt;"),
            '>' => o.push_str("&gt;"),
            '"' => o.push_str("&quot;"),
            '\n' => o.push_str("&#10;"),
            '\r' => o.push_str("&#13;"),
            '\t' => o.push_str("&#9;"),
            c if invalid(c) => {}
            c => o.push(c),
        }
    }
    o
}

/// `paraXml`: one line as paragraph content (runs of spaces -> `text:s`, tabs -> `text:tab`).
fn para_xml(o: &mut String, line: &str) {
    let s: std::borrow::Cow<'_, str> =
        if line.chars().any(invalid) { std::borrow::Cow::Owned(line.chars().filter(|&c| !invalid(c)).collect()) } else { std::borrow::Cow::Borrowed(line) };
    let b = s.as_bytes();
    let n = b.len();
    let mut i = 0;
    while i < n {
        let ch = b[i];
        if ch == b'\t' {
            o.push_str("<text:tab/>");
            i += 1;
            continue;
        }
        if ch == b' ' && (i == 0 || b.get(i + 1) == Some(&b' ') || i == n - 1) {
            let mut j = i;
            while j < n && b[j] == b' ' {
                j += 1;
            }
            let mut cnt = j - i;
            if i > 0 && cnt > 1 {
                o.push(' ');
                cnt -= 1;
            }
            if cnt == 1 {
                o.push_str("<text:s/>");
            } else if cnt > 1 {
                let _ = write!(o, "<text:s text:c=\"{cnt}\"/>");
            }
            i = j;
            continue;
        }
        let mut j = i;
        while j < n && b[j] != b'\t' && !(b[j] == b' ' && (b.get(j + 1) == Some(&b' ') || j == n - 1)) {
            j += 1;
        }
        push_x(o, &s[i..j]);
        i = j;
    }
}

/// `parasXml`: text as paragraphs, one per line.
fn paras_xml(o: &mut String, text: &str) {
    let b = text.as_bytes();
    let mut start = 0;
    let mut i = 0;
    loop {
        let end = i >= b.len();
        if end || b[i] == b'\r' || b[i] == b'\n' {
            o.push_str("<text:p>");
            para_xml(o, &text[start..i.min(b.len())]);
            o.push_str("</text:p>");
            if end {
                break;
            }
            i += if b[i] == b'\r' && b.get(i + 1) == Some(&b'\n') { 2 } else { 1 };
            start = i;
        } else {
            i += 1;
        }
    }
}

const NS: &str = concat!(
    "xmlns:office=\"urn:oasis:names:tc:opendocument:xmlns:office:1.0\" xmlns:style=\"urn:oasis:names:tc:opendocument:xmlns:style:1.0\" ",
    "xmlns:text=\"urn:oasis:names:tc:opendocument:xmlns:text:1.0\" xmlns:table=\"urn:oasis:names:tc:opendocument:xmlns:table:1.0\" ",
    "xmlns:draw=\"urn:oasis:names:tc:opendocument:xmlns:drawing:1.0\" xmlns:fo=\"urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0\" ",
    "xmlns:xlink=\"http://www.w3.org/1999/xlink\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" xmlns:meta=\"urn:oasis:names:tc:opendocument:xmlns:meta:1.0\" ",
    "xmlns:number=\"urn:oasis:names:tc:opendocument:xmlns:datastyle:1.0\" xmlns:svg=\"urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0\" ",
    "xmlns:of=\"urn:oasis:names:tc:opendocument:xmlns:of:1.2\" xmlns:tableooo=\"http://openoffice.org/2009/table\" ",
    "xmlns:config=\"urn:oasis:names:tc:opendocument:xmlns:config:1.0\" xmlns:ooo=\"http://openoffice.org/2004/office\""
);
const HEAD: &str = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n";

/// `inStr`: inches, at most four decimals.
fn in_str(v: f64) -> String {
    js::num_str(js::round(v * 10000.0) / 10000.0) + "in"
}

// ---------------------------------------------------------------- dates

/// `serialToIso`: `None` for day 0 and Excel's 1900-02-29.
fn serial_to_iso(v: f64) -> Option<String> {
    let p = serial_to_date(v)?;
    if p.d == 0 || (p.y == 1900 && p.m == 2 && p.d == 29) {
        return None;
    }
    let mut s = format!("{:04}-{:02}-{:02}", p.y, p.m, p.d);
    if v % 1.0 != 0.0 {
        let _ = write!(s, "T{:02}:{:02}:{:02}", p.h, p.mi, p.s);
        if p.ms != 0 {
            let _ = write!(s, ".{:03}", p.ms);
        }
    }
    Some(s)
}

/// `fractionToDuration`: a day fraction as `PThhHmmMss.sssS`.
fn fraction_to_duration(v: f64) -> String {
    let neg = v < 0.0;
    let mut secs = js::round(v.abs() * 86400.0 * 1000.0) / 1000.0;
    let h = (secs / 3600.0).floor();
    secs -= h * 3600.0;
    let mi = (secs / 60.0).floor();
    secs = js::round((secs - mi * 60.0) * 1000.0) / 1000.0;
    let pad = |x: f64| {
        let s = js::num_str(x);
        if s.len() < 2 {
            format!("0{s}")
        } else {
            s
        }
    };
    format!("{}PT{}H{}M{}{}S", if neg { "-" } else { "" }, pad(h), pad(mi), if secs < 10.0 { "0" } else { "" }, js::num_str(secs))
}

/// The time now, as meta.xml records it (`2024-05-01T12:30:00`, UTC).
pub fn now_iso() -> String {
    let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
    let (days, rem) = (t / 86400, t % 86400);
    // civil date from days since 1970-01-01 (Howard Hinnant)
    let z = i64::try_from(days).unwrap_or(0) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}", rem / 3600, rem % 3600 / 60, rem % 60)
}

// ---------------------------------------------------------------- formulas

/// `ofSheet`: a sheet name as OpenFormula writes it.
fn of_sheet(name: &str) -> String {
    let mut cs = name.chars();
    let plain = cs.next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_') && cs.all(|c| c.is_ascii_alphanumeric() || c == '_');
    if plain {
        name.to_string()
    } else {
        format!("'{}'", name.replace('\'', "''"))
    }
}

fn col(c: i64) -> String {
    col_to_name(u32::try_from(c.max(0)).unwrap_or(u32::MAX))
}

/// `ofRef` without its brackets.
fn of_ref_inner(r: &Ref) -> String {
    let sh = match r.sheet.as_deref() {
        Some(s) if !s.is_empty() => format!("${}", of_sheet(s)),
        _ => String::new(),
    };
    let ca = |b: bool| if b { "$" } else { "" };
    let a = r.abs;
    match r.kind {
        RefKind::Cols => format!("{sh}.{}{}:{sh}.{}{}", ca(a[1]), col(r.c1), ca(a[3]), col(r.c2)),
        RefKind::Rows => format!("{sh}.{}{}:{sh}.{}{}", ca(a[0]), r.r1 + 1, ca(a[2]), r.r2 + 1),
        RefKind::Cell => format!("{sh}.{}{}{}{}", ca(a[1]), col(r.c1), ca(a[0]), r.r1 + 1),
        RefKind::Range => {
            format!("{sh}.{}{}{}{}:{sh}.{}{}{}{}", ca(a[1]), col(r.c1), ca(a[0]), r.r1 + 1, ca(a[3]), col(r.c2), ca(a[2]), r.r2 + 1)
        }
    }
}

/// `ofString`: a formula tree as OpenFormula (`Err`: what can't be written).
fn of_string(n: &Node, o: &mut String) -> Result<(), String> {
    match n {
        Node::Num(v) => o.push_str(&formula::parse::num_to_string(*v)),
        Node::Str(s) => {
            o.push('"');
            o.push_str(&s.replace('"', "\"\""));
            o.push('"');
        }
        Node::Bool(b) => o.push_str(if *b { "TRUE()" } else { "FALSE()" }),
        Node::Err(e) => o.push_str(e),
        Node::Missing => {}
        Node::Ref(r) => {
            o.push('[');
            o.push_str(&of_ref_inner(r));
            o.push(']');
        }
        Node::RefErr(sheet) => {
            o.push('[');
            if let Some(s) = sheet.as_deref().filter(|s| !s.is_empty()) {
                o.push('$');
                o.push_str(&of_sheet(s));
            }
            o.push_str(".#REF!]");
        }
        Node::Name(name, _) => o.push_str(name),
        Node::Fn(name, args) => {
            if let (true, [Node::Ref(r)]) = (name == "ANCHORARRAY", args.as_slice()) {
                o.push('[');
                o.push_str(&of_ref_inner(r));
                o.push(']');
                return Ok(());
            }
            o.push_str(name);
            o.push('(');
            for (i, a) in args.iter().enumerate() {
                if i > 0 {
                    o.push(';');
                }
                of_string(a, o)?;
            }
            o.push(')');
        }
        Node::Bin(op, a, b) => {
            of_string(a, o)?;
            o.push_str(op);
            of_string(b, o)?;
        }
        Node::Un(op, a) => {
            o.push_str(op);
            of_string(a, o)?;
        }
        Node::Pct(a) => {
            of_string(a, o)?;
            o.push('%');
        }
        Node::Paren(a) => {
            o.push('(');
            of_string(a, o)?;
            o.push(')');
        }
        Node::Arr(rows) => {
            o.push('{');
            for (i, r) in rows.iter().enumerate() {
                if i > 0 {
                    o.push('|');
                }
                for (j, x) in r.iter().enumerate() {
                    if j > 0 {
                        o.push(';');
                    }
                    of_string(x, o)?;
                }
            }
            o.push('}');
        }
        Node::SRef(_) => return Err("Structured references cannot be written to ODS".into()),
    }
    Ok(())
}

/// `toOpenFormula` of our formula text: `of:=...`.
///
/// # Errors
/// A formula that doesn't parse or can't be written (the page writes the cell's value only).
pub fn to_open_formula(f: &str) -> Result<String, String> {
    let ast = formula::parse::parse(f).map_err(|e| e.0)?;
    let mut o = String::from("of:=");
    of_string(&ast, &mut o)?;
    Ok(o)
}

// ---------------------------------------------------------------- number formats

/// `splitSections`: a format code's `;`-separated sections.
fn split_sections(nf: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut q = false;
    let mut it = nf.chars().peekable();
    while let Some(ch) = it.next() {
        if ch == '"' {
            q = !q;
        }
        if ch == '\\' && !q {
            cur.push(ch);
            if let Some(n) = it.next() {
                cur.push(n);
            }
            continue;
        }
        if ch == ';' && !q {
            out.push(std::mem::take(&mut cur));
            continue;
        }
        cur.push(ch);
    }
    out.push(cur);
    out
}

struct Currency {
    sym: &'static str,
    code: &'static str,
    lang: &'static str,
    country: &'static str,
}

const CURRENCIES: [(&str, &str, &str, &str); 5] =
    [("$", "USD", "en", "US"), ("€", "EUR", "de", "DE"), ("£", "GBP", "en", "GB"), ("¥", "JPY", "ja", "JP"), ("₹", "INR", "hi", "IN")];

/// `currencyOf`: the currency a format section shows.
fn currency_of(sec: &str) -> Option<Currency> {
    static BR: LazyLock<Regex> = LazyLock::new(|| re(r"\[\$([^\]-]*)[^\]]*\]"));
    static QT: LazyLock<Regex> = LazyLock::new(|| re(r#""([^"]*)""#));
    let s = BR.replace_all(sec, "${1}");
    let s = QT.replace_all(&s, "${1}");
    CURRENCIES.iter().find(|c| s.contains(c.0)).map(|&(sym, code, lang, country)| Currency { sym, code, lang, country })
}

#[derive(Debug)]
enum Tok {
    V(String),
    Lit(String),
}

fn is_lt(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// `tokenizeNf`: one format section as code runs and literal text.
fn tokenize_nf(sec: &str) -> Vec<Tok> {
    let s: Vec<char> = sec.chars().collect();
    let n = s.len();
    let mut toks: Vec<Tok> = Vec::new();
    let push_lit = |toks: &mut Vec<Tok>, t: &str| {
        if let Some(Tok::Lit(l)) = toks.last_mut() {
            l.push_str(t);
        } else {
            toks.push(Tok::Lit(t.to_string()));
        }
    };
    let find = |from: usize, ch: char| (from..n).find(|&k| s[k] == ch);
    let slice = |a: usize, b: usize| s[a.min(n)..b.min(n)].iter().collect::<String>();
    let mut i = 0;
    while i < n {
        let ch = s[i];
        if ch == '"' {
            let e = find(i + 1, '"');
            push_lit(&mut toks, &slice(i + 1, e.unwrap_or(n)));
            i = e.map_or(n, |e| e + 1);
            continue;
        }
        if ch == '\\' {
            push_lit(&mut toks, &s.get(i + 1).map(char::to_string).unwrap_or_default());
            i += 2;
            continue;
        }
        if ch == '[' {
            let e = find(i, ']');
            let inner = slice(i + 1, e.unwrap_or(n));
            let same = |c: char| !inner.is_empty() && inner.chars().all(|x| x.eq_ignore_ascii_case(&c));
            if same('h') || same('m') || same('s') {
                toks.push(Tok::V(format!("[{inner}]")));
            } else if let Some(rest) = inner.strip_prefix('$') {
                // .replace(/-.*$/, ''): from the first '-' after which no line ends
                let cut = rest.char_indices().find(|&(k, c)| c == '-' && !rest[k..].chars().any(is_lt)).map(|(k, _)| k);
                push_lit(&mut toks, &rest[..cut.unwrap_or(rest.len())]);
            }
            i = e.map_or(n, |e| e + 1);
            continue;
        }
        let rest_lo: String = s[i..n.min(i + 5)].iter().collect::<String>().to_ascii_lowercase();
        let ap = if rest_lo.starts_with("am/pm") {
            5
        } else if rest_lo.starts_with("a/p") {
            3
        } else {
            0
        };
        if ap > 0 {
            toks.push(Tok::V(slice(i, i + ap)));
            i += ap;
            continue;
        }
        if matches!(ch.to_ascii_lowercase(), 'y' | 'm' | 'd' | 'h' | 's') && ch.is_ascii() {
            let mut j = i;
            while j < n && s[j].eq_ignore_ascii_case(&ch) {
                j += 1;
            }
            let mut v = slice(i, j);
            if ch.eq_ignore_ascii_case(&'s') && s.get(j) == Some(&'.') && s.get(j + 1) == Some(&'0') {
                let mut k = j + 1;
                while k < n && s[k] == '0' {
                    k += 1;
                }
                v.push_str(&slice(j, k));
                j = k;
            }
            toks.push(Tok::V(v));
            i = j;
            continue;
        }
        let digit = |c: Option<&char>| matches!(c, Some('0' | '#' | '?'));
        let after_digit = digit(i.checked_sub(1).and_then(|p| s.get(p)));
        if matches!(ch, '0' | '#' | '?' | ',' | '.' | '%') || (matches!(ch, 'E' | '+') && after_digit) {
            let mut j = i;
            while j < n && matches!(s[j], '0' | '#' | '?' | ',' | '.' | '%' | 'E' | '+' | '-' | '/') {
                if s[j] == '-' && !(j > 0 && matches!(s[j - 1], 'E' | 'e')) {
                    break;
                }
                j += 1;
            }
            toks.push(Tok::V(slice(i, j)));
            i = j;
            continue;
        }
        if ch == '_' || ch == '*' {
            i += 2;
            continue;
        }
        if ch == '@' {
            toks.push(Tok::V("@".into()));
            i += 1;
            continue;
        }
        push_lit(&mut toks, &ch.to_string());
        i += 1;
    }
    toks
}

struct DataStyle {
    name: String,
    code: Option<&'static str>,
}

/// `nfToDataStyle`: a format code as an ODS data style -> (kind, currency code, xml).
#[must_use]
pub fn nf_to_data_style(nf: &str, name: &str) -> (&'static str, Option<&'static str>, String) {
    static QB: LazyLock<Regex> = LazyLock::new(|| re(r#""[^"]*"|\\[^\n\r\u{2028}\u{2029}]"#));
    static BR: LazyLock<Regex> = LazyLock::new(|| re(r"\[[^\]]*\]"));
    static DY: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)[dy]|m{3,}"));
    static NONNUM: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)[^#0?,.E+\-%/ ]"));
    static M: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^([#0?,]*0?)(\.([0#?]+))?(E[+-]0+)?"));
    static FR: LazyLock<Regex> = LazyLock::new(|| re(r"\?/[?0-9]"));
    static FM: LazyLock<Regex> = LazyLock::new(|| re(r"(\?+)/(\?+|[0-9]+)"));
    static H2: LazyLock<Regex> = LazyLock::new(|| re(r"^\[?h+\]?$"));
    static S2: LazyLock<Regex> = LazyLock::new(|| re(r"^\[?s+\]?(\.0+)?$"));
    let secs = split_sections(nf);
    let sec = secs[0].as_str();
    let clean = QB.replace_all(sec, "");
    let clean = BR.replace_all(&clean, "").into_owned();
    let lits = |t: &str| format!("<number:text>{}</number:text>", esc_x(t));
    if is_date_code(sec) {
        let kind = if DY.is_match(&clean) { "date-style" } else { "time-style" };
        let mut x = String::new();
        let toks = tokenize_nf(sec);
        for (i, t) in toks.iter().enumerate() {
            let v = match t {
                Tok::Lit(l) => {
                    x.push_str(&lits(l));
                    continue;
                }
                Tok::V(v) => v,
            };
            let lo = v.to_lowercase();
            let all = |c: char| !lo.is_empty() && lo.chars().all(|x| x == c);
            if all('y') {
                x.push_str(if lo.len() > 2 { "<number:year number:style=\"long\"/>" } else { "<number:year/>" });
            } else if all('d') {
                x.push_str(match lo.len() {
                    0..=1 => "<number:day/>",
                    2 => "<number:day number:style=\"long\"/>",
                    3 => "<number:day-of-week/>",
                    _ => "<number:day-of-week number:style=\"long\"/>",
                });
            } else if H2.is_match(&lo) {
                x.push_str(if lo.replace(['[', ']'], "").len() == 2 { "<number:hours number:style=\"long\"/>" } else { "<number:hours/>" });
            } else if S2.is_match(&lo) {
                let dp = lo.find('.').map_or(0, |p| lo[p + 1..].chars().take_while(|&c| c == '0').count());
                let head = lo.find('.').map_or(lo.as_str(), |p| &lo[..p]);
                x.push_str("<number:seconds");
                if head.len() == 2 {
                    x.push_str(" number:style=\"long\"");
                }
                if dp > 0 {
                    let _ = write!(x, " number:decimal-places=\"{dp}\"");
                }
                x.push_str("/>");
            } else if all('m') {
                // minutes when next to h / s
                let mut is_min = false;
                if let Some(Tok::V(p)) = toks[..i].iter().rev().find(|t| matches!(t, Tok::V(_))) {
                    let p = p.to_ascii_lowercase();
                    is_min = p.starts_with('h') || p.starts_with("[h");
                }
                if !is_min {
                    if let Some(Tok::V(p)) = toks[i + 1..].iter().find(|t| matches!(t, Tok::V(_))) {
                        let p = p.to_ascii_lowercase();
                        is_min = p.starts_with('s') || p.starts_with("[s");
                    }
                }
                if is_min && lo.len() <= 2 {
                    x.push_str(if lo.len() == 2 { "<number:minutes number:style=\"long\"/>" } else { "<number:minutes/>" });
                } else {
                    x.push_str("<number:month");
                    if lo.len() >= 3 {
                        x.push_str(" number:textual=\"true\"");
                    }
                    if lo.len() == 2 || lo.len() >= 4 {
                        x.push_str(" number:style=\"long\"");
                    }
                    x.push_str("/>");
                }
            } else if lo == "am/pm" || lo == "a/p" {
                x.push_str("<number:am-pm/>");
            } else {
                x.push_str(&lits(v));
            }
        }
        let trunc = if sec.to_ascii_lowercase().contains("[h") { " number:truncate-on-overflow=\"false\"" } else { "" };
        return (kind, None, format!("<number:{kind} style:name=\"{name}\"{trunc}>{x}</number:{kind}>"));
    }
    if clean.contains('@') {
        return ("text-style", None, format!("<number:text-style style:name=\"{name}\"><number:text-content/></number:text-style>"));
    }
    let reduced = NONNUM.replace_all(&clean, " ");
    let part = js_trim(&reduced).split(' ').filter(|p| !p.is_empty()).find(|p| p.contains(['0', '#', '?'])).unwrap_or("0").to_string();
    let m = M.captures(&part);
    let g = |k: usize| m.as_ref().and_then(|m| m.get(k)).map_or("", |x| x.as_str());
    let int_part = if g(1).is_empty() { "0" } else { g(1) };
    let dp = g(3).len();
    let min_dp = g(3).matches('0').count();
    let grp = int_part.contains(',');
    let min_int = u8::from(int_part.contains('0'));
    let num_el = if FR.is_match(&clean) {
        let fm = FM.captures(&clean);
        let f = |k: usize| fm.as_ref().and_then(|m| m.get(k)).map_or("", |x| x.as_str());
        let den = f(2);
        let tail = if den.bytes().all(|c| c.is_ascii_digit()) && !den.is_empty() {
            format!("number:denominator-value=\"{den}\"")
        } else {
            format!("number:min-denominator-digits=\"{}\"", den.len())
        };
        format!("<number:fraction number:min-integer-digits=\"0\" number:min-numerator-digits=\"{}\" {tail}/>", f(1).len())
    } else if !g(4).is_empty() {
        format!(
            "<number:scientific-number number:decimal-places=\"{dp}\" number:min-integer-digits=\"1\" number:min-exponent-digits=\"{}\"/>",
            g(4).len() - 2
        )
    } else {
        let mut e = format!("<number:number number:decimal-places=\"{dp}\"");
        if min_dp != dp {
            let _ = write!(e, " number:min-decimal-places=\"{min_dp}\"");
        }
        let _ = write!(e, " number:min-integer-digits=\"{min_int}\"");
        if grp {
            e.push_str(" number:grouping=\"true\"");
        }
        e.push_str("/>");
        e
    };
    let cur = currency_of(sec);
    // literal prefix / suffix text
    let (mut pre, mut post) = (String::new(), String::new());
    let (mut any_pre, mut any_post) = (false, false);
    let mut seen_num = false;
    for t in tokenize_nf(sec) {
        match t {
            Tok::V(v) => {
                if v.contains(['0', '#', '?']) {
                    seen_num = true;
                }
            }
            Tok::Lit(l) => {
                if cur.as_ref().is_some_and(|c| l.contains(c.sym)) {
                    continue;
                }
                if seen_num {
                    post.push_str(&l);
                    any_post = true;
                } else {
                    pre.push_str(&l);
                    any_pre = true;
                }
            }
        }
    }
    let pre_x = if any_pre { lits(&pre) } else { String::new() };
    let post_x = if any_post { lits(&post) } else { String::new() };
    if clean.contains('%') {
        return (
            "percentage-style",
            None,
            format!("<number:percentage-style style:name=\"{name}\">{pre_x}{num_el}<number:text>%</number:text></number:percentage-style>"),
        );
    }
    if let Some(c) = cur {
        let sym = format!("<number:currency-symbol number:language=\"{}\" number:country=\"{}\">{}</number:currency-symbol>", c.lang, c.country, esc_x(c.sym));
        let at = sec.find(c.sym);
        let first_digit = sec.find(['0', '#', '?']);
        // indexOf(sym) < search(/[0#?]/), -1 when missing
        let before = match (at, first_digit) {
            (_, None) => false,
            (None, Some(_)) => true,
            (Some(a), Some(d)) => a < d,
        };
        let xml = format!(
            "<number:currency-style style:name=\"{name}\">{}{pre_x}{num_el}{post_x}{}</number:currency-style>",
            if before { sym.as_str() } else { "" },
            if before { String::new() } else { format!("<number:text> </number:text>{sym}") }
        );
        return ("currency-style", Some(c.code), xml);
    }
    ("number-style", None, format!("<number:number-style style:name=\"{name}\">{pre_x}{num_el}{post_x}</number:number-style>"))
}

/// `nfHasDate`.
fn nf_has_date(nf: &str) -> bool {
    static X: LazyLock<Regex> = LazyLock::new(|| re(r#""[^"]*"|\\[^\n\r\u{2028}\u{2029}]|\[[^\]]*\]"#));
    static DY: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)[dy]|m{3,}"));
    DY.is_match(&X.replace_all(nf, ""))
}

/// `nfKind`: the value type a number in this format is written as.
fn nf_kind(nf: Option<&str>) -> &'static str {
    static QB: LazyLock<Regex> = LazyLock::new(|| re(r#""[^"]*"|\\[^\n\r\u{2028}\u{2029}]"#));
    let Some(nf) = nf.filter(|s| !s.is_empty()) else { return "float" };
    if is_date_code(nf) {
        return if nf_has_date(nf) { "date" } else { "time" };
    }
    let first = split_sections(nf).swap_remove(0);
    if QB.replace_all(&first, "").contains('%') {
        return "percentage";
    }
    if currency_of(&first).is_some() {
        return "currency";
    }
    "float"
}

/// `borderSpec`.
fn border_spec(b: &J) -> String {
    let s = b.get("s").and_then(J::str).unwrap_or("");
    let w = match s {
        "thick" => "2.5pt",
        "medium" => "1.75pt",
        "double" => "2.01pt",
        "hair" => "0.5pt",
        _ => "0.74pt",
    };
    let kind = match s {
        "double" => "double",
        "dashed" => "dashed",
        "dotted" | "hair" => "dotted",
        _ => "solid",
    };
    let c = b.get("c").and_then(J::str).filter(|c| hex6(c)).unwrap_or("#000000");
    format!("{w} {kind} {c}")
}

fn js_ws(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\u{B}' | '\u{C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}' | '\u{FEFF}')
}

// ---------------------------------------------------------------- the writer

#[derive(Default)]
struct Writer {
    /// Style -> the number of its `ce` name.
    cell_styles: HashMap<StyleId, usize>,
    /// Style (`None`: no style) -> its number format and the value type numbers are written as.
    kinds: HashMap<Option<StyleId>, (Option<std::rc::Rc<str>>, &'static str)>,
    /// Buffers for one cell's attributes and content.
    abuf: String,
    ibuf: String,
    cell_style_xml: String,
    data_styles: HashMap<String, Option<DataStyle>>,
    data_xml: String,
    col_styles: HashMap<String, usize>,
    col_xml: String,
    row_styles: HashMap<String, usize>,
    row_xml: String,
}

impl Writer {
    fn data_style(&mut self, nf: Option<&J>) -> Option<&DataStyle> {
        let nf = nf.filter(|j| j.truthy())?;
        if nf.str() == Some("General") {
            return None;
        }
        let k = match nf {
            J::Str(s) => s.clone(),
            other => format!("\u{0}{}", jstr(other)),
        };
        if !self.data_styles.contains_key(&k) {
            let name = format!("N{}", self.data_styles.len() + 1);
            // (a format code that isn't text throws in the page: no data style)
            let d = nf.str().map(|s| {
                let (_, code, xml) = nf_to_data_style(s, &name);
                self.data_xml.push_str(&xml);
                DataStyle { name: name.clone(), code }
            });
            self.data_styles.insert(k.clone(), d);
        }
        self.data_styles[&k].as_ref()
    }

    /// `cellStyle`: the number of the style's `ce` name (made on first use).
    fn cell_style(&mut self, book: &Book, id: Option<StyleId>) -> Option<usize> {
        let id = id?;
        if let Some(n) = self.cell_styles.get(&id) {
            return Some(*n);
        }
        let num = self.cell_styles.len() + 1;
        let nm = format!("ce{num}");
        self.cell_styles.insert(id, num);
        let s = &book.styles[id];
        let ds = self.data_style(sp(s, "nf")).map(|d| d.name.clone());
        let x = &mut self.cell_style_xml;
        let _ = write!(x, "<style:style style:name=\"{nm}\" style:family=\"table-cell\" style:parent-style-name=\"Default\"");
        if let Some(d) = ds {
            let _ = write!(x, " style:data-style-name=\"{d}\"");
        }
        x.push('>');
        let hexp = |k: &str| sp(s, k).and_then(J::str).filter(|c| hex6(c));
        let mut cp = String::new();
        if let Some(f) = hexp("fill") {
            let _ = write!(cp, " fo:background-color=\"{f}\"");
        }
        for (k, a) in [("bl", "fo:border-left"), ("br", "fo:border-right"), ("bt", "fo:border-top"), ("bb", "fo:border-bottom")] {
            if let Some(b) = sp(s, k).filter(|b| b.truthy() && truthy(b.get("s"))) {
                let _ = write!(cp, " {a}=\"{}\"", border_spec(b));
            }
        }
        if truthy(sp(s, "va")) {
            let va = match sp(s, "va").and_then(J::str) {
                Some("top") => "top",
                Some("bottom") => "bottom",
                _ => "middle",
            };
            let _ = write!(cp, " style:vertical-align=\"{va}\"");
        }
        if truthy(sp(s, "wrap")) {
            cp.push_str(" fo:wrap-option=\"wrap\"");
        }
        if let Some(rot) = sp(s, "rot").filter(|r| r.truthy() && r.num() != Some(255.0)) {
            let r = (js::round(jnum(Some(rot))) + 360.0) % 360.0;
            let _ = write!(cp, " style:rotation-angle=\"{}\"", js::num_str(r));
        }
        let ha = sp(s, "ha").filter(|h| h.truthy());
        if ha.is_some() {
            cp.push_str(" style:text-align-source=\"fix\" style:repeat-content=\"false\"");
        }
        if !cp.is_empty() {
            let _ = write!(x, "<style:table-cell-properties{cp}/>");
        }
        let mut pp = String::new();
        if let Some(h) = ha {
            let a = match h.str() {
                Some("center" | "middle") => "center",
                Some("right") => "end",
                Some("justify") => "justify",
                _ => "start",
            };
            let _ = write!(pp, " fo:text-align=\"{a}\"");
        }
        if let Some(ind) = sp(s, "ind").filter(|i| i.truthy()) {
            let _ = write!(pp, " fo:margin-left=\"{}pt\"", js::num_str(js::round(jnum(Some(ind)) * 9.0 * 100.0) / 100.0));
        }
        if !pp.is_empty() {
            let _ = write!(x, "<style:paragraph-properties{pp}/>");
        }
        let mut tp = String::new();
        if truthy(sp(s, "b")) {
            tp.push_str(" fo:font-weight=\"bold\" style:font-weight-asian=\"bold\" style:font-weight-complex=\"bold\"");
        }
        if truthy(sp(s, "i")) {
            tp.push_str(" fo:font-style=\"italic\" style:font-style-asian=\"italic\" style:font-style-complex=\"italic\"");
        }
        if let Some(u) = sp(s, "u").filter(|u| u.truthy()) {
            tp.push_str(" style:text-underline-style=\"solid\" style:text-underline-width=\"auto\" style:text-underline-color=\"font-color\"");
            if u.str() == Some("double") {
                tp.push_str(" style:text-underline-type=\"double\"");
            }
        }
        if truthy(sp(s, "st")) {
            tp.push_str(" style:text-line-through-style=\"solid\"");
        }
        if let Some(c) = hexp("color") {
            let _ = write!(tp, " fo:color=\"{c}\"");
        }
        if let Some(sz) = sp(s, "sz").filter(|z| z.truthy()) {
            let z = jstr(sz);
            let _ = write!(tp, " fo:font-size=\"{z}pt\" style:font-size-asian=\"{z}pt\" style:font-size-complex=\"{z}pt\"");
        }
        if let Some(f) = sp(s, "font").filter(|f| f.truthy()) {
            let f = jstr(f);
            let v = if f.chars().any(js_ws) { format!("'{f}'") } else { f };
            let _ = write!(tp, " fo:font-family=\"{}\"", esc_a(&v));
        }
        if !tp.is_empty() {
            let _ = write!(x, "<style:text-properties{tp}/>");
        }
        x.push_str("</style:style>");
        Some(num)
    }

    /// The style's number format and `nfKind` of it.
    fn kind(&mut self, book: &Book, st: Option<StyleId>) -> &(Option<std::rc::Rc<str>>, &'static str) {
        self.kinds.entry(st).or_insert_with(|| {
            let nf = st.and_then(|id| sp(&book.styles[id], "nf")).and_then(J::str);
            (nf.map(std::rc::Rc::from), nf_kind(nf))
        })
    }

    fn col_style(&mut self, px: f64, brk: bool) -> usize {
        let k = format!("{}{}", if brk { "b" } else { "n" }, js::num_str(px));
        if let Some(n) = self.col_styles.get(&k) {
            return *n;
        }
        let num = self.col_styles.len() + 1;
        let nm = format!("co{num}");
        self.col_styles.insert(k, num);
        let _ = write!(
            self.col_xml,
            "<style:style style:name=\"{nm}\" style:family=\"table-column\"><style:table-column-properties fo:break-before=\"{}\" style:column-width=\"{}\"/></style:style>",
            if brk { "page" } else { "auto" },
            in_str(px / 96.0)
        );
        num
    }

    fn row_style(&mut self, px: f64, custom: bool, brk: bool) -> usize {
        let k = format!("{}|{}|{}", js::num_str(px), u8::from(custom), u8::from(brk));
        if let Some(n) = self.row_styles.get(&k) {
            return *n;
        }
        let num = self.row_styles.len() + 1;
        let nm = format!("ro{num}");
        self.row_styles.insert(k, num);
        let _ = write!(
            self.row_xml,
            "<style:style style:name=\"{nm}\" style:family=\"table-row\"><style:table-row-properties style:row-height=\"{}\" fo:break-before=\"{}\" style:use-optimal-row-height=\"{}\"/></style:style>",
            in_str(px / 96.0),
            if brk { "page" } else { "auto" },
            if custom { "false" } else { "true" }
        );
        num
    }

    #[allow(clippy::too_many_arguments)]
    fn cell_xml(&mut self, o: &mut String, book: &Book, sh: &Sheet, k: Key, covered: bool, merge: Option<&Rect>, values: Option<&io_native::book::KeyMap<Option<Value>>>) {
        let tag = if covered { "table:covered-table-cell" } else { "table:table-cell" };
        let mut a = std::mem::take(&mut self.abuf);
        a.clear();
        if let (Some(m), false) = (merge, covered) {
            let _ = write!(
                a,
                " table:number-columns-spanned=\"{}\" table:number-rows-spanned=\"{}\"",
                js::num_str(m.c2 - m.c1 + 1.0),
                js::num_str(m.r2 - m.r1 + 1.0)
            );
        }
        let Some(cell) = sh.cells.get(&k) else {
            let _ = write!(o, "<{tag}{a}/>");
            self.abuf = a;
            return;
        };
        let st = match cell.s {
            CellStyle::Id(id) => Some(id),
            _ => None,
        };
        if let Some(sn) = self.cell_style(book, st) {
            let _ = write!(a, " table:style-name=\"ce{sn}\"");
        }
        let mut inner = std::mem::take(&mut self.ibuf);
        inner.clear();
        let has_f = cell.f.as_deref().is_some_and(|f| !f.is_empty());
        let v: Option<&Value> = if has_f {
            // (not representable: the cached value only)
            if let Ok(f) = to_open_formula(cell.f.as_deref().unwrap_or("")) {
                let _ = write!(a, " table:formula=\"{}\"", esc_a(&f));
            }
            values.and_then(|m| m.get(&k)).and_then(Option::as_ref)
        } else {
            cell.v.as_ref()
        };
        match v {
            None => {}
            Some(Value::Num(x)) if x.is_finite() => {
                let x = *x;
                let (nf, kind0) = self.kind(book, st).clone();
                let nf = nf.as_deref();
                let mut kind = kind0;
                if kind == "date" {
                    match if x >= 1.0 { serial_to_iso(x) } else { None } {
                        Some(iso) => {
                            let _ = write!(a, " office:value-type=\"date\" office:date-value=\"{iso}\"");
                        }
                        None => kind = "float",
                    }
                } else if kind == "time" {
                    let _ = write!(a, " office:value-type=\"time\" office:time-value=\"{}\"", fraction_to_duration(x));
                }
                let num = formula::parse::num_to_string(x);
                match kind {
                    "currency" => {
                        let code = self.data_style(st.and_then(|id| sp(&book.styles[id], "nf"))).and_then(|d| d.code);
                        a.push_str(" office:value-type=\"currency\"");
                        if let Some(c) = code {
                            let _ = write!(a, " office:currency=\"{c}\"");
                        }
                        let _ = write!(a, " office:value=\"{num}\"");
                    }
                    "percentage" => {
                        let _ = write!(a, " office:value-type=\"percentage\" office:value=\"{num}\"");
                    }
                    "float" => {
                        let _ = write!(a, " office:value-type=\"float\" office:value=\"{num}\"");
                    }
                    _ => {}
                }
                let disp = format(FmtValue::Num(x), nf.unwrap_or("")).text;
                inner.push_str("<text:p>");
                para_xml(&mut inner, &disp);
                inner.push_str("</text:p>");
            }
            Some(Value::Bool(b)) => {
                let _ = write!(a, " office:value-type=\"boolean\" office:boolean-value=\"{b}\"");
                inner.push_str(if *b { "<text:p>TRUE</text:p>" } else { "<text:p>FALSE</text:p>" });
            }
            Some(Value::Err(code)) => {
                a.push_str(if has_f { " office:value-type=\"float\" office:value=\"0\"" } else { " office:value-type=\"string\"" });
                let _ = write!(inner, "<text:p>{}</text:p>", esc_x(code));
            }
            Some(Value::Num(x)) => {
                a.push_str(" office:value-type=\"string\"");
                paras_xml(&mut inner, &js::num_str(*x));
            }
            Some(Value::Str(s)) => {
                a.push_str(" office:value-type=\"string\"");
                paras_xml(&mut inner, s);
            }
        }
        if let Some(n) = cell.n.as_deref().filter(|n| !n.is_empty()) {
            let mut note = String::from("<office:annotation>");
            for l in n.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)) {
                note.push_str("<text:p>");
                para_xml(&mut note, l);
                note.push_str("</text:p>");
            }
            note.push_str("</office:annotation>");
            note.push_str(&inner);
            inner = note;
        }
        if inner.is_empty() {
            let _ = write!(o, "<{tag}{a}/>");
        } else {
            let _ = write!(o, "<{tag}{a}>{inner}</{tag}>");
        }
        self.abuf = a;
        self.ibuf = inner;
    }
}

/// `namedXml`: a defined name (`host`: the sheet a name without one refers to).
fn named_xml(d: &io_native::book::Name, host: &str) -> String {
    let ast = formula::parse::parse(&d.formula);
    if let Ok(Node::Ref(r)) = &ast {
        let sheet = r.sheet.clone().filter(|s| !s.is_empty()).unwrap_or_else(|| host.to_string());
        let r2 = Ref { sheet: Some(sheet.clone()), ..r.clone() };
        let range = of_ref_inner(&r2);
        let base = format!("${}.${}${}", of_sheet(&sheet), col(r.c1), r.r1 + 1);
        return format!(
            "<table:named-range table:name=\"{}\" table:base-cell-address=\"{}\" table:cell-range-address=\"{}\"/>",
            esc_a(&d.name),
            esc_a(&base),
            esc_a(&range)
        );
    }
    let Ok(ast) = ast else { return String::new() };
    let mut f = String::from("of:=");
    if of_string(&ast, &mut f).is_err() {
        return String::new();
    }
    format!(
        "<table:named-expression table:name=\"{}\" table:base-cell-address=\"${}.$A$1\" table:expression=\"{}\"/>",
        esc_a(&d.name),
        esc_a(&of_sheet(if host.is_empty() { "Sheet1" } else { host })),
        esc_a(&f)
    )
}

/// `hfXml`: header / footer text with its field codes.
fn hf_xml(o: &mut String, line: &str) {
    static CODE: LazyLock<Regex> = LazyLock::new(|| re(r"&\[(Page|Pages|Date|Time|File|Path|Tab)\]"));
    let mut last = 0;
    for m in CODE.find_iter(line) {
        para_xml(o, &line[last..m.start()]);
        o.push_str(match m.as_str() {
            "&[Page]" => "<text:page-number>1</text:page-number>",
            "&[Pages]" => "<text:page-count>1</text:page-count>",
            "&[Date]" => "<text:date/>",
            "&[Time]" => "<text:time/>",
            "&[File]" => "<text:file-name text:display=\"name-and-extension\"/>",
            "&[Path]" => "<text:file-name text:display=\"path\"/>",
            _ => "<text:sheet-name/>",
        });
        last = m.end();
    }
    para_xml(o, &line[last..]);
}

/// `writePageStyle`: a sheet's page setup as a page layout and master page.
fn write_page_style(ps: &J, master: &str, pl_name: &str, pl: &mut String, mx: &mut String) {
    let paper = ps.get("paper").and_then(J::str).and_then(|p| PAPERS.iter().find(|x| x.0 == p)).unwrap_or(&PAPERS[0]);
    let land = ps.get("orientation").and_then(J::str) == Some("landscape");
    let (w, h) = if land { (paper.2, paper.1) } else { (paper.1, paper.2) };
    let mut mg: Vec<(String, J)> =
        [("top", 0.75), ("bottom", 0.75), ("left", 0.7), ("right", 0.7), ("header", 0.3), ("footer", 0.3)].iter().map(|(k, v)| ((*k).to_string(), J::Num(*v))).collect();
    if let Some(J::Obj(m)) = ps.get("margins") {
        for (k, v) in m {
            if let Some(e) = mg.iter_mut().find(|(n, _)| n == k) {
                e.1 = v.clone();
            } else {
                mg.push((k.clone(), v.clone()));
            }
        }
    }
    let g = |k: &str| mg.iter().find(|(n, _)| n == k).map(|(_, v)| v);
    let side = |o: Option<&J>| o.is_some_and(|o| o.truthy() && (truthy(o.get("left")) || truthy(o.get("center")) || truthy(o.get("right"))));
    let has_h = side(ps.get("header"));
    let has_f = side(ps.get("footer"));
    let hh = js_max(0.1, jnum(g("top")) - jnum(g("header")));
    let fh = js_max(0.1, jnum(g("bottom")) - jnum(g("footer")));
    let mut p = format!(
        " fo:page-width=\"{}\" fo:page-height=\"{}\" style:print-orientation=\"{}\"",
        in_str(w),
        in_str(h),
        if land { "landscape" } else { "portrait" }
    );
    let _ = write!(
        p,
        " fo:margin-top=\"{}\" fo:margin-bottom=\"{}\" fo:margin-left=\"{}\" fo:margin-right=\"{}\"",
        in_str(jnum(if has_h { g("header") } else { g("top") })),
        in_str(jnum(if has_f { g("footer") } else { g("bottom") })),
        in_str(jnum(g("left"))),
        in_str(jnum(g("right")))
    );
    if truthy(ps.get("fitToPage")) {
        let one = J::Num(1.0);
        let fw = ps.get("fitWidth").unwrap_or(&one);
        let fhh = ps.get("fitHeight").unwrap_or(&one);
        if fw.truthy() || fhh.truthy() {
            let z = |j: &J| if j.truthy() { jstr(j) } else { "0".into() };
            let _ = write!(p, " style:scale-to-X=\"{}\" style:scale-to-Y=\"{}\"", z(fw), z(fhh));
        }
    } else if let Some(sc) = ps.get("scale").filter(|s| s.truthy() && s.num() != Some(100.0)) {
        let _ = write!(p, " style:scale-to=\"{}%\"", jstr(sc));
    }
    let mut pr = String::from("annotations charts drawings objects zero-values");
    if truthy(ps.get("gridlines")) {
        pr.push_str(" grid");
    }
    if truthy(ps.get("headings")) {
        pr.push_str(" headers");
    }
    let _ = write!(p, " style:print=\"{pr}\"");
    let (ch, cv) = (truthy(ps.get("centerH")), truthy(ps.get("centerV")));
    if ch || cv {
        let _ = write!(p, " style:table-centering=\"{}\"", if ch && cv { "both" } else if ch { "horizontal" } else { "vertical" });
    }
    if ps.get("pageOrder").and_then(J::str) == Some("overThenDown") {
        p.push_str(" style:print-page-order=\"ltr\"");
    }
    if let Some(f) = ps.get("firstPageNumber").filter(|f| f.truthy()) {
        let _ = write!(p, " style:first-page-number=\"{}\"", jstr(f));
    }
    p.push_str(" style:writing-mode=\"lr-tb\"");
    let _ = write!(
        pl,
        "<style:page-layout style:name=\"{pl_name}\"><style:page-layout-properties{p}/><style:header-style><style:header-footer-properties fo:min-height=\"{}\" fo:margin-bottom=\"{}\"/></style:header-style><style:footer-style><style:header-footer-properties fo:min-height=\"{}\" fo:margin-top=\"{}\"/></style:footer-style></style:page-layout>",
        in_str(hh * 0.6),
        in_str(hh * 0.4),
        in_str(fh * 0.6),
        in_str(fh * 0.4)
    );
    let region = |o: &mut String, tag: &str, text: Option<&J>| {
        let t = if truthy(text) { jstr(text.unwrap_or(&J::Null)) } else { String::new() };
        let _ = write!(o, "<style:{tag}>");
        for l in t.split('\n') {
            o.push_str("<text:p>");
            hf_xml(o, l);
            o.push_str("</text:p>");
        }
        let _ = write!(o, "</style:{tag}>");
    };
    let hf = |o: &mut String, tag: &str, x: Option<&J>| {
        let Some(x) = x.filter(|_| side(x)) else {
            let _ = write!(o, "<style:{tag} style:display=\"false\"/>");
            return;
        };
        let _ = write!(o, "<style:{tag}>");
        region(o, "region-left", x.get("left"));
        region(o, "region-center", x.get("center"));
        region(o, "region-right", x.get("right"));
        let _ = write!(o, "</style:{tag}>");
    };
    let _ = write!(mx, "<style:master-page style:name=\"{master}\" style:page-layout-name=\"{pl_name}\">");
    hf(mx, "header", ps.get("header"));
    hf(mx, "footer", ps.get("footer"));
    mx.push_str("</style:master-page>");
}

/// Numbers in a page-setup list (`colBreaks`, `rowBreaks`).
fn num_list(ps: Option<&J>, k: &str) -> Vec<f64> {
    ps.and_then(|p| p.get(k)).and_then(J::arr).map(|a| a.iter().filter_map(J::num).collect()).unwrap_or_default()
}

fn row_of(k: Key) -> u32 {
    u32::try_from(k / 16384).unwrap_or(u32::MAX)
}

/// The package's files, in the order the page writes them: (name, text). `now`: the time meta.xml records.
#[must_use]
pub fn parts(book: &Book, computed: &Computed, now: &str) -> Vec<(&'static str, String)> {
    let mut w = Writer::default();
    let mut table_style_xml = String::new();
    let (mut master_xml, mut page_layout_xml) = (String::new(), String::new());
    let mut body = String::with_capacity(book.sheets.iter().map(|s| s.cells.len() * 120).sum::<usize>() + 4096);
    for (si, sh) in book.sheets.iter().enumerate() {
        let ps = sh.page_setup.as_ref().filter(|p| p.truthy());
        let master = if ps.is_some() { format!("PageStyle_{}", si + 1) } else { "Default".into() };
        if let Some(ps) = ps {
            write_page_style(ps, &master, &format!("pm{}", si + 2), &mut page_layout_xml, &mut master_xml);
        }
        let ts_name = format!("ta{}", si + 1);
        let _ = write!(
            table_style_xml,
            "<style:style style:name=\"{ts_name}\" style:family=\"table\" style:master-page-name=\"{master}\"><style:table-properties table:display=\"{}\" style:writing-mode=\"lr-tb\"{}/></style:style>",
            if sh.hidden == Some(true) { "false" } else { "true" },
            sh.tab_color.as_deref().filter(|c| hex6(c)).map(|c| format!(" tableooo:tab-color=\"{c}\"")).unwrap_or_default()
        );
        let mut print_ranges = String::new();
        if let Some(areas) = ps.and_then(|p| p.get("printArea")).and_then(J::arr).filter(|a| !a.is_empty()) {
            let n = |a: &J, k: &str| jnum(a.get(k)) as i64;
            print_ranges = areas
                .iter()
                .map(|a| {
                    of_ref_inner(&Ref {
                        sheet: Some(sh.name.clone()),
                        r1: n(a, "r1"),
                        c1: n(a, "c1"),
                        r2: n(a, "r2"),
                        c2: n(a, "c2"),
                        abs: [true; 4],
                        kind: RefKind::Range,
                    })
                })
                .collect::<Vec<_>>()
                .join(" ");
        }
        let _ = write!(body, "<table:table table:name=\"{}\" table:style-name=\"{ts_name}\"", esc_a(&sh.name));
        if !print_ranges.is_empty() {
            let _ = write!(body, " table:print-ranges=\"{}\"", esc_a(&print_ranges));
        }
        body.push('>');
        // extent
        let mut keys: Vec<Key> = sh.cells.keys().copied().collect();
        keys.sort_unstable();
        let (mut max_r, mut max_c) = (-1.0f64, -1.0f64);
        for &k in &keys {
            max_r = max_r.max((k / 16384) as f64);
            max_c = max_c.max((k % 16384) as f64);
        }
        for m in &sh.merges {
            if m.r2 > max_r {
                max_r = m.r2;
            }
            if m.c2 > max_c {
                max_c = m.c2;
            }
        }
        let col_breaks = num_list(ps, "colBreaks");
        let row_breaks = num_list(ps, "rowBreaks");
        let mut col_max = max_c;
        for c in sh.col_widths.keys().chain(sh.hidden_cols.iter()).chain(sh.col_styles.keys()) {
            col_max = col_max.max(f64::from(*c));
        }
        for &c in &col_breaks {
            if c > col_max {
                col_max = c;
            }
        }
        col_max = js_min(col_max, f64::from(MAX_COLS - 1));
        // columns
        let def_w = js::or(sh.default_col_width, 64.0);
        let mut prev: Option<(usize, bool, Option<usize>)> = None;
        let mut run = 0u32;
        let flush_col = |body: &mut String, prev: &Option<(usize, bool, Option<usize>)>, run: u32| {
            if let Some((st, hidden, def)) = prev {
                let _ = write!(body, "<table:table-column table:style-name=\"co{st}\"");
                if run > 1 {
                    let _ = write!(body, " table:number-columns-repeated=\"{run}\"");
                }
                if *hidden {
                    body.push_str(" table:visibility=\"collapse\"");
                }
                match def {
                    Some(d) => {
                        let _ = write!(body, " table:default-cell-style-name=\"ce{d}\"/>");
                    }
                    None => body.push_str(" table:default-cell-style-name=\"Default\"/>"),
                }
            }
        };
        let mut c = 0u32;
        while f64::from(c) <= col_max.max(0.0) {
            let wd = sh.col_widths.get(&c).copied().unwrap_or(def_w);
            let st = w.col_style(wd, col_breaks.contains(&f64::from(c)));
            let hidden = sh.hidden_cols.contains(&c);
            let def = w.cell_style(book, sh.col_styles.get(&c).copied());
            let cur = (st, hidden, def);
            if prev.as_ref() == Some(&cur) {
                run += 1;
            } else {
                flush_col(&mut body, &prev, run);
                prev = Some(cur);
                run = 1;
            }
            c += 1;
        }
        flush_col(&mut body, &prev, run);
        // rows
        let mut row_max = max_r;
        for r in sh.row_heights.keys().chain(sh.hidden_rows.iter()).chain(sh.filter_hidden.iter()) {
            row_max = row_max.max(f64::from(*r));
        }
        for &r in &row_breaks {
            if r > row_max {
                row_max = r;
            }
        }
        row_max = js_min(row_max, f64::from(MAX_ROWS - 1));
        let mut covered: HashSet<Key> = HashSet::new();
        let mut anchors: HashMap<Key, &Rect> = HashMap::new();
        // (a merge's corners are whole cell positions in a workbook the page made)
        let kf = |r: f64, c: f64| {
            let k = r * 16384.0 + c;
            (k >= 0.0 && k.fract() == 0.0 && k < 9.0e15).then_some(k as Key)
        };
        for m in &sh.merges {
            if let Some(k) = kf(m.r1, m.c1) {
                anchors.insert(k, m);
            }
            let area = (m.r2 - m.r1 + 1.0) * (m.c2 - m.c1 + 1.0);
            if area > 4_000_000.0 {
                continue;
            }
            let mut r = m.r1;
            while r <= m.r2 {
                let mut c = m.c1;
                while c <= m.c2 {
                    if r != m.r1 || c != m.c1 {
                        if let Some(k) = kf(r, c) {
                            covered.insert(k);
                        }
                    }
                    c += 1.0;
                }
                r += 1.0;
            }
        }
        // the positions to write, in order: the cells, covered positions and merge corners (each once)
        let mut all = keys;
        all.extend(covered.iter().chain(anchors.keys()).filter(|k| !sh.cells.contains_key(*k)));
        all.sort_unstable();
        all.dedup();
        let mut at = 0usize;
        let def_h = js::or(sh.default_row_height, 20.0);
        let def_row_style = w.row_style(def_h, false, false);
        let (mut empty_run, mut empty_style, mut empty_hidden) = (0u32, 0usize, false);
        let col_rep = if col_max > 0.0 { format!(" table:number-columns-repeated=\"{}\"", js::num_str(col_max + 1.0)) } else { String::new() };
        let flush_empty = |body: &mut String, run: &mut u32, st: usize, hidden: bool| {
            if *run == 0 {
                return;
            }
            let _ = write!(body, "<table:table-row table:style-name=\"ro{st}\"");
            if *run > 1 {
                let _ = write!(body, " table:number-rows-repeated=\"{run}\"");
            }
            if hidden {
                body.push_str(" table:visibility=\"collapse\"");
            }
            let _ = write!(body, "><table:table-cell{col_rep}/></table:table-row>");
            *run = 0;
        };
        let values = computed.formulas.get(si);
        let mut r = 0u32;
        while f64::from(r) <= row_max {
            let custom = sh.row_heights.get(&r).copied();
            let brk = row_breaks.contains(&f64::from(r));
            let rs = if custom.is_some() || brk { w.row_style(custom.unwrap_or(def_h), custom.is_some(), brk) } else { def_row_style };
            let hidden = sh.hidden_rows.contains(&r) || sh.filter_hidden.contains(&r);
            while at < all.len() && row_of(all[at]) < r {
                at += 1;
            }
            let from = at;
            while at < all.len() && row_of(all[at]) == r {
                at += 1;
            }
            let ks = &all[from..at];
            if ks.is_empty() {
                if empty_run > 0 && (empty_style != rs || empty_hidden != hidden) {
                    flush_empty(&mut body, &mut empty_run, empty_style, empty_hidden);
                }
                empty_run += 1;
                empty_style = rs;
                empty_hidden = hidden;
                r += 1;
                continue;
            }
            flush_empty(&mut body, &mut empty_run, empty_style, empty_hidden);
            let _ = write!(body, "<table:table-row table:style-name=\"ro{rs}\"");
            if hidden {
                body.push_str(" table:visibility=\"collapse\"");
            }
            body.push('>');
            let mut colp = 0u64;
            for &k in ks {
                let c = k % 16384;
                if c > colp {
                    body.push_str("<table:table-cell");
                    if c - colp > 1 {
                        let _ = write!(body, " table:number-columns-repeated=\"{}\"", c - colp);
                    }
                    body.push_str("/>");
                }
                w.cell_xml(&mut body, book, sh, k, covered.contains(&k), anchors.get(&k).copied(), values);
                colp = c + 1;
            }
            body.push_str("</table:table-row>");
            r += 1;
        }
        flush_empty(&mut body, &mut empty_run, empty_style, empty_hidden);
        if row_max < 0.0 {
            let _ = write!(body, "<table:table-row table:style-name=\"ro{def_row_style}\"><table:table-cell/></table:table-row>");
        }
        // sheet-scoped names
        let lname = sh.name.to_lowercase();
        let scoped: Vec<String> =
            book.names.values().filter(|d| d.sheet.as_deref().is_some_and(|s| !s.is_empty() && s.to_lowercase() == lname)).map(|d| named_xml(d, &sh.name)).collect();
        if !scoped.is_empty() {
            let _ = write!(body, "<table:named-expressions>{}</table:named-expressions>", scoped.concat());
        }
        body.push_str("</table:table>");
    }
    let host = book.sheets.first().map_or("", |s| s.name.as_str());
    let global: Vec<String> = book.names.values().filter(|d| d.sheet.as_deref().is_none_or(str::is_empty)).map(|d| named_xml(d, host)).collect();
    if !global.is_empty() {
        let _ = write!(body, "<table:named-expressions>{}</table:named-expressions>", global.concat());
    }

    let mut content = String::with_capacity(body.len() + w.cell_style_xml.len() + 4096);
    let _ = write!(content, "{HEAD}<office:document-content {NS} office:version=\"1.2\"><office:scripts/><office:font-face-decls/><office:automatic-styles>");
    content.push_str(&w.data_xml);
    content.push_str(&w.col_xml);
    content.push_str(&w.row_xml);
    content.push_str(&table_style_xml);
    content.push_str(&w.cell_style_xml);
    content.push_str("</office:automatic-styles><office:body><office:spreadsheet><table:calculation-settings table:automatic-find-labels=\"false\"/>");
    content.push_str(&body);
    drop(body);
    content.push_str("</office:spreadsheet></office:body></office:document-content>");

    let styles = format!(
        "{HEAD}<office:document-styles {NS} office:version=\"1.2\"><office:font-face-decls/><office:styles><style:default-style style:family=\"table-cell\"><style:table-cell-properties style:decimal-places=\"2\"/><style:paragraph-properties style:tab-stop-distance=\"0.5in\"/><style:text-properties fo:font-size=\"11pt\" fo:font-family=\"Calibri\"/></style:default-style><style:style style:name=\"Default\" style:family=\"table-cell\"/></office:styles><office:automatic-styles><style:page-layout style:name=\"pm1\"><style:page-layout-properties style:writing-mode=\"lr-tb\"/><style:header-style><style:header-footer-properties fo:min-height=\"0.2953in\" fo:margin-bottom=\"0.0984in\"/></style:header-style><style:footer-style><style:header-footer-properties fo:min-height=\"0.2953in\" fo:margin-top=\"0.0984in\"/></style:footer-style></style:page-layout>{page_layout_xml}</office:automatic-styles><office:master-styles><style:master-page style:name=\"Default\" style:page-layout-name=\"pm1\"><style:header style:display=\"false\"/><style:footer style:display=\"false\"/></style:master-page>{master_xml}</office:master-styles></office:document-styles>"
    );

    let prop = |k: &str| book.props.iter().find(|(n, _)| n == k).map(|(_, v)| v).filter(|v| v.truthy());
    let mut meta = format!("{HEAD}<office:document-meta {NS} office:version=\"1.2\"><office:meta><meta:generator>Kanakku</meta:generator>");
    if let Some(t) = prop("title") {
        let _ = write!(meta, "<dc:title>{}</dc:title>", esc_x(&jstr(t)));
    }
    if let Some(a) = prop("author") {
        let a = esc_x(&jstr(a));
        let _ = write!(meta, "<meta:initial-creator>{a}</meta:initial-creator><dc:creator>{a}</dc:creator>");
    }
    let created = prop("created").map_or_else(|| now.to_string(), jstr);
    let _ = write!(meta, "<meta:creation-date>{}</meta:creation-date><dc:date>{now}</dc:date></office:meta></office:document-meta>", esc_x(&created));

    let ci = |name: &str, ty: &str, v: &str| format!("<config:config-item config:name=\"{name}\" config:type=\"{ty}\">{}</config:config-item>", esc_x(v));
    let ai = js::or(book.active_sheet, 0.0);
    let active = if ai.fract() == 0.0 && ai >= 0.0 { book.sheets.get(ai as usize) } else { None }.or(book.sheets.first());
    let mut settings = format!(
        "{HEAD}<office:document-settings {NS} office:version=\"1.2\"><office:settings><config:config-item-set config:name=\"ooo:view-settings\"><config:config-item-map-indexed config:name=\"Views\"><config:config-item-map-entry>{}<config:config-item-map-named config:name=\"Tables\">",
        ci("ViewId", "string", "view1")
    );
    for sh in &book.sheets {
        let fr = js::or(sh.freeze_rows, 0.0);
        let fc = js::or(sh.freeze_cols, 0.0);
        let (frt, fct) = (fr != 0.0, fc != 0.0);
        let n = js::num_str;
        let _ = write!(
            settings,
            "<config:config-item-map-entry config:name=\"{}\">{}{}{}{}{}{}{}{}{}{}{}{}</config:config-item-map-entry>",
            esc_a(&sh.name),
            ci("HorizontalSplitMode", "short", if fct { "2" } else { "0" }),
            ci("VerticalSplitMode", "short", if frt { "2" } else { "0" }),
            ci("HorizontalSplitPosition", "int", &n(fc)),
            ci("VerticalSplitPosition", "int", &n(fr)),
            ci("ActiveSplitRange", "short", if frt && fct { "3" } else if frt { "2" } else if fct { "3" } else { "2" }),
            ci("PositionLeft", "int", "0"),
            ci("PositionRight", "int", &n(fc)),
            ci("PositionTop", "int", "0"),
            ci("PositionBottom", "int", &n(fr)),
            ci("ShowGrid", "boolean", if sh.show_grid { "true" } else { "false" }),
            ci("ZoomType", "short", "0"),
            ci("ZoomValue", "int", &n(js::round(js::or(sh.zoom, 1.0) * 100.0)))
        );
    }
    let _ = write!(
        settings,
        "</config:config-item-map-named>{}{}{}{}</config:config-item-map-entry></config:config-item-map-indexed></config:config-item-set></office:settings></office:document-settings>",
        ci("ActiveTable", "string", active.map_or("", |s| s.name.as_str())),
        ci("ShowGrid", "boolean", "true"),
        ci("HasColumnRowHeaders", "boolean", "true"),
        ci("HasSheetTabs", "boolean", "true")
    );

    let manifest = format!(
        "{HEAD}<manifest:manifest xmlns:manifest=\"urn:oasis:names:tc:opendocument:xmlns:manifest:1.0\" manifest:version=\"1.2\"><manifest:file-entry manifest:full-path=\"/\" manifest:version=\"1.2\" manifest:media-type=\"{MIME}\"/><manifest:file-entry manifest:full-path=\"content.xml\" manifest:media-type=\"text/xml\"/><manifest:file-entry manifest:full-path=\"styles.xml\" manifest:media-type=\"text/xml\"/><manifest:file-entry manifest:full-path=\"meta.xml\" manifest:media-type=\"text/xml\"/><manifest:file-entry manifest:full-path=\"settings.xml\" manifest:media-type=\"text/xml\"/></manifest:manifest>"
    );
    vec![
        ("mimetype", MIME.to_string()),
        ("META-INF/manifest.xml", manifest),
        ("content.xml", content),
        ("styles.xml", styles),
        ("meta.xml", meta),
        ("settings.xml", settings),
    ]
}

/// `OX.ODS.write`: the .ods file (`now`: the time meta.xml records, as [`now_iso`] gives it).
///
/// # Errors
/// The zip writer's message (no file is written then).
pub fn write(book: &Book, computed: &Computed, now: &str) -> Result<Vec<u8>, String> {
    let files = parts(book, computed, now);
    let size: usize = files.iter().map(|f| f.1.len()).sum();
    let mut z = zip::ZipWriter::new(std::io::Cursor::new(Vec::with_capacity(size / 6 + 1024)));
    let stored = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    let deflated = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated).compression_level(Some(6)).large_file(size > 0xFFFF_0000);
    let err = |e: &dyn std::fmt::Display| format!("Could not write the .ods file: {e}");
    for (name, text) in files {
        z.start_file(name, if name == "mimetype" { stored } else { deflated }).map_err(|e| err(&e))?;
        z.write_all(text.as_bytes()).map_err(|e| err(&e))?;
    }
    Ok(z.finish().map_err(|e| err(&e))?.into_inner())
}

// ---------------------------------------------------------------- the read-back check

/// `sameValue` (persistence.js).
fn same_value(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (None, Some(Value::Str(s))) => s.is_empty(),
        (Some(Value::Num(x)), Some(Value::Num(y))) => x == y || (x - y).abs() <= 1e-9 * js_max(1.0, x.abs()),
        (Some(Value::Str(x)), Some(Value::Str(y))) | (Some(Value::Err(x)), Some(Value::Err(y))) => x == y,
        (Some(Value::Bool(x)), Some(Value::Bool(y))) => x == y,
        _ => false,
    }
}

/// `show` (persistence.js): a value in a message.
fn show(v: Option<&Value>) -> String {
    let mut o = String::new();
    match v {
        None => o.push_str("undefined"),
        Some(Value::Err(e)) => o.push_str(e),
        Some(Value::Num(n)) if !n.is_finite() => o.push_str("null"),
        Some(Value::Num(n)) => o.push_str(&js::num_str(*n)),
        Some(Value::Bool(b)) => o.push_str(if *b { "true" } else { "false" }),
        Some(Value::Str(s)) => io_native::json::write_str(&mut o, s),
    }
    o
}

fn has_content(c: &Cell) -> bool {
    c.f.as_deref().is_some_and(|f| !f.is_empty()) || c.v.is_some()
}

/// `OX.Persistence.validateExport(wb, 'ods', bytes)`: the written file read back and compared with the workbook
/// -> `{ok, issues, checked, structureOnly}`.
#[must_use]
pub fn validate(book: &Book, bytes: &[u8]) -> J {
    let mut issues: Vec<String> = Vec::new();
    let total: usize = book.sheets.iter().map(|s| s.cells.values().filter(|c| has_content(c)).count()).sum();
    let result = |issues: Vec<String>, checked: usize, structure: Option<bool>| {
        let mut o = vec![
            ("ok".to_string(), J::Bool(issues.is_empty())),
            ("issues".to_string(), J::Arr(issues.into_iter().map(J::Str).collect())),
            ("checked".to_string(), J::Num(checked as f64)),
        ];
        if let Some(s) = structure {
            o.push(("structureOnly".to_string(), J::Bool(s)));
        }
        J::Obj(o)
    };
    if total > 300_000 {
        // structure-only check for very large workbooks (a full read-back would double the save time)
        match zip::ZipArchive::new(std::io::Cursor::new(bytes)) {
            Ok(mut z) => {
                let first = z.by_index_raw(0).map(|f| f.name().to_string()).unwrap_or_default();
                if first != "mimetype" {
                    issues.push("The mimetype entry is not first.".into());
                }
                if z.index_for_name("content.xml").is_none() {
                    issues.push("content.xml is missing.".into());
                }
            }
            Err(_) => return result(vec!["The file could not be read back: Not a zip file".into()], 0, None),
        }
        return result(issues, 0, Some(true));
    }
    let back = match crate::read::read(bytes) {
        Ok((b, _)) => b,
        Err(e) => return result(vec![format!("The file could not be read back: {e}")], 0, None),
    };
    if back.sheets.len() != book.sheets.len() {
        issues.push(format!("Expected {} sheets, the file has {}.", book.sheets.len(), back.sheets.len()));
    }
    let mut checked = 0usize;
    for (i, sh) in book.sheets.iter().enumerate() {
        let Some(bs) = back.sheets.get(i) else { continue };
        if bs.name != sh.name {
            issues.push(format!("Sheet \"{}\" is named \"{}\" in the file.", sh.name, bs.name));
        }
        let keys: Vec<Key> = sh.cells.iter().filter(|(_, c)| has_content(c)).map(|(k, _)| *k).collect();
        let n2 = bs.cells.values().filter(|c| has_content(c)).count();
        if n2 != keys.len() {
            issues.push(format!("{}: {} cells with content, the file has {n2}.", sh.name, keys.len()));
        }
        let step = (keys.len() / 400).max(1);
        let mut j = 0;
        while j < keys.len() && issues.len() < 40 {
            let k = keys[j];
            j += step;
            let a = &sh.cells[&k];
            let at = format!("{}!{}{}", sh.name, col_to_name(u32::try_from(k % 16384).unwrap_or(0)), k / 16384 + 1);
            checked += 1;
            let Some(b) = bs.cells.get(&k) else {
                issues.push(format!("{at} is empty in the file."));
                continue;
            };
            if let Some(fa) = a.f.as_deref().filter(|f| !f.is_empty()) {
                let fb = b.f.as_deref().filter(|f| !f.is_empty());
                if fa.to_uppercase() != fb.unwrap_or("null").to_uppercase() {
                    issues.push(match fb {
                        Some(fb) => format!("{at}: formula ={fa} was written as ={fb}."),
                        None => format!("{at}: formula ={fa} was not kept."),
                    });
                }
            } else if !same_value(a.v.as_ref(), b.v.as_ref()) {
                issues.push(format!("{at}: {} was written as {}.", show(a.v.as_ref()), show(b.v.as_ref())));
            }
        }
    }
    result(issues, checked, Some(false))
}
