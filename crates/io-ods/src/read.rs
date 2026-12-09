// SPDX-License-Identifier: MIT OR Apache-2.0
//! v0 `OX.ODS.read` (legacy/js/io/ods.js): an .ods package -> the workbook, as the .osheet document
//! `OX.Native.serialize` writes for it, and the import notes (`wb.importWarnings`).

use std::fmt::Write as _;
use std::collections::{HashMap, HashSet};
use std::io::Read as _;
use std::sync::LazyLock;

use io_native::book::{key, Cell, CellStyle, Name, Rect, Sheet, StyleId, Value, MAX_COLS, MAX_ROWS};
use io_native::{Book, J};
use regex::Regex;

use crate::js;
use crate::xml::{self, lname, paras_text, text_of, El, Handler};

const MIME: &str = "application/vnd.oasis.opendocument.spreadsheet";
const STYLE_CAP: f64 = 20000.0;
/// JavaScript `\s`.
const WS: &str = r"\t\n\x0B\x0C\r \xA0\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}";

fn re(src: &str) -> Regex {
    Regex::new(&src.replace("WS", WS)).expect("valid pattern")
}

// ------------------------------------------------------------------------------------------- warnings

/// `warn`: each message once, at most 300.
#[derive(Default)]
pub struct Warn {
    list: Vec<String>,
    seen: HashSet<String>,
}
impl Warn {
    fn add(&mut self, m: String) {
        if self.seen.contains(&m) {
            return;
        }
        if self.list.len() < 300 {
            self.list.push(m.clone());
        }
        self.seen.insert(m);
    }
}

// ------------------------------------------------------------------------------------------- units & dates

static LENGTH: LazyLock<Regex> = LazyLock::new(|| re(r"^(-?[0-9.]+)[WS]*(cm|mm|in|inch|pt|pc|px)?$"));

/// `lengthToIn`.
fn length_to_in(s: Option<&str>) -> Option<f64> {
    let t = numfmt::input::js_trim(s.unwrap_or(""));
    let m = LENGTH.captures(t)?;
    let v = js::parse_float(&m[1]);
    Some(match m.get(2).map(|x| x.as_str()) {
        Some("cm") => v / 2.54,
        Some("mm") => v / 25.4,
        Some("pt") => v / 72.0,
        Some("pc") => v / 6.0,
        Some("px") => v / 96.0,
        _ => v,
    })
}
fn length_to_px(s: Option<&str>) -> Option<f64> {
    length_to_in(s).map(|v| js::round(v * 96.0))
}
fn length_to_pt(s: Option<&str>) -> Option<f64> {
    length_to_in(s).map(|v| v * 72.0)
}

const fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Days since 1970-01-01 of `Date.UTC(y, mo - 1, d)` (years 0–99 are 1900–1999; months and days roll over).
fn utc_days(y: i64, mo: i64, d: i64) -> i64 {
    let y = if (0..=99).contains(&y) { y + 1900 } else { y };
    let tm = y * 12 + (mo - 1);
    days_from_civil(tm.div_euclid(12), tm.rem_euclid(12) + 1, 1) + d - 1
}

/// `OX.dateToSerial(y, m, d)`.
fn date_to_serial(y: i64, mo: i64, d: i64) -> f64 {
    let y = if (0..1900).contains(&y) { y + 1900 } else { y };
    let mut days = utc_days(y, mo, 1) - days_from_civil(1899, 12, 31);
    if days >= 60 {
        days += 1;
    }
    #[allow(clippy::cast_precision_loss)]
    let s = (days + d - 1) as f64;
    s
}

static ISO: LazyLock<Regex> =
    LazyLock::new(|| re(r"^(-?[0-9]{4,})-([0-9]{2})-([0-9]{2})(?:T([0-9]{2}):([0-9]{2})(?::([0-9]{2}(?:\.[0-9]+)?))?)?"));

/// `isoToSerial`.
fn iso_to_serial(s: &str) -> Option<f64> {
    let m = ISO.captures(numfmt::input::js_trim(s))?;
    let y = m[1].parse::<i64>().ok()?;
    let mo = m[2].parse::<i64>().ok()?;
    let d = m[3].parse::<i64>().ok()?;
    let mut serial;
    if y < 1900 || (y == 1900 && mo < 3) {
        #[allow(clippy::cast_precision_loss)]
        let days = (utc_days(y, mo, d) - days_from_civil(1899, 12, 30)) as f64;
        serial = days;
        if serial >= 61.0 {
            serial = date_to_serial(y, mo, d);
        }
        if y == 1900 && mo <= 2 && serial >= 1.0 {
            serial -= 1.0;
        }
    } else {
        serial = date_to_serial(y, mo, d);
    }
    if let Some(h) = m.get(4) {
        let h = js::number(h.as_str());
        let mi = js::number(&m[5]);
        let sec = m.get(6).map_or(0.0, |x| js::parse_float(x.as_str()));
        serial += (h * 3600.0 + mi * 60.0 + sec) / 86400.0;
    }
    Some(serial)
}

static DURATION: LazyLock<Regex> = LazyLock::new(|| {
    re(r"^(-)?P(?:([0-9]+)D)?(?:T(?:([0-9]+)H)?(?:([0-9]+)M)?(?:([0-9.]+)S)?)?$")
});

/// `durationToFraction`.
fn duration_to_fraction(s: &str) -> Option<f64> {
    let m = DURATION.captures(numfmt::input::js_trim(s))?;
    let g = |i: usize| m.get(i).map_or(0.0, |x| js::number(x.as_str()));
    let sec = m.get(5).map_or(0.0, |x| js::parse_float(x.as_str()));
    let v = (g(2) * 86400.0 + g(3) * 3600.0 + g(4) * 60.0 + sec) / 86400.0;
    Some(if m.get(1).is_some() { -v } else { v })
}

// ------------------------------------------------------------------------------------------- formulas

static FN_PREFIX: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?i)^(ORG\.OPENOFFICE\.|COM\.MICROSOFT\.|ORG\.LIBREOFFICE\.|_XLFN\.|_XLWS\.)"));
static EXTERNAL: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^'?(file|https?):"));
static CELL_PART: LazyLock<Regex> = LazyLock::new(|| re(r"^\$?[A-Za-z]{0,3}\$?[0-9]*$"));

/// `ofRefToOurs`: the inside of an OpenFormula `[reference]` in our syntax.
///
/// # Errors
/// The page's message for a reference it cannot read (the formula is then kept as its value).
pub fn of_ref_to_ours(inner: &str) -> Result<String, String> {
    let s = numfmt::input::js_trim(inner);
    if EXTERNAL.is_match(s) || s.contains("'#$") {
        return Err("External references are not supported".into());
    }
    let mut parts: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut q = false;
    let cs: Vec<char> = s.chars().collect();
    let mut i = 0;
    while i < cs.len() {
        let ch = cs[i];
        if ch == '\'' {
            if q && cs.get(i + 1) == Some(&'\'') {
                cur.push_str("''");
                i += 2;
                continue;
            }
            q = !q;
            cur.push(ch);
            i += 1;
            continue;
        }
        if ch == ':' && !q {
            parts.push(std::mem::take(&mut cur));
            i += 1;
            continue;
        }
        cur.push(ch);
        i += 1;
    }
    parts.push(cur);
    if parts.len() > 2 {
        return Err(format!("Unsupported reference {inner}"));
    }
    let mut sheet: Option<String> = None;
    let mut cells: Vec<String> = Vec::new();
    for (idx, p) in parts.iter().enumerate() {
        let mut p: &str = numfmt::input::js_trim(p);
        let mut sh: Option<String> = None;
        let cell: String;
        if let Some(x) = p.strip_prefix('$') {
            p = x;
        }
        if p.starts_with('\'') {
            let pc: Vec<char> = p.chars().collect();
            let mut j = 1;
            let mut name = String::new();
            loop {
                if j >= pc.len() {
                    return Err(format!("Bad sheet name in {inner}"));
                }
                if pc[j] == '\'' {
                    if pc.get(j + 1) == Some(&'\'') {
                        name.push('\'');
                        j += 2;
                        continue;
                    }
                    break;
                }
                name.push(pc[j]);
                j += 1;
            }
            sh = Some(name);
            let rest: String = pc[j + 1..].iter().collect();
            let Some(r) = rest.strip_prefix('.') else { return Err(format!("Bad reference {inner}")) };
            cell = r.to_string();
        } else if let Some(dot) = p.rfind('.') {
            sh = if dot > 0 { Some(p[..dot].to_string()) } else { None };
            cell = p[dot + 1..].to_string();
        } else {
            cell = p.to_string();
        }
        if let Some(shn) = sh.as_deref().filter(|x| !x.is_empty()) {
            if idx == 0 {
                sheet = Some(shn.to_string());
            } else if sheet.as_deref().is_none_or(|x| shn.to_lowercase() != x.to_lowercase()) {
                return Err(format!("3D references are not supported: [{inner}]"));
            }
        }
        let has_ref = |x: &str| x.to_uppercase().contains("#REF!");
        if has_ref(&cell) || has_ref(sh.as_deref().unwrap_or("")) {
            cells.push("#REF!".into());
            continue;
        }
        if !CELL_PART.is_match(&cell) || cell.replace('$', "").is_empty() {
            return Err(format!("Bad reference {inner}"));
        }
        cells.push(cell.to_uppercase());
    }
    let pre = sheet.map_or(String::new(), |s| formula::refs::quote_sheet_name(&s) + "!");
    if cells.iter().any(|c| c == "#REF!") {
        return Ok(pre + "#REF!");
    }
    Ok(pre + &cells.join(":"))
}

