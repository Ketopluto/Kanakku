// SPDX-License-Identifier: MIT OR Apache-2.0
//! Data tools (v0 `OX.DataTools` in `js/core/flashfill.js`, ported exactly): Advanced Filter criteria and
//! matching, the cleanup transforms (trim, clean, change case), numbers stored as text, and split-column
//! parsing (delimited and fixed width).

// Port of JavaScript: exact float tests mirror it.
#![allow(clippy::float_cmp, clippy::cast_possible_truncation, clippy::cast_sign_loss, clippy::many_single_char_names)]

use std::cmp::Ordering;

use calc::Value;
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::{json, Value as J};

use crate::flashfill::{s16, string, trim, S16};
use crate::js;

// ---------- criteria ----------

/// A wildcard pattern (`*`, `?`, `~` escapes), matched whole and ignoring case as a JavaScript `/i`
/// regular expression does.
#[derive(Debug, Clone)]
pub struct Wild(Vec<Tok>);

#[derive(Debug, Clone, Copy)]
enum Tok {
    Lit(u16),
    One,
    Any,
}

/// JavaScript's `Canonicalize` for a case-insensitive, non-Unicode regular expression.
fn canon(u: u16) -> u16 {
    let Some(c) = char::from_u32(u32::from(u)) else { return u };
    let up: Vec<u16> = s16(&c.to_uppercase().collect::<String>());
    if up.len() != 1 {
        return u;
    }
    if u >= 128 && up[0] < 128 {
        return u;
    }
    up[0]
}

impl Wild {
    /// v0 `wild`.
    pub fn new(p: &[u16]) -> Self {
        let mut out = Vec::new();
        let mut i = 0;
        while i < p.len() {
            let ch = p[i];
            if ch == u16::from(b'~') && i + 1 < p.len() {
                i += 1;
                out.push(Tok::Lit(canon(p[i])));
            } else if ch == u16::from(b'*') {
                out.push(Tok::Any);
            } else if ch == u16::from(b'?') {
                out.push(Tok::One);
            } else {
                out.push(Tok::Lit(canon(ch)));
            }
            i += 1;
        }
        Self(out)
    }
    /// Whether the whole text matches.
    pub fn test(&self, t: &[u16]) -> bool {
        let p = &self.0;
        let (mut i, mut j) = (0usize, 0usize);
        let mut star: Option<(usize, usize)> = None;
        while j < t.len() {
            match p.get(i) {
                Some(Tok::One) => {
                    i += 1;
                    j += 1;
                }
                Some(Tok::Lit(c)) if *c == canon(t[j]) => {
                    i += 1;
                    j += 1;
                }
                Some(Tok::Any) => {
                    star = Some((i, j));
                    i += 1;
                }
                _ => match star {
                    Some((si, sj)) => {
                        i = si + 1;
                        j = sj + 1;
                        star = Some((si, sj + 1));
                    }
                    None => return false,
                },
            }
        }
        p[i..].iter().all(|t| matches!(t, Tok::Any))
    }
}