static NS: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^([a-z][a-z0-9]*):"));
static LEAD_EQ: LazyLock<Regex> = LazyLock::new(|| re(r"^[WS]*="));
static WORD: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z_][A-Za-z0-9_.]*"));

/// `fromOpenFormula`: OpenFormula text -> our formula text without `=`.
///
/// # Errors
/// The page's message for a formula it cannot read (the formula is then kept as its value).
pub fn from_open_formula(text: &str) -> Result<String, String> {
    let mut s: &str = text;
    if let Some(pm) = NS.captures(s) {
        if !s.starts_with('[') {
            let ns = pm[1].to_lowercase();
            if ns != "of" && ns != "oooc" && ns != "msoxl" {
                return Err(format!("Unsupported formula syntax {}", &pm[1]));
            }
            s = &s[pm[0].len()..];
        }
    }
    let s = LEAD_EQ.replace(s, "").into_owned();
    let cs: Vec<char> = s.chars().collect();
    let mut out = String::new();
    let mut brace = 0i64;
    let mut i = 0;
    while i < cs.len() {
        let ch = cs[i];
        if ch == '"' {
            let mut j = i + 1;
            loop {
                if j >= cs.len() {
                    return Err("Unterminated string".into());
                }
                if cs[j] == '"' {
                    if cs.get(j + 1) == Some(&'"') {
                        j += 2;
                        continue;
                    }
                    break;
                }
                j += 1;
            }
            out.extend(&cs[i..=j]);
            i = j + 1;
            continue;
        }
        if ch == '[' {
            let mut j = i + 1;
            let mut q = false;
            while j < cs.len() && (cs[j] != ']' || q) {
                if cs[j] == '\'' {
                    q = !q;
                }
                j += 1;
            }
            if j >= cs.len() {
                return Err("Unterminated reference".into());
            }
            let inner: String = cs[i + 1..j].iter().collect();
            out.push_str(&of_ref_to_ours(&inner)?);
            i = j + 1;
            continue;
        }
        match ch {
            '{' => {
                brace += 1;
                out.push(ch);
            }
            '}' => {
                brace -= 1;
                out.push(ch);
            }
            ';' => out.push(','),
            '|' if brace > 0 => out.push(';'),
            '~' => return Err("Reference union (~) is not supported".into()),
            c if c.is_ascii_alphabetic() || c == '_' => {
                let rest: String = cs[i..].iter().collect();
                let w0 = WORD.find(&rest).map_or("", |m| m.as_str()).to_string();
                let n = w0.chars().count();
                let mut k = i + n;
                while cs.get(k) == Some(&' ') {
                    k += 1;
                }
                let mut w = w0.clone();
                if cs.get(k) == Some(&'(') && FN_PREFIX.is_match(&w) {
                    w = FN_PREFIX.replace(&w, "").into_owned();
                }
                out.push_str(&w);
                i += n;
                continue;
            }
            _ => out.push(ch),
        }
        i += 1;
    }
    Ok(out)
}

/// Our formula text -> the formula as the page keeps it (`OX.Formula.toString(OX.Formula.parse(text))`).
fn formula_of(text: &str) -> Result<formula::parse::Node, String> {
    formula::parse::parse(text).map_err(|e| e.0)
}

// ------------------------------------------------------------------------------------------- number styles

fn quote_lit(t: &str, date_ctx: bool) -> String {
    static D: LazyLock<Regex> = LazyLock::new(|| re(r"^[-/:WS.,()]+$"));
    static N: LazyLock<Regex> = LazyLock::new(|| re(r"^[-WS()+/:$]+$"));
    if t.is_empty() {
        return String::new();
    }
    if date_ctx && D.is_match(t) {
        return t.to_string();
    }
    if !date_ctx && N.is_match(t) {
        return t.to_string();
    }
    if t == "%" {
        return "%".into();
    }
    format!("\"{}\"", t.replace('"', ""))
}

fn att_num(el: &El, q: &str) -> f64 {
    el.att(q).map_or(f64::NAN, js::number)
}

/// `dataStyleSection`: a number:*-style element -> one section of a format code.
fn data_style_section(el: &El) -> Option<String> {
    let kind = lname(el.q);
    if kind == "boolean-style" {
        return None;
    }
    let mut out = String::new();
    let date_ctx = kind == "date-style" || kind == "time-style";
    let rep = |s: &str, n: f64| s.repeat(js::repeat_count(n));
    for x in el.els() {
        let ln = lname(x.q);
        let long = x.att("number:style") == Some("long");
        match ln {
            "number" => {
                let dp = js::or(att_num(x, "number:decimal-places"), 0.0);
                let min_int = x.att("number:min-integer-digits");
                let grp = x.att("number:grouping") == Some("true");
                let min_dec = x.att("number:min-decimal-places");
                let mut ip = if min_int == Some("0") { "#".to_string() } else { "0".to_string() };
                if grp {
                    ip = format!("#,##{}", if min_int == Some("0") { "#" } else { "0" });
                }
                let mut dec = String::new();
                if dp != 0.0 && !dp.is_nan() {
                    let md = min_dec.map_or(dp, |m| dp.min(js::or(js::number(m), 0.0)));
                    dec = format!(".{}{}", rep("0", md), rep("#", dp - md));
                }
                out.push_str(&ip);
                out.push_str(&dec);
            }
            "scientific-number" => {
                let dp = js::or(att_num(x, "number:decimal-places"), 0.0);
                let ed = js::or(att_num(x, "number:min-exponent-digits"), 2.0).max(2.0);
                let frac = if dp == 0.0 { String::new() } else { format!(".{}", rep("0", dp)) };
                let _ = write!(out, "0{frac}E+{}", rep("0", ed));
            }
            "fraction" => {
                let dd = x.att("number:denominator-value");
                let nd = js::or(att_num(x, "number:min-denominator-digits"), 1.0).max(1.0);
                let q = rep("?", nd);
                let _ = write!(out, "# {q}/{}", dd.filter(|d| !d.is_empty()).map_or(q.clone(), str::to_string));
            }
            "currency-symbol" => {
                let sym = text_of(x);
                out.push_str(&if sym == "$" { "$".to_string() } else { quote_lit(&sym, false) });
            }
            "text" => out.push_str(&quote_lit(&text_of(x), date_ctx)),
            "text-content" => out.push('@'),
            "year" => out.push_str(if long { "yyyy" } else { "yy" }),
            "month" => out.push_str(match (x.att("number:textual") == Some("true"), long) {
                (true, true) => "mmmm",
                (true, false) => "mmm",
                (false, true) => "mm",
                (false, false) => "m",
            }),
            "day" => out.push_str(if long { "dd" } else { "d" }),
            "day-of-week" => out.push_str(if long { "dddd" } else { "ddd" }),
            "hours" => {
                let elapsed = kind == "time-style" && el.att("number:truncate-on-overflow") == Some("false");
                out.push_str(match (elapsed, long) {
                    (true, true) => "[hh]",
                    (true, false) => "[h]",
                    (false, true) => "hh",
                    (false, false) => "h",
                });
            }
            "minutes" => out.push_str(if long { "mm" } else { "m" }),
            "seconds" => {
                let dp = js::or(att_num(x, "number:decimal-places"), 0.0);
                out.push_str(if long { "ss" } else { "s" });
                if dp != 0.0 {
                    out.push('.');
                    out.push_str(&rep("0", dp));
                }
            }
            "am-pm" => out.push_str("AM/PM"),
            _ => {}
        }
    }
    if kind == "text-style" && !out.contains('@') {
        out.push('@');
    }
    if kind == "percentage-style" && !out.contains('%') {
        out.push('%');
    }
    let col = el.kid("style:text-properties").and_then(|tp| tp.att("fo:color"));
    if col.is_some_and(|c| c.eq_ignore_ascii_case("#ff0000")) {
        out = format!("[Red]{out}");
    }
    (!out.is_empty()).then_some(out)
}

fn read_border(spec: Option<&str>) -> Option<J> {
    static COLOR: LazyLock<Regex> = LazyLock::new(|| re(r"#([0-9a-fA-F]{6})"));
    static WIDTH: LazyLock<Regex> = LazyLock::new(|| re(r"([0-9.]+)(pt|cm|mm|in)?"));
    let spec = spec.filter(|s| !s.is_empty())?;
    if numfmt::input::js_trim(spec).eq_ignore_ascii_case("none") || spec.contains("hidden") {
        return None;
    }
    let color = COLOR.captures(spec).map(|m| format!("#{}", m[1].to_uppercase()));
    let w = WIDTH.captures(spec).map_or(Some(1.0), |m| {
        length_to_pt(Some(&format!("{}{}", &m[1], m.get(2).map_or("pt", |x| x.as_str()))))
    });
    let ge = |x: f64| w.is_some_and(|w| w >= x);
    let s = if spec.contains("double") {
        "double"
    } else if spec.contains("dotted") {
        "dotted"
    } else if spec.contains("dash") {
        "dashed"
    } else if ge(2.2) {
        "thick"
    } else if ge(1.2) {
        "medium"
    } else {
        "thin"
    };
    Some(J::Obj(vec![("s".into(), J::Str(s.into())), ("c".into(), J::Str(color.unwrap_or_else(|| "#000000".into())))]))
}

pub(crate) fn hex6(s: &str) -> bool {
    s.len() == 7 && s.starts_with('#') && s[1..].bytes().all(|c| c.is_ascii_hexdigit())
}

// ------------------------------------------------------------------------------------------- the style book

fn nm(x: Option<&str>) -> &str {
    x.unwrap_or("undefined")
}

/// `StyleBook`.
#[derive(Default)]
struct StyleBook<'a> {
    styles: HashMap<String, El<'a>>,
    data_styles: HashMap<String, El<'a>>,
    cache: HashMap<String, Option<StyleId>>,
    master_pages: HashMap<String, El<'a>>,
    page_layouts: HashMap<String, El<'a>>,
    map_warned: bool,
}

impl<'a> StyleBook<'a> {
    fn add(&mut self, container: Option<&El<'a>>) {
        let Some(container) = container else { return };
        for el in container.els() {
            let ln = lname(el.q);
            if ln == "style" {
                let fam = el.att("style:family").unwrap_or("");
                self.styles.insert(format!("{fam}|{}", nm(el.att("style:name"))), el.clone());
            } else if ln == "default-style" {
                // (the default cell style isn't used by the reader)
            } else if ln.ends_with("-style") && el.q.starts_with("number:") {
                self.data_styles.insert(nm(el.att("style:name")).to_string(), el.clone());
            } else if ln == "page-layout" {
                self.page_layouts.insert(nm(el.att("style:name")).to_string(), el.clone());
            } else if ln == "master-page" {
                self.master_pages.insert(nm(el.att("style:name")).to_string(), el.clone());
            }
        }
    }
    fn get(&self, family: &str, name: Option<&str>) -> Option<&El<'a>> {
        let name = name.filter(|n| !n.is_empty())?;
        self.styles.get(&format!("{family}|{name}"))
    }
    fn nf(&self, name: Option<&str>, depth: u32) -> Option<String> {
        static GE0: LazyLock<Regex> = LazyLock::new(|| re(r"value\(\)[WS]*>=[WS]*0$"));
        static GT0: LazyLock<Regex> = LazyLock::new(|| re(r"value\(\)[WS]*>[WS]*0$"));
        let el = self.data_styles.get(nm(name))?;
        let mut main = data_style_section(el);
        let maps: Vec<&El<'a>> = el.kids("style:map").collect();
        if !maps.is_empty() && depth < 3 {
            let mut secs: Vec<String> = Vec::new();
            for m in maps {
                let cond = m.att("style:condition").unwrap_or("");
                let Some(sub) = self.nf(m.att("style:apply-style-name"), depth + 1) else { continue };
                if GE0.is_match(cond) || GT0.is_match(cond) {
                    secs.insert(0, sub);
                } else {
                    secs.push(format!("[{}]{sub}", cond.strip_prefix("value()").unwrap_or(cond)));
                }
            }
            if !secs.is_empty() {
                if let Some(m) = main {
                    secs.push(m);
                }
                main = Some(secs.join(";"));
            }
        }
        main
    }

    /// Our (interned) style for a table-cell style name.
    fn cell(&mut self, name: Option<&str>, wb: &mut Book, warn: &mut Warn) -> Option<StyleId> {
        let name = name.filter(|n| !n.is_empty())?;
        if let Some(&c) = self.cache.get(name) {
            return c;
        }
        let mut chain: Vec<&El<'a>> = Vec::new();
        let mut el = self.get("table-cell", Some(name));
        let mut guard = 0;
        while let Some(e) = el {
            guard += 1;
            if guard > 20 {
                break;
            }
            if e.att("style:name") == Some("Default") && !chain.is_empty() {
                break;
            }
            chain.insert(0, e);
            el = self.get("table-cell", e.att("style:parent-style-name"));
        }
        let mut s: Vec<(&'static str, Option<J>)> = Vec::new();
        let set = |s: &mut Vec<(&'static str, Option<J>)>, k: &'static str, v: Option<J>| {
            if let Some(e) = s.iter_mut().find(|x| x.0 == k) {
                e.1 = v;
            } else {
                s.push((k, v));
            }
        };
        let mut warn_map = false;
        for st in &chain {
            let base = st.att("style:name") == Some("Default");
            if let Some(tp) = st.kid("style:text-properties") {
                if let Some(fw) = tp.att("fo:font-weight") {
                    set(&mut s, "b", (fw == "bold" || js::number(fw) >= 600.0).then_some(J::Bool(true)));
                }
                if let Some(fs) = tp.att("fo:font-style") {
                    set(&mut s, "i", (fs == "italic" || fs == "oblique").then_some(J::Bool(true)));
                }
                if let Some(us) = tp.att("style:text-underline-style") {
                    let v = (us != "none").then(|| {
                        if tp.att("style:text-underline-type") == Some("double") {
                            J::Str("double".into())
                        } else {
                            J::Bool(true)
                        }
                    });
                    set(&mut s, "u", v);
                }
                if let Some(ls) = tp.att("style:text-line-through-style") {
                    set(&mut s, "st", (ls != "none").then_some(J::Bool(true)));
                }
                if let Some(col) = tp.att("fo:color").filter(|_| !base) {
                    let v = (hex6(col) && col.to_lowercase() != "#000000").then(|| J::Str(col.to_uppercase()));
                    set(&mut s, "color", v);
                }
                if let Some(sz) = tp.att("fo:font-size").filter(|z| !base && !z.ends_with('%')) {
                    let p = length_to_pt(Some(sz)).filter(|p| *p != 0.0 && !p.is_nan());
                    set(&mut s, "sz", p.map(|p| J::Num(js::round(p * 10.0) / 10.0)));
                }
                let fname = tp.att("style:font-name").filter(|x| !x.is_empty()).or_else(|| tp.att("fo:font-family"));
                if let Some(f) = fname.filter(|_| !base) {
                    let f = f.strip_prefix(['\'', '"']).unwrap_or(f);
                    let f = f.strip_suffix(['\'', '"']).unwrap_or(f);
                    set(&mut s, "font", Some(J::Str(f.to_string())));
                }
            }
            if let Some(cp) = st.kid("style:table-cell-properties") {
                if let Some(bg) = cp.att("fo:background-color") {
                    set(&mut s, "fill", hex6(bg).then(|| J::Str(bg.to_uppercase())));
                }
                if let Some(all) = cp.att("fo:border") {
                    let b = read_border(Some(all));
                    for k in ["bl", "br", "bt", "bb"] {
                        set(&mut s, k, b.clone());
                    }
                }
                for (a, k) in [("fo:border-left", "bl"), ("fo:border-right", "br"), ("fo:border-top", "bt"), ("fo:border-bottom", "bb")] {
                    if let Some(v) = cp.att(a) {
                        set(&mut s, k, read_border(Some(v)));
                    }
                }
                if let Some(va) = cp.att("style:vertical-align") {
                    set(&mut s, "va", matches!(va, "top" | "middle" | "bottom").then(|| J::Str(va.into())));
                }
                if let Some(wr) = cp.att("fo:wrap-option") {
                    set(&mut s, "wrap", (wr == "wrap").then_some(J::Bool(true)));
                }
                if let Some(rot) = cp.att("style:rotation-angle") {
                    let n = js::number(rot);
                    if n != 0.0 && !n.is_nan() {
                        let r = js::round(n) % 360.0;
                        let r = if r > 180.0 { r - 360.0 } else { r };
                        set(&mut s, "rot", (!(r > 90.0 || r < -90.0)).then_some(J::Num(r)));
                    }
                }
            }
            if let Some(pp) = st.kid("style:paragraph-properties") {
                if let Some(ta) = pp.att("fo:text-align") {
                    let v = match ta {
                        "center" => Some("center"),
                        "end" | "right" => Some("right"),
                        "justify" => Some("justify"),
                        "start" | "left" => Some("left"),
                        _ => None,
                    };
                    set(&mut s, "ha", v.map(|x| J::Str(x.into())));
                }
                if let Some(ml) = pp.att("fo:margin-left") {
                    let v = length_to_pt(Some(ml)).filter(|v| *v > 1.0);
                    set(&mut s, "ind", v.map(|v| J::Num(js::round(v / 9.0).max(1.0))));
                }
            }
            if let Some(ds) = st.att("style:data-style-name") {
                let nf = self.nf(Some(ds), 0).filter(|x| !x.is_empty());
                set(&mut s, "nf", nf.map(J::Str));
            }
            if st.kids("style:map").next().is_some() {
                warn_map = true;
            }
        }
        if warn_map && !self.map_warned {
            self.map_warned = true;
            warn.add("Conditional cell styles (style:map) were not imported; base formatting was kept.".into());
        }
        let ha_left = s.iter().any(|x| x.0 == "ha" && x.1.as_ref().and_then(J::str) == Some("left"));
        let ind = s.iter().any(|x| x.0 == "ind" && x.1.as_ref().is_some_and(J::truthy));
        if ha_left && !ind {
            s.retain(|x| x.0 != "ha");
        }
        let props: Vec<(String, J)> = s.into_iter().filter_map(|(k, v)| v.map(|v| (k.to_string(), v))).collect();
        let out = wb.intern(props);
        self.cache.insert(name.to_string(), out);
        out
    }
}

// ------------------------------------------------------------------------------------------- reading

struct Item<'r> {
    el: &'r El<'r>,
    c: f64,
    rep: f64,
    info: Info,
}
struct Info {
    vt: Option<String>,
    formula: Option<String>,
    paras: Vec<String>,
    ann: bool,
    has_content: bool,
    style_name: Option<String>,
}