/// A criterion from a criteria cell (v0 `DataTools.criterion`).
#[derive(Debug, Clone)]
pub enum Criterion {
    /// A number or logical: equal values (`OX.compare`).
    Equal(Value),
    /// Text without an operator that is a number: equal numbers.
    Num(f64),
    /// Text without an operator: text beginning with it (wildcards allowed).
    Begins(Wild),
    /// `=` / `<>` with nothing after: blank cells (negated for `<>`).
    Blank(bool),
    /// `=` / `<>` and a number (negated for `<>`).
    NumEq(f64, bool),
    /// `=` / `<>` and text: the displayed text matches (negated for `<>`).
    TextEq(Wild, bool),
    /// `<`, `>`, `<=`, `>=` and a number.
    NumCmp(&'static str, f64),
    /// `<`, `>`, `<=`, `>=` and text (collation of lower case text).
    TextCmp(&'static str, String),
}

impl Criterion {
    /// The criterion of a cell's value; `None` matches everything.
    pub fn new(crit: &Value, year: i32) -> Option<Self> {
        match crit {
            Value::Blank | Value::Missing => return None,
            Value::Text(s) if s.is_empty() => return None,
            Value::Num(_) | Value::Bool(_) => return Some(Self::Equal(crit.clone())),
            _ => {}
        }
        let s = js::value_string(crit);
        let (op, rhs): (&'static str, &str) = ["<=", ">=", "<>", "=", "<", ">"]
            .iter()
            .find_map(|op| s.strip_prefix(op).map(|r| (*op, r)))
            .unwrap_or(("", s.as_str()));
        let n = if rhs.is_empty() {
            None
        } else {
            match numfmt::parse_input(rhs, year) {
                numfmt::Input::Number(v, _) => Some(v),
                _ => None,
            }
        };
        let r16 = s16(rhs);
        Some(match op {
            "" => {
                if let Some(n) = n {
                    Self::Num(n)
                } else {
                    let mut p = r16;
                    p.push(u16::from(b'*'));
                    Self::Begins(Wild::new(&p))
                }
            }
            "=" | "<>" => {
                let neg = op == "<>";
                if rhs.is_empty() {
                    Self::Blank(neg)
                } else if let Some(n) = n {
                    Self::NumEq(n, neg)
                } else {
                    Self::TextEq(Wild::new(&r16), neg)
                }
            }
            _ => match n {
                Some(n) => Self::NumCmp(op, n),
                None => Self::TextCmp(op, js::lower(rhs)),
            },
        })
    }

    /// Whether a cell (its value and displayed text) meets the criterion.
    pub fn test(&self, v: &Value, t: &[u16]) -> bool {
        let cmp = |op: &str, o: Ordering| match op {
            "<" => o == Ordering::Less,
            ">" => o == Ordering::Greater,
            "<=" => o != Ordering::Greater,
            _ => o != Ordering::Less,
        };
        match self {
            Self::Equal(c) => calc::value::compare(v, c) == Ordering::Equal,
            Self::Num(n) => matches!(v, Value::Num(x) if numfmt::jsnum::num_eq(*x, *n)),
            Self::Begins(w) => matches!(v, Value::Text(_)) && w.test(t),
            Self::Blank(neg) => {
                let blank = matches!(v, Value::Blank) || matches!(v, Value::Text(s) if s.is_empty());
                blank != *neg
            }
            Self::NumEq(n, neg) => matches!(v, Value::Num(x) if numfmt::jsnum::num_eq(*x, *n)) != *neg,
            Self::TextEq(w, neg) => w.test(t) != *neg,
            Self::NumCmp(op, n) => match v {
                Value::Num(x) => match *op {
                    "<" => x < n,
                    ">" => x > n,
                    "<=" => x <= n,
                    _ => x >= n,
                },
                _ => false,
            },
            Self::TextCmp(op, rhs) => match v {
                Value::Text(s) => cmp(op, js::locale_compare(&js::lower(s), rhs)),
                _ => false,
            },
        }
    }
}

/// The rows of a list matching a criteria range (v0 `DataTools.matchRows`): `heads` are the list's
/// headings, `crit_heads` the criteria range's headings and `crit` its condition rows; `rows` the list's
/// data rows (every column) with `texts(row, col)` giving a cell's displayed text. Returns the indexes of
/// the matching rows.
///
/// # Errors
/// A criteria heading that names no column of the list.
pub fn match_rows(
    heads: &[Value],
    crit_heads: &[Value],
    crit: &[Vec<Value>],
    rows: &[Vec<Value>],
    texts: impl Fn(usize, usize) -> String,
    unique: bool,
    year: i32,
) -> Result<Vec<usize>, String> {
    let key = |v: &Value| js::lower(numfmt::input::js_trim(&js::value_string(v)));
    let mut cols: FxHashMap<String, usize> = FxHashMap::default();
    for (c, v) in heads.iter().enumerate() {
        if !matches!(v, Value::Blank) {
            cols.insert(key(v), c);
        }
    }
    let mut rules: Vec<Vec<(usize, Criterion)>> = Vec::new();
    for row in crit {
        let mut conds = Vec::new();
        for (c, hv) in crit_heads.iter().enumerate() {
            let col = if matches!(hv, Value::Blank) { None } else { cols.get(&key(hv)).copied() };
            let Some(test) = Criterion::new(row.get(c).unwrap_or(&Value::Blank), year) else { continue };
            let Some(col) = col else {
                return Err(format!("The criteria heading \"{}\" doesn't match a column of the list range.", js::value_string(hv)));
            };
            conds.push((col, test));
        }
        rules.push(conds);
    }
    let mut out = Vec::new();
    let mut seen: FxHashSet<String> = FxHashSet::default();
    for (i, row) in rows.iter().enumerate() {
        let get = |c: usize| row.get(c).unwrap_or(&Value::Blank);
        let ok = rules.is_empty() || rules.iter().any(|conds| conds.iter().all(|(c, t)| t.test(get(*c), &s16(&texts(i, *c)))));
        if !ok {
            continue;
        }
        if unique {
            let parts: Vec<String> = (0..heads.len())
                .map(|c| match get(c) {
                    Value::Text(s) => format!("s{}", js::lower(s)),
                    Value::Num(x) => format!("number{}", js::js_num_string(*x)),
                    Value::Bool(b) => format!("boolean{b}"),
                    Value::Err(e) => format!("object{}", e.text()),
                    _ => "objectnull".into(),
                })
                .collect();
            if !seen.insert(parts.join("\u{0}")) {
                continue;
            }
        }
        out.push(i);
    }
    Ok(out)
}

// ---------- cleanup ----------

/// A cleanup transform of text (v0 `DataTools.TRANSFORMS`); `None` for an unknown kind.
pub fn transform(kind: &str, s: &str) -> Option<String> {
    Some(match kind {
        "trim" => {
            let mut out = String::with_capacity(s.len());
            let mut run = false;
            for c in s.chars() {
                if c == ' ' || c == '\u{A0}' {
                    if !run {
                        out.push(' ');
                    }
                    run = true;
                } else {
                    out.push(c);
                    run = false;
                }
            }
            numfmt::input::js_trim(&out).to_string()
        }
        "clean" => s.chars().filter(|&c| !(c <= '\u{1F}' || c == '\u{7F}')).collect(),
        "upper" => s.to_uppercase(),
        "lower" => s.to_lowercase(),
        "proper" => string(&crate::flashfill::proper(&s16(s))),
        "sentence" => string(&crate::flashfill::sentence(&s16(s))),
        _ => return None,
    })
}

/// A number stored as text, as Convert to Number reads it: `[value, format | null]`, or `None`.
pub fn text_number(s: &str, year: i32) -> Option<(f64, Option<String>)> {
    let t = numfmt::input::js_trim(s);
    let t = t.strip_prefix('\'').unwrap_or(t);
    if t.is_empty() {
        return None;
    }
    match numfmt::parse_input(t, year) {
        numfmt::Input::Number(v, fmt) => Some((v, fmt.map(|f| f.to_string()).filter(|f| !f.is_empty()))),
        _ => None,
    }
}

// ---------- split ----------

/// Split options (v0 `DataTools.split`).
#[derive(Debug, Clone, Default)]
pub struct SplitOpts {
    /// Fixed width (else delimited).
    pub fixed: bool,
    /// Delimiter characters.
    pub delims: S16,
    /// Consecutive delimiters as one.
    pub consecutive: bool,
    /// The text qualifier.
    pub qualifier: Option<S16>,
    /// Fixed-width break positions.
    pub widths: Vec<f64>,
}

impl SplitOpts {
    /// From the page's options object.
    pub fn of(o: &J) -> Self {
        let delims = if js::truthy(o.get("delims")) { s16(&js::jstr(o.get("delims"))) } else { s16(",") };
        let qualifier = if js::truthy(o.get("qualifier")) { Some(s16(&js::jstr(o.get("qualifier")))) } else { None };
        let widths = o.get("widths").and_then(J::as_array).map(|a| a.iter().map(|x| js::jnum(Some(x))).collect()).unwrap_or_default();
        Self {
            fixed: o.get("mode").and_then(J::as_str) == Some("fixed"),
            delims,
            consecutive: js::truthy(o.get("consecutive")),
            qualifier,
            widths,
        }
    }
}

/// Splits text into fields.
pub fn split(s: &str, o: &SplitOpts) -> Vec<String> {
    let s = s16(s);
    if o.fixed {
        let mut br: Vec<f64> = o.widths.iter().copied().filter(|x| *x > 0.0).collect();
        br.sort_by(|a, b| a.partial_cmp(b).unwrap_or(Ordering::Equal));
        let mut out = Vec::new();
        let mut prev = 0usize;
        for b in br {
            let b = (b.trunc() as usize).min(s.len());
            let a = prev.min(s.len());
            out.push(if a < b { s[a..b].to_vec() } else { Vec::new() });
            prev = b;
        }
        out.push(s[prev.min(s.len())..].to_vec());
        return out.iter().map(|x| string(trim(x))).collect();
    }
    // the qualifier compares as one code unit (a longer one never matches)
    let q = o.qualifier.as_ref().filter(|q| q.len() == 1).map(|q| q[0]);
    let mut out = Vec::new();
    let mut cur = S16::new();
    let mut in_q = false;
    let mut i = 0;
    while i < s.len() {
        let ch = s[i];
        if Some(ch) == q {
            if in_q && s.get(i + 1) == Some(&ch) {
                cur.push(ch);
                i += 2;
                continue;
            }
            in_q = !in_q;
            i += 1;
            continue;
        }
        if !in_q && o.delims.contains(&ch) {
            out.push(string(&cur));
            cur.clear();
            i += 1;
            if o.consecutive {
                while i < s.len() && o.delims.contains(&s[i]) {
                    i += 1;
                }
            }
            continue;
        }
        cur.push(ch);
        i += 1;
    }
    out.push(string(&cur));
    out
}

/// Splits many texts at once: `[[field...]]`.
pub fn split_many(texts: &[J], opts: &J) -> J {
    let o = SplitOpts::of(opts);
    J::Array(
        texts
            .iter()
            .map(|t| {
                let s = if t.is_null() { String::new() } else { js::jstr(Some(t)) };
                json!(split(&s, &o))
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn criteria() {
        let t = |c: &str, v: Value| {
            let txt = js::value_string(&v);
            Criterion::new(&Value::text(c), 2026).unwrap().test(&v, &s16(&txt))
        };
        assert!(t("E*", Value::text("East")));
        assert!(!t("E*", Value::text("West")));
        assert!(t("<>East", Value::text("West")));
        assert!(t("=east", Value::text("East")));
        assert!(t("<10", Value::Num(5.0)));
        assert!(!t("<10", Value::text("x")));
        assert!(t("a?c", Value::text("abcd")));
        assert!(!t("=a?c", Value::text("abcd")));
        assert!(t("=a~*", Value::text("A*")));
    }

    #[test]
    fn splits() {
        let d = |s: &str, o: J| split(s, &SplitOpts::of(&o)).join("|");
        assert_eq!(d("a,\"b,c\",,d", json!({ "delims": ",", "qualifier": "\"" })), "a|b,c||d");
        assert_eq!(d("a  b", json!({ "delims": " ", "consecutive": true })), "a|b");
        assert_eq!(d("ABC12345", json!({ "mode": "fixed", "widths": [3, 5] })), "ABC|12|345");
    }

    #[test]
    fn cleanup() {
        assert_eq!(transform("trim", "  a \u{A0}  b ").unwrap(), "a b");
        assert_eq!(transform("clean", "x\u{7}y").unwrap(), "xy");
        assert_eq!(text_number("'1,234.5", 2026).map(|x| x.0), Some(1234.5));
    }
}