struct Table {
    si: usize,
    row: f64,
    col: f64,
    col_defaults: Vec<Option<String>>,
    merges: Vec<Rect>,
    styled_skipped: f64,
    master: Option<String>,
    print_ranges: Option<String>,
    row_breaks: Option<Vec<f64>>,
    col_breaks: Option<Vec<f64>>,
}

struct Done<'a> {
    name: String,
    scoped: Option<El<'a>>,
}

struct Reader<'a> {
    book: StyleBook<'a>,
    wb: Book,
    warn: Warn,
    null_offset: f64,
    st: Option<Table>,
    done: Vec<Done<'a>>,
}

fn get_sheet(wb: &Book, name: &str) -> Option<usize> {
    let lo = name.to_lowercase();
    wb.sheets.iter().position(|s| s.name.to_lowercase() == lo)
}

fn addr(r: f64, c: f64) -> String {
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let (r, c) = (r as u64, c as u32);
    format!("{}{}", formula::refs::col_to_name(c), r + 1)
}

fn rep_of(el: &El, a: &str) -> f64 {
    js::or(att_num(el, a), 1.0).max(1.0)
}

static COLLAPSE: LazyLock<Regex> = LazyLock::new(|| re("collapse|filter"));

impl<'a> Handler<'a> for Reader<'a> {
    fn open(&mut self, el: &El<'a>, stack: &[El<'a>]) {
        if el.q == "table:table" && stack.last().is_some_and(|p| p.q == "office:spreadsheet") {
            let mut name = el.att("table:name").filter(|n| !n.is_empty()).map_or_else(|| format!("Sheet{}", self.wb.sheets.len() + 1), str::to_string);
            if get_sheet(&self.wb, &name).is_some() {
                let base = name.clone();
                let mut n = 1;
                while get_sheet(&self.wb, &name).is_some() {
                    n += 1;
                    name = format!("{base} ({n})");
                }
            }
            let mut sh = Sheet::new(&name);
            let ts = self.book.get("table", el.att("table:style-name"));
            let tp = ts.and_then(|t| t.kid("style:table-properties"));
            if tp.is_some_and(|t| t.att("table:display") == Some("false")) {
                sh.hidden = Some(true);
            }
            let tc = tp.and_then(|t| t.att("tableooo:tab-color").filter(|x| !x.is_empty()).or_else(|| t.att("table:tab-color")));
            if let Some(tc) = tc.filter(|t| hex6(t)) {
                sh.tab_color = Some(tc.to_uppercase());
            }
            let master = ts.and_then(|t| t.att("style:master-page-name")).map(str::to_string);
            self.wb.sheets.push(sh);
            self.st = Some(Table {
                si: self.wb.sheets.len() - 1,
                row: 0.0,
                col: 0.0,
                col_defaults: Vec::new(),
                merges: Vec::new(),
                styled_skipped: 0.0,
                master,
                print_ranges: el.att("table:print-ranges").map(str::to_string),
                row_breaks: None,
                col_breaks: None,
            });
        }
    }

    fn close(&mut self, el: &El<'a>, stack: &[El<'a>]) -> bool {
        let q = el.q;
        if q == "office:automatic-styles" && stack.last().is_some_and(|p| p.q == "office:document-content") {
            self.book.add(Some(el));
            return true;
        }
        if q == "table:calculation-settings" {
            let dv = el.kid("table:null-date").and_then(|n| n.att("table:date-value"));
            if let Some(dv) = dv.filter(|d| !d.is_empty() && !d.starts_with("1899-12-30")) {
                if let Some(base) = iso_to_serial(dv) {
                    self.null_offset = base;
                }
            }
            return false;
        }
        if self.st.is_none() {
            return false;
        }
        match q {
            "table:table-column" => {
                self.read_column(el);
                return true;
            }
            "table:table-row" => {
                self.read_row(el);
                return true;
            }
            "table:table" => {
                // a table closed inside the sheet's table (a damaged file) ends the sheet; what the sheet holds
                // is read from the sheet's own element, as the page does (its children so far)
                let outer = (1..stack.len()).rev().find(|&i| stack[i].q == "table:table" && stack[i - 1].q == "office:spreadsheet");
                self.finish_table(outer.map_or(el, |i| &stack[i]));
                return true;
            }
            _ => {}
        }
        if matches!(q, "table:shapes" | "draw:frame" | "draw:custom-shape" | "draw:g") {
            let name = self.sheet_name();
            if stack.iter().any(|s| s.q == "table:table-cell") && q != "table:shapes" {
                self.warn.add(format!("Skipped a drawing/chart/image anchored in {name} (not supported)."));
                return true;
            }
            if q == "table:shapes" {
                self.warn.add(format!("Skipped drawings/charts/images on {name} (not supported)."));
                return true;
            }
        }
        false
    }
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss, clippy::cast_precision_loss)]
impl<'a> Reader<'a> {
    fn sheet_name(&self) -> String {
        self.st.as_ref().map_or(String::new(), |t| self.wb.sheets[t.si].name.clone())
    }

    fn col_default(&self, c: f64) -> Option<&str> {
        let t = self.st.as_ref()?;
        if c < 0.0 || c.fract() != 0.0 {
            return None;
        }
        t.col_defaults.get(c as usize).and_then(|x| x.as_deref())
    }

    fn read_column(&mut self, el: &El) {
        let rep = rep_of(el, "table:number-columns-repeated");
        let t = self.st.as_mut().expect("table");
        let c0 = t.col;
        let end = f64::from(MAX_COLS).min(c0 + rep);
        t.col = c0 + rep;
        let si = t.si;
        let cs = self.book.get("table-column", el.att("table:style-name"));
        let cp = cs.and_then(|c| c.kid("style:table-column-properties"));
        let w = cp.and_then(|c| c.att("style:column-width")).filter(|w| !w.is_empty());
        let px = w.and_then(|w| length_to_px(Some(w)));
        let brk = cp.is_some_and(|c| c.att("fo:break-before") == Some("page"));
        let hidden = COLLAPSE.is_match(el.att("table:visibility").unwrap_or(""));
        let dname = el.att("table:default-cell-style-name");
        let def_style = self.book.cell(dname, &mut self.wb, &mut self.warn);
        let bounded = rep <= 4096.0 || end - c0 <= 4096.0;
        let t = self.st.as_mut().expect("table");
        let dval = dname.filter(|d| !d.is_empty()).map(str::to_string);
        let mut c = c0;
        while c < end {
            let ci = c as usize;
            if t.col_defaults.len() <= ci {
                t.col_defaults.resize(ci + 1, None);
            }
            t.col_defaults[ci].clone_from(&dval);
            if !bounded && c >= c0 + 1.0 {
                break;
            }
            let sh = &mut self.wb.sheets[si];
            if let Some(px) = px.filter(|p| (p - 64.0).abs() > 1.0) {
                sh.col_widths.insert(ci as u32, px);
            }
            if hidden {
                sh.hidden_cols.insert(ci as u32);
            }
            if let Some(d) = def_style {
                sh.col_styles.insert(ci as u32, d);
            }
            c += 1.0;
        }
        if !bounded && (px.is_some() || hidden || def_style.is_some()) {
            let first = t.col_defaults.get(c0 as usize).cloned().flatten();
            let mut c = c0 + 1.0;
            while c < end {
                let ci = c as usize;
                if t.col_defaults.len() <= ci {
                    t.col_defaults.resize(ci + 1, None);
                }
                t.col_defaults[ci].clone_from(&first);
                c += 1.0;
            }
        }
        if brk && c0 > 0.0 {
            t.col_breaks.get_or_insert_with(Vec::new).push(c0);
        }
    }

    fn cell_info(&self, ce: &El, c: f64) -> Info {
        let vt = ce.att("office:value-type").filter(|x| !x.is_empty()).or_else(|| ce.att("calcext:value-type")).map(str::to_string);
        let formula = ce.att("table:formula").map(str::to_string);
        let paras = paras_text(ce);
        let ann = ce.kid("office:annotation").is_some();
        let has_content = vt.as_deref().is_some_and(|v| !v.is_empty()) || formula.as_deref().is_some_and(|f| !f.is_empty()) || !paras.is_empty() || ann;
        let style_name = ce.att("table:style-name").filter(|x| !x.is_empty()).map(str::to_string).or_else(|| self.col_default(c).map(str::to_string));
        Info { vt, formula, paras, ann, has_content, style_name }
    }

    /// `buildCell` -> the cell, its formula (parsed) when it has one.
    fn build_cell(&mut self, ce: &El, info: &Info, r: f64, c: f64) -> Option<(Cell, Option<formula::parse::Node>)> {
        let style = self.book.cell(info.style_name.as_deref(), &mut self.wb, &mut self.warn);
        let vt = info.vt.as_deref().unwrap_or("");
        let calc_vt = ce.att("calcext:value-type");
        let name = self.sheet_name();
        let mut v: Option<Value> = None;
        match vt {
            "float" | "percentage" | "currency" => {
                let x = js::parse_float(ce.att("office:value").unwrap_or("undefined"));
                if !x.is_nan() {
                    let mut x = x;
                    if self.null_offset != 0.0 && self.wb.nf(style).is_some_and(numfmt::format::is_date_code) {
                        x += self.null_offset;
                    }
                    v = Some(Value::Num(x));
                }
            }
            "date" => {
                v = Some(if let Some(x) = iso_to_serial(ce.att("office:date-value").unwrap_or("")) {
                    Value::Num(x)
                } else {
                    self.warn.add(format!("Unreadable date in {name}!{} kept as text.", addr(r, c)));
                    Value::Str(info.paras.join("\n"))
                });
            }
            "time" => {
                v = Some(match duration_to_fraction(ce.att("office:time-value").unwrap_or("")) {
                    Some(x) => Value::Num(x),
                    None => Value::Str(info.paras.join("\n")),
                });
            }
            "boolean" => {
                let b = ce.att("office:boolean-value");
                v = Some(Value::Bool(b == Some("true") || b == Some("1")));
            }
            _ => {
                if vt == "string" || !info.paras.is_empty() {
                    let sv = ce.att("office:string-value").map_or_else(|| info.paras.join("\n"), str::to_string);
                    let t = numfmt::input::js_trim(&sv);
                    v = Some(if calc_vt == Some("error") && numfmt::input::ERRORS.contains(&t) { Value::Err(t.to_string()) } else { Value::Str(sv) });
                }
            }
        }
        let mut f = None;
        if let Some(text) = info.formula.as_deref().filter(|x| !x.is_empty()) {
            match from_open_formula(text).and_then(|t| formula_of(&t)) {
                Ok(n) => f = Some(n),
                Err(e) => self.warn.add(format!("Formula not supported in {name}!{}: {text} (kept its last value: {e})", addr(r, c))),
            }
        }
        let mut cell = Cell::default();
        if f.is_none() {
            if let Some(x) = v.clone().filter(|x| !matches!(x, Value::Str(s) if s.is_empty())) {
                cell.v = Some(x);
            }
        }
        let mut s = style;
        if f.is_none() {
            if let Some(Value::Num(x)) = v {
                if self.wb.nf(s).is_none_or(str::is_empty) {
                    let nf = match vt {
                        "date" => Some(if x % 1.0 == 0.0 { "yyyy-mm-dd" } else { "yyyy-mm-dd h:mm:ss" }),
                        "time" => Some(if x.abs() >= 1.0 { "[h]:mm:ss" } else { "h:mm:ss" }),
                        "percentage" => Some("0%"),
                        _ => None,
                    };
                    if let Some(nf) = nf {
                        s = self.wb.merge(s, &[("nf", J::Str(nf.into()))]);
                    }
                }
            }
        }
        if let Some(s) = s {
            cell.s = CellStyle::Id(s);
        }
        if info.ann {
            if let Some(a) = ce.kid("office:annotation") {
                let note = paras_text(a).join("\n");
                if !note.is_empty() {
                    cell.n = Some(note);
                }
            }
        }
        if let Some(n) = &f {
            cell.f = Some(n.to_string());
        }
        (cell.f.is_some() || cell.v.is_some() || s.is_some() || cell.n.is_some()).then_some((cell, f))
    }

    fn row_has_content(el: &El) -> bool {
        el.els().any(|ce| {
            ce.q.ends_with("table-cell")
                && (ce.att("office:value-type").is_some_and(|x| !x.is_empty())
                    || ce.att("table:formula").is_some_and(|x| !x.is_empty())
                    || !paras_text(ce).is_empty())
        })
    }

    fn read_row(&mut self, el: &El) {
        let rep = rep_of(el, "table:number-rows-repeated");
        let max_r = f64::from(MAX_ROWS);
        let max_c = f64::from(MAX_COLS);
        let (r0, si) = {
            let t = self.st.as_mut().expect("table");
            let r0 = t.row;
            t.row = r0 + rep;
            (r0, t.si)
        };
        let sname = self.wb.sheets[si].name.clone();
        if r0 >= max_r {
            if Self::row_has_content(el) {
                self.warn.add(format!("Rows beyond {MAX_ROWS} in {sname} were not imported."));
            }
            return;
        }
        let rs = self.book.get("table-row", el.att("table:style-name"));
        let rp = rs.and_then(|r| r.kid("style:table-row-properties"));
        let optimal = rp.is_some_and(|r| r.att("style:use-optimal-row-height") == Some("true"));
        let hgt = rp.filter(|_| !optimal).and_then(|r| r.att("style:row-height")).filter(|h| !h.is_empty());
        let px = hgt.and_then(|h| length_to_px(Some(h)));
        let hidden = COLLAPSE.is_match(el.att("table:visibility").unwrap_or(""));
        if rp.is_some_and(|r| r.att("fo:break-before") == Some("page")) && r0 > 0.0 {
            self.st.as_mut().expect("table").row_breaks.get_or_insert_with(Vec::new).push(r0);
        }
        let mut items: Vec<Item<'_>> = Vec::new();
        let mut c = 0.0;
        let mut any = false;
        for ce in el.els() {
            if ce.q != "table:table-cell" && ce.q != "table:covered-table-cell" {
                continue;
            }
            let crep = rep_of(ce, "table:number-columns-repeated");
            let info = self.cell_info(ce, c);
            if info.has_content {
                any = true;
            }
            items.push(Item { el: ce, c, rep: crep, info });
            c += crep;
        }
        let rows = rep.min(max_r - r0);
        let meta_rows = if any || rows <= 10000.0 { rows } else { 0.0 };
        if !any && rows > 10000.0 && (px.is_some() || hidden) {
            self.warn.add(format!("Row height/visibility for {} empty repeated rows in {sname} was not imported.", js::num_str(rows)));
        }
        {
            let sh = &mut self.wb.sheets[si];
            let mut r = r0;
            while r < r0 + meta_rows {
                if let Some(px) = px.filter(|p| (p - 20.0).abs() > 1.0) {
                    sh.row_heights.insert(r as u32, px);
                }
                if hidden {
                    sh.hidden_rows.insert(r as u32);
                }
                r += 1.0;
            }
        }
        let n_items = items.len();
        for (k, it) in items.iter().enumerate() {
            let info = &it.info;
            if it.c >= max_c {
                if info.has_content {
                    self.warn.add(format!("Columns beyond {MAX_COLS} in {sname} were not imported."));
                }
                continue;
            }
            let c_end = max_c.min(it.c + it.rep);
            if !info.has_content {
                let Some(sn) = it.el.att("table:style-name").filter(|s| !s.is_empty()) else { continue };
                if Some(sn) == self.col_default(it.c) {
                    continue;
                }
                let Some(style) = self.book.cell(Some(sn), &mut self.wb, &mut self.warn) else { continue };
                let count = (c_end - it.c) * rows;
                let trailing = k == n_items - 1 && c_end >= 1024.0;
                let sh = &mut self.wb.sheets[si];
                if trailing && it.c == 0.0 && rows <= 10000.0 {
                    let mut r = r0;
                    while r < r0 + rows {
                        sh.row_styles.insert(r as u32, style);
                        r += 1.0;
                    }
                    continue;
                }
                if count > STYLE_CAP || trailing {
                    self.st.as_mut().expect("table").styled_skipped += count;
                    continue;
                }
                let mut r = r0;
                while r < r0 + rows {
                    let mut cc = it.c;
                    while cc < c_end {
                        sh.cells.insert(key(r as u32, cc as u32), Cell { s: CellStyle::Id(style), ..Cell::default() });
                        cc += 1.0;
                    }
                    r += 1.0;
                }
                continue;
            }
            let built = self.build_cell(it.el, info, r0, it.c);
            let cs = js::or(att_num(it.el, "table:number-columns-spanned"), 1.0);
            let rsp = js::or(att_num(it.el, "table:number-rows-spanned"), 1.0);
            let span = (cs > 1.0 || rsp > 1.0) && it.el.q == "table:table-cell";
            let mut r = r0;
            while r < r0 + rows {
                let mut cc = it.c;
                while cc < c_end {
                    if let Some((cell, f)) = &built {
                        let mut copy = cell.clone();
                        if let (Some(f), true) = (f, r != r0 || cc != it.c) {
                            copy.f = Some(f.translate((r - r0) as i64, (cc - it.c) as i64).to_string());
                        }
                        self.wb.sheets[si].cells.insert(key(r as u32, cc as u32), copy);
                    }
                    if span {
                        self.st.as_mut().expect("table").merges.push(Rect {
                            r1: r,
                            c1: cc,
                            r2: (max_r - 1.0).min(r + rsp - 1.0),
                            c2: (max_c - 1.0).min(cc + cs - 1.0),
                        });
                    }
                    cc += 1.0;
                }
                r += 1.0;
            }
        }
        // merges declared on empty anchors
        for it in &items {
            if it.info.has_content || it.el.q != "table:table-cell" {
                continue;
            }
            let cs = js::or(att_num(it.el, "table:number-columns-spanned"), 1.0);
            let rsp = js::or(att_num(it.el, "table:number-rows-spanned"), 1.0);
            if (cs > 1.0 || rsp > 1.0) && it.rep * rows <= STYLE_CAP {
                let t = self.st.as_mut().expect("table");
                let mut r = r0;
                while r < r0 + rows {
                    let mut cc = it.c;
                    while cc < max_c.min(it.c + it.rep) {
                        t.merges.push(Rect {
                            r1: r,
                            c1: cc,
                            r2: (max_r - 1.0).min(r + rsp - 1.0),
                            c2: (max_c - 1.0).min(cc + cs - 1.0),
                        });
                        cc += 1.0;
                    }
                    r += 1.0;
                }
            }
        }
    }

    fn finish_table(&mut self, el: &El<'a>) {
        let Some(t) = self.st.take() else { return };
        let si = t.si;
        let name = self.wb.sheets[si].name.clone();
        self.wb.sheets[si].merges = t.merges;
        if t.styled_skipped != 0.0 {
            self.warn.add(format!(
                "Formatting on {} empty cells in {name} was not imported (very large repeated ranges).",
                js::num_str(t.styled_skipped)
            ));
        }
        let mut ps: Vec<(String, J)> = Vec::new();
        let nums = |mut v: Vec<f64>| {
            v.sort_by(f64::total_cmp);
            J::Arr(v.into_iter().map(J::Num).collect())
        };
        if let Some(b) = t.row_breaks {
            ps.push(("rowBreaks".into(), nums(b)));
        }
        if let Some(b) = t.col_breaks {
            ps.push(("colBreaks".into(), nums(b)));
        }
        if let Some(pr) = t.print_ranges.as_deref() {
            static TO_BANG: LazyLock<Regex> = LazyLock::new(|| re(r"^[^\n\r\x{2028}\x{2029}]*!"));
            let mut areas = Vec::new();
            for p in split_ranges(pr) {
                match of_ref_to_ours(&p) {
                    Ok(txt) => {
                        let bare = TO_BANG.replace(&txt, "").replace('$', "");
                        if let Some(rr) = formula::refs::parse_range(&bare) {
                            areas.push(J::Obj(vec![
                                ("r1".into(), J::Num(f64::from(rr.r1))),
                                ("c1".into(), J::Num(f64::from(rr.c1))),
                                ("r2".into(), J::Num(f64::from(rr.r2))),
                                ("c2".into(), J::Num(f64::from(rr.c2))),
                            ]));
                        }
                    }
                    Err(_) => self.warn.add(format!("Print range ignored on {name}: {p}")),
                }
            }
            if !areas.is_empty() {
                ps.push(("printArea".into(), J::Arr(areas)));
            }
        }
        for (k, v) in self.read_page_layout(t.master.as_deref()) {
            if let Some(e) = ps.iter_mut().find(|x| x.0 == k) {
                e.1 = v;
            } else {
                ps.push((k, v));
            }
        }
        if !ps.is_empty() {
            self.wb.sheets[si].page_setup = Some(J::Obj(ps));
        }
        let scoped = el.kid("table:named-expressions").cloned();
        if el.kids("table:table-source").next().is_some() {
            self.warn.add(format!("Linked table source on {name} is not supported; values were imported."));
        }
        self.done.push(Done { name, scoped });
    }

    /// `readPageLayout`: page setup fields from the table's master page (only non-default values).
    fn read_page_layout(&mut self, master: Option<&str>) -> Vec<(String, J)> {
        let mut ps: Vec<(String, J)> = Vec::new();
        let Some(mp) = master.filter(|m| !m.is_empty()).and_then(|m| self.book.master_pages.get(m)) else { return ps };
        let pl = self.book.page_layouts.get(nm(mp.att("style:page-layout-name")));
        let pp = pl.and_then(|p| p.kid("style:page-layout-properties"));
        let mut warn = None;
        if let Some(pp) = pp {
            let w = length_to_in(pp.att("fo:page-width"));
            let h = length_to_in(pp.att("fo:page-height"));
            let truthy = |x: Option<f64>| x.is_some_and(|v| v != 0.0 && !v.is_nan());
            if truthy(w) && truthy(h) {
                if let Some(p) = paper_for(w.unwrap_or(0.0), h.unwrap_or(0.0)).filter(|p| *p != "letter") {
                    ps.push(("paper".into(), J::Str(p.into())));
                }
            }
            let o = pp.att("style:print-orientation").filter(|x| !x.is_empty());
            if o == Some("landscape") || (o.is_none() && truthy(w) && truthy(h) && w > h) {
                ps.push(("orientation".into(), J::Str("landscape".into())));
            }
            let mut m: [Option<f64>; 4] = [None; 4];
            let mut any_m = false;
            for (i, a) in ["fo:margin-top", "fo:margin-bottom", "fo:margin-left", "fo:margin-right"].iter().enumerate() {
                if let Some(v) = length_to_in(pp.att(a)) {
                    m[i] = Some(js::round(v * 100.0) / 100.0);
                    any_m = true;
                }
            }
            let hs = mp.kid("style:header");
            let fs = mp.kid("style:footer");
            let hdr = |which: &str| pl.and_then(|p| p.kid(which)).and_then(|e| e.kid("style:header-footer-properties"));
            let hp = hdr("style:header-style");
            let fp = hdr("style:footer-style");
            if any_m {
                let size = |p: &El, edge: &str| {
                    js::or(js::or(length_to_in(p.att("svg:height")).unwrap_or(0.0), length_to_in(p.att("fo:min-height")).unwrap_or(0.0)), 0.0)
                        + js::or(length_to_in(p.att(edge)).unwrap_or(0.0), 0.0)
                };
                let hh = hp.map(|p| size(p, "fo:margin-bottom"));
                let fh = fp.map(|p| size(p, "fo:margin-top"));
                let mut mg = [0.75, 0.75, 0.7, 0.7, 0.3, 0.3];
                let shown = |e: Option<&El>| e.is_some_and(|e| e.att("style:display") != Some("false"));
                let tr = |x: Option<f64>| x.filter(|v| *v != 0.0 && !v.is_nan());
                if let Some(top) = m[0] {
                    if let (true, Some(hh)) = (shown(hs), tr(hh)) {
                        mg[4] = top;
                        mg[0] = js::round((top + hh) * 100.0) / 100.0;
                    } else {
                        mg[0] = top;
                    }
                }
                if let Some(bottom) = m[1] {
                    if let (true, Some(fh)) = (shown(fs), tr(fh)) {
                        mg[5] = bottom;
                        mg[1] = js::round((bottom + fh) * 100.0) / 100.0;
                    } else {
                        mg[1] = bottom;
                    }
                }
                if let Some(l) = m[2] {
                    mg[2] = l;
                }
                if let Some(r) = m[3] {
                    mg[3] = r;
                }
                let def = [0.75, 0.75, 0.7, 0.7, 0.3, 0.3];
                if mg.iter().zip(def).any(|(a, b)| (a - b).abs() > 0.005) {
                    let keys = ["top", "bottom", "left", "right", "header", "footer"];
                    ps.push(("margins".into(), J::Obj(keys.iter().zip(mg).map(|(k, v)| ((*k).to_string(), J::Num(v))).collect())));
                }
            }
            if let Some(sc) = pp.att("style:scale-to").filter(|x| !x.is_empty()) {
                let v = js::round(js::parse_float(sc));
                if v != 0.0 && !v.is_nan() && v != 100.0 {
                    ps.push(("scale".into(), J::Num(v.clamp(10.0, 400.0))));
                }
            }
            let sx = pp.att("style:scale-to-X");
            let sy = pp.att("style:scale-to-Y");
            if sx.is_some() || sy.is_some() {
                ps.push(("fitToPage".into(), J::Bool(true)));
                ps.push(("fitWidth".into(), J::Num(js::or(sx.map_or(f64::NAN, js::number), 0.0))));
                ps.push(("fitHeight".into(), J::Num(js::or(sy.map_or(f64::NAN, js::number), 0.0))));
            }
            if let Some(spp) = pp.att("style:scale-to-pages").filter(|x| !x.is_empty()) {
                warn = Some(format!("Page scaling \"fit to {spp} pages\" was approximated as fit to width."));
                set_key(&mut ps, "fitToPage", J::Bool(true));
                set_key(&mut ps, "fitWidth", J::Num(js::or(js::number(spp), 1.0)));
                set_key(&mut ps, "fitHeight", J::Num(0.0));
            }
            let pr = pp.att("style:print").unwrap_or("");
            let words: Vec<&str> = split_js_ws(pr);
            if words.contains(&"grid") {
                ps.push(("gridlines".into(), J::Bool(true)));
            }
            if words.contains(&"headers") {
                ps.push(("headings".into(), J::Bool(true)));
            }
            let tc = pp.att("style:table-centering");
            if tc == Some("horizontal") || tc == Some("both") {
                ps.push(("centerH".into(), J::Bool(true)));
            }
            if tc == Some("vertical") || tc == Some("both") {
                ps.push(("centerV".into(), J::Bool(true)));
            }
            if pp.att("style:print-page-order") == Some("ltr") {
                ps.push(("pageOrder".into(), J::Str("overThenDown".into())));
            }
            if let Some(fpn) = pp.att("style:first-page-number").filter(|x| !x.is_empty() && *x != "continue") {
                let n = js::number(fpn);
                if n != 0.0 && !n.is_nan() {
                    ps.push(("firstPageNumber".into(), J::Num(n)));
                }
            }
        }
        if let Some(w) = warn {
            self.warn.add(w);
        }
        let hf = |el: Option<&El>| -> Option<[String; 3]> {
            let el = el?;
            if el.att("style:display") == Some("false") {
                return None;
            }
            let (rl, rc, rr) = (el.kid("style:region-left"), el.kid("style:region-center"), el.kid("style:region-right"));
            let o = if rl.is_some() || rc.is_some() || rr.is_some() {
                [hf_text(rl), hf_text(rc), hf_text(rr)]
            } else {
                [String::new(), hf_text(Some(el)), String::new()]
            };
            (!o[0].is_empty() || !o[1].is_empty() || !o[2].is_empty()).then_some(o)
        };
        let obj = |o: [String; 3]| J::Obj(vec![("left".into(), J::Str(o[0].clone())), ("center".into(), J::Str(o[1].clone())), ("right".into(), J::Str(o[2].clone()))]);
        if let Some(h) = hf(mp.kid("style:header")) {
            if !(h[1] == "&[Tab]" && h[0].is_empty() && h[2].is_empty()) {
                ps.push(("header".into(), obj(h)));
            }
        }
        if let Some(f) = hf(mp.kid("style:footer")) {
            if !(f[1] == "Page &[Page]" && f[0].is_empty() && f[2].is_empty()) {
                ps.push(("footer".into(), obj(f)));
            }
        }
        ps
    }
}

fn set_key(ps: &mut Vec<(String, J)>, k: &str, v: J) {
    if let Some(e) = ps.iter_mut().find(|x| x.0 == k) {
        e.1 = v;
    } else {
        ps.push((k.to_string(), v));
    }
}

/// `s.split(/\s+/)`.
fn split_js_ws(s: &str) -> Vec<&str> {
    static SP: LazyLock<Regex> = LazyLock::new(|| re("[WS]+"));
    SP.split(s).collect()
}

pub(crate) const PAPERS: [(&str, f64, f64); 9] = [
    ("letter", 8.5, 11.0),
    ("legal", 8.5, 14.0),
    ("tabloid", 11.0, 17.0),
    ("executive", 7.25, 10.5),
    ("a3", 11.69, 16.54),
    ("a4", 8.27, 11.69),
    ("a5", 5.83, 8.27),
    ("b4", 10.12, 14.33),
    ("b5", 7.17, 10.12),
];

fn paper_for(w: f64, h: f64) -> Option<&'static str> {
    let (a, b) = (w.min(h), w.max(h));
    let mut best = "letter";
    let mut bd = f64::INFINITY;
    for (k, x, y) in PAPERS {
        let d = (x - a).abs() + (y - b).abs();
        if d < bd {
            bd = d;
            best = k;
        }
    }
    (bd < 0.3).then_some(best)
}

fn hf_text(el: Option<&El>) -> String {
    fn walk(x: &El) -> String {
        let mut s = String::new();
        for k in &x.c {
            match k {
                xml::Child::Text(t) => s.push_str(t),
                xml::Child::El(k) => match k.q {
                    "text:page-number" => s.push_str("&[Page]"),
                    "text:page-count" => s.push_str("&[Pages]"),
                    "text:date" => s.push_str("&[Date]"),
                    "text:time" => s.push_str("&[Time]"),
                    "text:file-name" => s.push_str(if k.att("text:display") == Some("full") { "&[Path]&[File]" } else { "&[File]" }),
                    "text:sheet-name" => s.push_str("&[Tab]"),
                    "text:title" => s.push_str(&text_of(k)),
                    "text:s" => s.push_str(&" ".repeat(js::repeat_count(js::or(att_num(k, "text:c"), 1.0)))),
                    "text:tab" => s.push('\t'),
                    "text:line-break" => s.push('\n'),
                    _ => s.push_str(&walk(k)),
                },
            }
        }
        s
    }
    let Some(el) = el else { return String::new() };
    el.kids("text:p").map(walk).collect::<Vec<_>>().join("\n")
}

/// `splitRanges`: space-separated range addresses (spaces inside quotes kept).
fn split_ranges(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut q = false;
    for ch in s.chars() {
        if ch == '\'' {
            q = !q;
        }
        if ch == ' ' && !q {
            if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
            continue;
        }
        cur.push(ch);
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// `wb.defineName(name, text, scope)`.
fn define_name(wb: &mut Book, name: &str, text: &str, scope: Option<&str>) -> Result<(), String> {
    static OK: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z_\\][A-Za-z0-9_.]*$"));
    static RC: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^R[0-9]*C[0-9]*$"));
    let up = name.to_uppercase();
    if !OK.is_match(name) || formula::refs::parse_range(name).is_some() || up == "TRUE" || up == "FALSE" || RC.is_match(name) {
        return Err(format!("Invalid name: {name}"));
    }
    let ast = formula_of(&format!("={}", text.strip_prefix('=').unwrap_or(text)))?;
    let k = scope.map_or(String::new(), |s| s.to_lowercase() + "!") + &up;
    wb.names.insert(k, Name { name: name.to_string(), formula: ast.to_string(), sheet: scope.map(str::to_string) });
    Ok(())
}

fn read_names(wb: &mut Book, ne: Option<&El>, scope: Option<&str>, warn: &mut Warn) {
    let Some(ne) = ne else { return };
    for el in ne.els() {
        let Some(name) = el.att("table:name").filter(|n| !n.is_empty()) else { continue };
        let text = if el.q == "table:named-range" {
            let parts = split_ranges(el.att("table:cell-range-address").unwrap_or(""));
            if parts.len() == 1 {
                of_ref_to_ours(&parts[0])
            } else {
                Err("multiple ranges".into())
            }
        } else if el.q == "table:named-expression" {
            from_open_formula(el.att("table:expression").unwrap_or(""))
        } else {
            continue;
        };
        if let Err(e) = text.and_then(|t| define_name(wb, name, &t, scope.filter(|s| !s.is_empty()))) {
            warn.add(format!("Skipped named range {name} ({e})."));
        }
    }
}

fn read_settings(wb: &mut Book, doc: &El) {
    let Some(views) = doc.find_deep("config:config-item-map-indexed") else { return };
    let Some(entry) = views.find_deep("config:config-item-map-entry") else { return };
    let val = |el: &El, name: &str| el.kids("config:config-item").find(|x| x.att("config:name") == Some(name)).map(text_of);
    let active = val(entry, "ActiveTable");
    let grid_global = val(entry, "ShowGrid");
    let tables = entry.kids("config:config-item-map-named").find(|x| x.att("config:name") == Some("Tables"));
    if let Some(tables) = tables {
        for te in tables.kids("config:config-item-map-entry") {
            let Some(si) = te.att("config:name").and_then(|n| get_sheet(wb, n)) else { continue };
            let sh = &mut wb.sheets[si];
            let num = |k: &str| js::or(val(te, k).map_or(f64::NAN, |v| js::number(&v)), 0.0);
            if val(te, "HorizontalSplitMode").as_deref() == Some("2") {
                sh.freeze_cols = num("HorizontalSplitPosition").max(0.0);
            }
            if val(te, "VerticalSplitMode").as_deref() == Some("2") {
                sh.freeze_rows = num("VerticalSplitPosition").max(0.0);
            }
            let g = val(te, "ShowGrid");
            if g.as_deref() == Some("false") || (g.is_none() && grid_global.as_deref() == Some("false")) {
                sh.show_grid = false;
            }
            let z = val(te, "ZoomValue").map_or(f64::NAN, |v| js::number(&v));
            if z != 0.0 && !z.is_nan() && z != 100.0 {
                sh.zoom = (z / 100.0).clamp(0.1, 4.0);
            }
        }
    } else if grid_global.as_deref() == Some("false") {
        for s in &mut wb.sheets {
            s.show_grid = false;
        }
    }
    if let Some(a) = active.filter(|a| !a.is_empty()) {
        if let Some(i) = get_sheet(wb, &a) {
            #[allow(clippy::cast_precision_loss)]
            {
                wb.active_sheet = i as f64;
            }
        }
    }
}

/// The files of a zip package, in the order listed (a repeated name: its last entry).
struct Package {
    names: Vec<String>,
    files: HashMap<String, Vec<u8>>,
}

fn unzip(bytes: &[u8]) -> Result<Package, String> {
    let mut z = zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(|_| "Not a zip file".to_string())?;
    let mut names = Vec::new();
    let mut files = HashMap::new();
    for i in 0..z.len() {
        let mut f = z.by_index_raw(i).map_err(|e| format!("Corrupt zip entry: {e}"))?;
        let name = f.name().to_string();
        if name.ends_with('/') {
            continue;
        }
        if f.encrypted() {
            return Err("Encrypted zip entries are not supported".into());
        }
        match f.compression() {
            zip::CompressionMethod::Stored | zip::CompressionMethod::Deflated => {}
            other => return Err(format!("Unsupported zip compression method {other:?}")),
        }
        let method_deflated = f.compression() == zip::CompressionMethod::Deflated;
        let mut raw = Vec::with_capacity(usize::try_from(f.compressed_size()).unwrap_or(0));
        f.read_to_end(&mut raw).map_err(|_| format!("Corrupt zip entry: {name}"))?;
        let data = if method_deflated {
            let mut out = Vec::with_capacity(usize::try_from(f.size()).unwrap_or(0));
            flate2::read::DeflateDecoder::new(&raw[..]).read_to_end(&mut out).map_err(|e| format!("inflate: {e}"))?;
            out
        } else {
            raw
        };
        if !files.contains_key(&name) {
            names.push(name.clone());
        }
        files.insert(name, data);
    }
    if names.is_empty() && z.is_empty() {
        return Err("Not a zip file".into());
    }
    Ok(Package { names, files })
}

fn utf8(b: &[u8]) -> String {
    io_native::text::decode_utf8(b, 0, b.len())
}

/// Reads an .ods package: the `.osheet` document `OX.Native.serialize(OX.ODS.read(bytes))` gives, and the
/// import notes.
///
/// # Errors
/// The messages `OX.ODS.read` throws (`Not an OpenDocument spreadsheet ...`, zip errors).
pub fn read(bytes: &[u8]) -> Result<(Book, Vec<String>), String> {
    js::take_thrown();
    let pkg = unzip(bytes)?;
    if let Some(mt) = pkg.files.get("mimetype") {
        let mt = utf8(mt);
        let mt = numfmt::input::js_trim(&mt);
        if !mt.is_empty() && mt != MIME && !mt.contains("opendocument.spreadsheet-template") {
            return Err(format!("Not an OpenDocument spreadsheet ({mt})"));
        }
    }
    let Some(content) = pkg.files.get("content.xml") else {
        return Err("Not an OpenDocument spreadsheet (content.xml missing)".into());
    };
    let styles_src = pkg.files.get("styles.xml").map(|b| utf8(b));
    let content_src = utf8(content);
    let mut rd = Reader { book: StyleBook::default(), wb: Book::new(), warn: Warn::default(), null_offset: 0.0, st: None, done: Vec::new() };
    let styles_doc;
    if let Some(sx) = &styles_src {
        styles_doc = xml::parse(sx, &mut xml::NoHandler);
        let doc = &styles_doc;
        let ds = doc.find_deep("office:document-styles");
        rd.book.add(ds.and_then(|d| d.kid("office:styles")));
        rd.book.add(ds.and_then(|d| d.kid("office:automatic-styles")));
        rd.book.add(ds.and_then(|d| d.kid("office:master-styles")));
    }
    let content = xml::parse(&content_src, &mut rd);
    if rd.wb.sheets.is_empty() {
        rd.wb.sheets.push(Sheet::new("Sheet1"));
    }
    let doc_el = content.kid("office:document-content");
    if let Some(sp) = doc_el.and_then(|d| d.find_deep("office:spreadsheet")) {
        if sp.kid("table:content-validations").is_some() {
            rd.warn.add("Data validation rules were not imported (not supported for .ods yet).".into());
        }
        if sp.kid("table:data-pilot-tables").is_some() {
            rd.warn.add("Pivot tables (DataPilot) were not imported; their values are kept as cells.".into());
        }
        if sp.kid("table:database-ranges").is_some() {
            rd.warn.add("Database ranges / AutoFilters were not imported.".into());
        }
        if sp.find_deep("calcext:conditional-formats").is_some() {
            rd.warn.add("Conditional formatting was not imported (not supported for .ods yet).".into());
        }
        read_names(&mut rd.wb, sp.kid("table:named-expressions"), None, &mut rd.warn);
    }
    let done = std::mem::take(&mut rd.done);
    for t in &done {
        if let Some(ne) = &t.scoped {
            read_names(&mut rd.wb, Some(ne), Some(&t.name), &mut rd.warn);
        }
    }
    // what the page would have thrown so far fails the read
    if let Some(e) = js::take_thrown() {
        return Err(e);
    }
    if let Some(s) = pkg.files.get("settings.xml") {
        read_settings(&mut rd.wb, &xml::parse(&utf8(s), &mut xml::NoHandler));
        if js::take_thrown().is_some() {
            rd.warn.add("settings.xml could not be read (view settings skipped).".into());
        }
    }
    if let Some(m) = pkg.files.get("meta.xml") {
        let meta_src = utf8(m);
        let meta = xml::parse(&meta_src, &mut xml::NoHandler);
        // (the page ignores errors in the metadata: what was read before one is kept)
        if let Some(t) = meta.find_deep("dc:title") {
            let t = text_of(t);
            if js::take_thrown().is_none() {
                rd.wb.set_prop("title", J::Str(t));
                if let Some(cr) = meta.find_deep("meta:initial-creator").or_else(|| meta.find_deep("dc:creator")) {
                    let a = text_of(cr);
                    if js::take_thrown().is_none() {
                        rd.wb.set_prop("author", J::Str(a));
                    }
                }
            }
        } else if let Some(cr) = meta.find_deep("meta:initial-creator").or_else(|| meta.find_deep("dc:creator")) {
            let a = text_of(cr);
            if js::take_thrown().is_none() {
                rd.wb.set_prop("author", J::Str(a));
            }
        }
    }
    static OBJ: LazyLock<Regex> = LazyLock::new(|| re(r"^Object [0-9]+/"));
    static BASIC: LazyLock<Regex> = LazyLock::new(|| re(r"^Basic/"));
    for k in &pkg.names {
        if OBJ.is_match(k) && k.ends_with("content.xml") {
            rd.warn.add(format!("Embedded chart/object \"{}\" was not imported.", k.split('/').next().unwrap_or("")));
        }
        if BASIC.is_match(k) && std::path::Path::new(k).extension().is_some_and(|e| e == "xml") && !k.contains("script-lc") && !k.contains("dialog-lc") {
            rd.warn.add(format!("Macros ({k}) were not imported."));
        }
    }
    Ok((rd.wb, rd.warn.list))
}
