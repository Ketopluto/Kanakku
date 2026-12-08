// SPDX-License-Identifier: MIT OR Apache-2.0
//! Conditional formats and data validation over normal sheets (v0 `Ops.condFormatEvaluator`,
//! `Ops.validationAt`, `Ops.validationList`, `Ops.validate`).
//!
//! A rule keeps v0's JSON shape (`{type, op, f1, f2, text, style, stopIfTrue, rank, percent, bottom,
//! below, colors, color, ...}`) with its areas held apart, so that inserting and deleting rows and
//! columns can move them. Fields are read with JavaScript's truthiness, as v0 reads them.
// v0's arithmetic and comparisons, kept as written: exact float comparisons (JavaScript `===`), JavaScript
// number conversions, and its short names (r, c, v, a, b)
#![allow(
    clippy::float_cmp,
    clippy::many_single_char_names,
    clippy::cast_precision_loss,
    clippy::cast_possible_truncation,
    clippy::bool_to_int_with_if
)]
use std::cell::OnceCell;

use calc::{Ctx, Value};
use formula::Node;
use numfmt::format::{format, FmtValue};
use numfmt::input::{is_js_space, Input};
use numfmt::jsnum::js_string;
use rustc_hash::FxHashMap;
use serde_json::Value as Json;

use super::{Book, Rect};

/// A conditional format or a data validation: its areas and v0's rule object.
#[derive(Debug, Clone, PartialEq)]
pub struct RangeRule {
    /// The areas it covers.
    pub ranges: Vec<Rect>,
    /// The rest of the rule, as v0 keeps it.
    pub rule: Json,
}

/// `g` with `e` taken out: up to four rectangles, above, below, left and right (v0 `minusRect`).
pub(crate) fn minus_rect(g: Rect, e: Rect) -> Vec<Rect> {
    if g.2 < e.0 || g.0 > e.2 || g.3 < e.1 || g.1 > e.3 {
        return vec![g];
    }
    let mut out = Vec::new();
    if g.0 < e.0 {
        out.push((g.0, g.1, e.0 - 1, g.3));
    }
    if g.2 > e.2 {
        out.push((e.2 + 1, g.1, g.2, g.3));
    }
    let (r1, r2) = (g.0.max(e.0), g.2.min(e.2));
    if g.1 < e.1 {
        out.push((r1, g.1, r2, e.1 - 1));
    }
    if g.3 > e.3 {
        out.push((r1, e.3 + 1, r2, g.3));
    }
    out
}

/// The rules with the cells of `rect` taken out (rules left with none go); a rule whose first area moves is
/// rewritten to read the same cells (v0 `rulesWithout`). `None` when nothing changes.
pub(crate) fn rules_without(list: &[RangeRule], rect: Rect, validation: bool) -> Option<Vec<RangeRule>> {
    let mut changed = false;
    let mut out = Vec::new();
    for x in list {
        let mut ranges = Vec::new();
        let mut cut = false;
        for &g in &x.ranges {
            let p = minus_rect(g, rect);
            if p.len() != 1 || p[0] != g {
                cut = true;
            }
            ranges.extend(p);
        }
        if !cut {
            out.push(x.clone());
            continue;
        }
        changed = true;
        let (Some(&first), Some(&old)) = (ranges.first(), x.ranges.first()) else { continue };
        let mut y = x.clone();
        y.translate(validation, i64::from(first.0) - i64::from(old.0), i64::from(first.1) - i64::from(old.1));
        y.ranges = ranges;
        out.push(y);
    }
    changed.then_some(out)
}

impl RangeRule {
    /// Moves the relative references of the rule's formulas by (dr, dc) (v0 `translateRule`).
    pub(crate) fn translate(&mut self, validation: bool, dr: i64, dc: i64) {
        if dr == 0 && dc == 0 {
            return;
        }
        self.adjust_formulas(validation, &|a| {
            let t = a.translate(dr, dc);
            let changed = t.to_string() != a.to_string();
            (t, changed)
        });
    }

    /// From v0's rule object (`ranges: [{r1, c1, r2, c2}]`).
    #[must_use]
    pub fn from_json(v: &Json) -> Self {
        let n = |g: &Json, k: &str| g[k].as_u64().and_then(|x| u32::try_from(x).ok()).unwrap_or(0);
        let ranges = v["ranges"]
            .as_array()
            .map_or(Vec::new(), |a| a.iter().map(|g| (n(g, "r1"), n(g, "c1"), n(g, "r2"), n(g, "c2"))).collect());
        let mut rule = v.clone();
        if let Some(o) = rule.as_object_mut() {
            o.remove("ranges");
        }
        Self { ranges, rule }
    }

    /// Rewrites the rule's formulas (`f1`, `f2`: text with or without `=`) with `f`, each changed one
    /// written back in the same form; a list validation's literal choices are left alone (v0
    /// `Formula.adjustRule`). Whether any changed.
    pub(crate) fn adjust_formulas(&mut self, validation: bool, f: &dyn Fn(&Node) -> (Node, bool)) -> bool {
        let mut any = false;
        for k in ["f1", "f2"] {
            let Some(v) = self.rule.get(k).filter(|v| !v.is_null() && v.as_str() != Some("")) else { continue };
            if validation && k == "f1" && self.str_field("type") == "list" && is_list_literal(&js_str(v)) {
                continue;
            }
            let text = js_str(v);
            let (eq, body) = text.strip_prefix('=').map_or((false, text.as_str()), |b| (true, b));
            let Ok(ast) = formula::parse(&format!("={body}")) else { continue };
            let (out, changed) = f(&ast);
            if changed {
                self.rule[k] = Json::String(format!("{}{out}", if eq { "=" } else { "" }));
                any = true;
            }
        }
        any
    }

    fn covers(&self, r: u32, c: u32) -> Option<Rect> {
        self.ranges.iter().copied().find(|g| (g.0..=g.2).contains(&r) && (g.1..=g.3).contains(&c))
    }

    fn get(&self, k: &str) -> Option<&Json> {
        self.rule.get(k)
    }

    fn truthy(&self, k: &str) -> bool {
        self.get(k).is_some_and(truthy)
    }

    /// v0's `String(rule[k] || '')`.
    fn text(&self, k: &str) -> String {
        self.get(k).filter(|v| truthy(v)).map(js_str).unwrap_or_default()
    }

    /// v0's `rule[k]` as a string field, empty when absent.
    fn str_field(&self, k: &str) -> &str {
        self.get(k).and_then(Json::as_str).unwrap_or("")
    }
}

/// A list validation's source that is its literal choices (`a,b,c`, or anything quoted), not a formula (v0
/// `Formula.isListLiteral`).
fn is_list_literal(src: &str) -> bool {
    let src = src.trim_matches(is_js_space);
    let quoted = src.len() >= 2
        && src.starts_with('"')
        && src.ends_with('"')
        && !src.contains(['\n', '\r', '\u{2028}', '\u{2029}']);
    quoted
        || (!src.starts_with('=') && formula::refs::parse_range(&src.replace('$', "")).is_none() && !src.contains('!'))
}

/// JavaScript truthiness of a JSON value.
fn truthy(v: &Json) -> bool {
    match v {
        Json::Null => false,
        Json::Bool(b) => *b,
        Json::Number(n) => n.as_f64().is_some_and(|x| x != 0.0 && !x.is_nan()),
        Json::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// JavaScript `String(x)` of a JSON value.
fn js_str(v: &Json) -> String {
    match v {
        Json::Null => "null".into(),
        Json::Bool(b) => b.to_string(),
        Json::Number(n) => js_string(n.as_f64().unwrap_or(f64::NAN)),
        Json::String(s) => s.clone(),
        Json::Array(a) => {
            a.iter().map(|x| if x.is_null() { String::new() } else { js_str(x) }).collect::<Vec<_>>().join(",")
        }
        Json::Object(_) => "[object Object]".into(),
    }
}

/// JavaScript `Number(s)` of a string: trimmed, empty is 0, decimal or 0x/0o/0b integer or Infinity,
/// anything else NaN.
fn js_number(s: &str) -> f64 {
    let t = s.trim_matches(is_js_space);
    if t.is_empty() {
        return 0.0;
    }
    for (p, radix) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(d) = t.strip_prefix(p) {
            return if !d.is_empty() && d.chars().all(|c| c.is_digit(radix)) {
                d.chars().fold(0.0, |acc, c| acc * f64::from(radix) + f64::from(c.to_digit(radix).unwrap_or(0)))
            } else {
                f64::NAN
            };
        }
    }
    let body = t.strip_prefix(['+', '-']).unwrap_or(t);
    if body == "Infinity" {
        return if t.starts_with('-') { f64::NEG_INFINITY } else { f64::INFINITY };
    }
    // a decimal literal: digits with an optional point and exponent, nothing else
    let bytes = body.as_bytes();
    let mut i = 0;
    let digits = |i: &mut usize| {
        let s = *i;
        while *i < bytes.len() && bytes[*i].is_ascii_digit() {
            *i += 1;
        }
        *i > s
    };
    let int = digits(&mut i);
    let mut frac = false;
    if i < bytes.len() && bytes[i] == b'.' {
        i += 1;
        frac = digits(&mut i);
    }
    if !int && !frac {
        return f64::NAN;
    }
    if i < bytes.len() && (bytes[i] == b'e' || bytes[i] == b'E') {
        i += 1;
        if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
            i += 1;
        }
        if !digits(&mut i) {
            return f64::NAN;
        }
    }
    if i != bytes.len() {
        return f64::NAN;
    }
    t.parse::<f64>().unwrap_or(f64::NAN)
}

/// JavaScript `Number(v)` of a calculated value (`null` is 0; errors are NaN).
fn value_number(v: Option<&Value>) -> f64 {
    match v {
        None | Some(Value::Blank | Value::Missing) => 0.0,
        Some(Value::Num(x)) => *x,
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::Text(t)) => js_number(t),
        Some(_) => f64::NAN,
    }
}

/// v0's `lerpColor`: a colour between two `#RRGGBB` colours, in capitals.
#[must_use]
pub fn lerp_color(a: &str, b: &str, t: f64) -> String {
    let parse = |s: &str| {
        let hex: String = s.get(1..).unwrap_or("").chars().take_while(char::is_ascii_hexdigit).collect();
        i64::from_str_radix(&hex, 16).unwrap_or(0)
    };
    let (pa, pb) = (parse(a), parse(b));
    let ch = |sh: u32| {
        let (x, y) = (((pa >> sh) & 255) as f64, ((pb >> sh) & 255) as f64);
        numfmt::jsnum::js_round(x + (y - x) * t) as i64
    };
    let v = (1_i64 << 24) + (ch(16) << 16) + (ch(8) << 8) + ch(0);
    format!("#{}", format!("{v:x}").get(1..).unwrap_or("").to_uppercase())
}

/// What conditional formatting does to a cell.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct CondResult {
    /// The style of the first matching rule that has one.
    pub style: Option<Json>,
    /// A data bar: length (0.02 to 1) and colour.
    pub bar: Option<(f64, String)>,
    /// A colour-scale fill.
    pub scale: Option<String>,
    /// An icon (0 low, 1 middle, 2 high).
    pub icon: Option<u8>,
}

/// Figures a rule computes once over its areas.
#[derive(Default)]
struct Lazy {
    counts: OnceCell<FxHashMap<String, usize>>,
    threshold: OnceCell<f64>,
    avg: OnceCell<f64>,
    // min, max, median
    stats: OnceCell<(f64, f64, f64)>,
}

/// Conditional formatting of one sheet after a recalculation (v0 `Ops.condFormatEvaluator`).
pub struct CondEval<'a> {
    book: &'a Book,
    sheet: usize,
    lazy: Vec<Lazy>,
}

impl Book {
    /// The conditional-format evaluator of a sheet (reads calculated values: recalculate first).
    #[must_use]
    pub fn cond_eval(&self, sheet: usize) -> CondEval<'_> {
        CondEval { book: self, sheet, lazy: self.sheets[sheet].cond_formats.iter().map(|_| Lazy::default()).collect() }
    }

    /// A formula evaluated at (r, c) of a sheet, an array as its first value (v0 `evaluateFormula`).
    fn evaluate_ast(&self, ast: &formula::Node, sheet: usize, r: u32, c: u32) -> Value {
        let ctx = Ctx::new(self, sheet, r, c);
        match ctx.finalize(ctx.eval(ast)) {
            Value::Arr(m) => m.cells.first().cloned().unwrap_or(Value::Blank),
            v => v,
        }
    }

    /// A rule's formula (`f1`, `f2`) at (r, c): relative references move from the area's top-left cell.
    /// `None` when the rule has none; `#VALUE!` when it doesn't parse.
    fn rule_formula(&self, src: Option<&Json>, sheet: usize, r: u32, c: u32, area: Rect) -> Option<Value> {
        let src = src?;
        if src.is_null() || src.as_str() == Some("") {
            return None;
        }
        let text = js_str(src);
        let text = text.strip_prefix('=').unwrap_or(&text);
        Some(match formula::parse(&format!("={text}")) {
            Ok(ast) => {
                let moved = ast.translate(i64::from(r) - i64::from(area.0), i64::from(c) - i64::from(area.1));
                self.evaluate_ast(&moved, sheet, r, c)
            }
            Err(_) => Value::Err(calc::ErrCode::Value),
        })
    }

    /// The validation rule for (r, c): the last one covering it (v0 `Ops.validationAt`).
    #[must_use]
    pub fn validation_at(&self, sheet: usize, r: u32, c: u32) -> Option<&RangeRule> {
        self.sheets[sheet].validations.iter().rev().find(|v| v.covers(r, c).is_some())
    }

    /// The choices of a list validation: a literal comma list, or what a range or formula gives, shown in
    /// General format (v0 `Ops.validationList`).
    #[must_use]
    pub fn validation_list(&self, sheet: usize, rule: &RangeRule, r: u32, c: u32) -> Vec<String> {
        let src = rule.text("f1");
        let src = src.trim_matches(is_js_space);
        if src.is_empty() {
            return Vec::new();
        }
        if is_list_literal(src) {
            let body = src.strip_prefix('"').unwrap_or(src);
            let body = body.strip_suffix('"').unwrap_or(body);
            return body.split(',').map(|s| s.trim_matches(is_js_space).to_string()).collect();
        }
        let text = src.strip_prefix('=').unwrap_or(src);
        let Ok(ast) = formula::parse(&format!("={text}")) else { return Vec::new() };
        // relative references read from the cell (the formula is written for the rule's first cell)
        let ast = match rule.ranges.first() {
            Some(g) => ast.translate(i64::from(r) - i64::from(g.0), i64::from(c) - i64::from(g.1)),
            None => ast,
        };
        let ctx = Ctx::new(self, sheet, r, c);
        let cells = match ctx.finalize(ctx.eval(&ast)) {
            Value::Arr(m) => m.cells.clone(),
            v => vec![v],
        };
        cells
            .iter()
            .filter(|x| {
                !matches!(x, Value::Blank | Value::Missing | Value::Err(_))
                    && !matches!(x, Value::Text(t) if t.is_empty())
            })
            .map(|x| format(fmt_value(x), "General").text)
            .collect()
    }

    /// Checks text typed into (r, c) against its validation: `None` when allowed, else the message
    /// (v0 `Ops.validate`).
    #[must_use]
    pub fn validate(&self, sheet: usize, r: u32, c: u32, text: &str) -> Option<String> {
        let rule = self.validation_at(sheet, r, c)?;
        let kind = rule.str_field("type");
        if kind == "any" {
            return None;
        }
        if text.is_empty() {
            let refused = rule.get("allowBlank") == Some(&Json::Bool(false));
            return refused.then(|| {
                let e = rule.text("error");
                if e.is_empty() {
                    "This cell cannot be blank.".to_string()
                } else {
                    e
                }
            });
        }
        let msg = {
            let e = rule.text("error");
            if e.is_empty() {
                "This value doesn't match the data validation restrictions defined for this cell.".to_string()
            } else {
                e
            }
        };
        let p = numfmt::parse_input(text, self.year);
        if kind == "list" {
            let lower = text.to_lowercase();
            let ok = self.validation_list(sheet, rule, r, c).iter().any(|s| s.to_lowercase() == lower);
            return (!ok).then_some(msg);
        }
        if kind == "custom" {
            if matches!(p, Input::Formula(_)) {
                return None;
            }
            // v0 parses "=" + String(f1): a missing formula reads as the name `undefined`
            let src = rule.get("f1").map_or_else(|| "undefined".to_string(), js_str);
            let src = src.strip_prefix('=').unwrap_or(&src);
            let area = rule.ranges.first().copied().unwrap_or((r, c, r, c));
            let ok = formula::parse(&format!("={src}")).is_ok_and(|ast| {
                let moved = ast.translate(i64::from(r) - i64::from(area.0), i64::from(c) - i64::from(area.1));
                calc::value::to_bool(&self.evaluate_ast(&moved, sheet, r, c)).unwrap_or(false)
            });
            return (!ok).then_some(msg);
        }
        let x = if kind == "textLength" {
            text.encode_utf16().count() as f64
        } else {
            let x = match p {
                Input::Formula(_) => return None,
                Input::Number(x, _) => x,
                _ => return Some(msg),
            };
            if kind == "whole" && x.floor() != x {
                return Some(msg);
            }
            x
        };
        let bound = |k: &str| -> Option<f64> {
            let f = rule.get(k).filter(|f| !f.is_null() && f.as_str() != Some(""))?;
            let s = js_str(f);
            if let Input::Number(n, _) = numfmt::parse_input(&s, self.year) {
                return Some(n);
            }
            let text = s.strip_prefix('=').unwrap_or(&s);
            let ast = formula::parse(&format!("={text}")).ok()?;
            let ast = match rule.ranges.first() {
                Some(g) => ast.translate(i64::from(r) - i64::from(g.0), i64::from(c) - i64::from(g.1)),
                None => ast,
            };
            match self.evaluate_ast(&ast, sheet, r, c) {
                Value::Num(n) => Some(n),
                _ => None,
            }
        };
        let (a, b) = (bound("f1"), bound("f2"));
        // JavaScript: a missing bound is 0 in comparisons and equals nothing
        let (an, bn) = (a.unwrap_or(0.0), b.unwrap_or(0.0));
        let ok = match rule.get("op").filter(|o| truthy(o)).and_then(Json::as_str).unwrap_or("between") {
            "between" => x >= an && x <= bn,
            "notBetween" => !(x >= an && x <= bn),
            "equal" => a == Some(x),
            "notEqual" => a != Some(x),
            "greaterThan" => x > an,
            "lessThan" => x < an,
            "greaterThanOrEqual" => x >= an,
            "lessThanOrEqual" => x <= an,
            _ => true,
        };
        (!ok).then_some(msg)
    }
}

/// A value as v0's `NumFmt.format` sees it.
fn fmt_value(v: &Value) -> FmtValue<'_> {
    match v {
        Value::Num(x) => FmtValue::Num(*x),
        Value::Text(t) => FmtValue::Text(t),
        Value::Bool(b) => FmtValue::Bool(*b),
        Value::Err(e) => FmtValue::Err(e.text()),
        _ => FmtValue::Blank,
    }
}

/// A dedup key: text ignoring case, others by type and text.
fn dup_key(v: &Value) -> String {
    match v {
        Value::Text(t) => format!("s:{}", t.to_lowercase()),
        Value::Num(x) => format!("number:{}", js_string(*x)),
        Value::Bool(b) => format!("boolean:{b}"),
        Value::Err(e) => format!("object:{}", e.text()),
        _ => "object:null".into(),
    }
}

impl CondEval<'_> {
    fn value(&self, r: u32, c: u32) -> Value {
        self.book.value(self.sheet, r, c)
    }

    /// The numbers in a rule's areas, cut to the used area (v0 `rangeNumbers`).
    fn numbers(&self, rule: &RangeRule) -> Vec<f64> {
        let ext = self.book.sheets[self.sheet].used_extent();
        let mut nums = Vec::new();
        for g in &rule.ranges {
            let Some((er, ec)) = ext else { continue };
            for r in g.0..=g.2.min(er) {
                for c in g.1..=g.3.min(ec) {
                    if let Value::Num(x) = self.value(r, c) {
                        nums.push(x);
                    }
                }
            }
        }
        nums
    }

    /// What conditional formatting does to (r, c): the first matching rule's style, bar, scale and icon
    /// (each from the first rule giving one), stopping after a matching rule marked stop-if-true.
    #[must_use]
    pub fn at(&self, r: u32, c: u32) -> Option<CondResult> {
        let rules = &self.book.sheets[self.sheet].cond_formats;
        let mut res: Option<CondResult> = None;
        for (i, rule) in rules.iter().enumerate() {
            if rule.covers(r, c).is_none() {
                continue;
            }
            // a rule's formulas are relative to the top-left cell of its first area, whichever area holds the
            // cell (as Excel stores them, and as files and the dialog give them)
            let area = rule.ranges[0];
            let Some(out) = self.test(i, rule, r, c, area) else { continue };
            let acc = res.get_or_insert_with(CondResult::default);
            if acc.style.is_none() {
                acc.style = out.style.filter(truthy);
            }
            if acc.bar.is_none() {
                acc.bar = out.bar;
            }
            if acc.scale.is_none() {
                acc.scale = out.scale;
            }
            if acc.icon.is_none() {
                acc.icon = out.icon;
            }
            if rule.truthy("stopIfTrue") {
                break;
            }
        }
        res
    }

    fn styled(rule: &RangeRule, ok: bool) -> Option<CondResult> {
        ok.then(|| CondResult { style: rule.get("style").cloned(), ..CondResult::default() })
    }

    #[allow(clippy::too_many_lines)]
    fn test(&self, i: usize, rule: &RangeRule, r: u32, c: u32, area: Rect) -> Option<CondResult> {
        let lazy = &self.lazy[i];
        let kind = rule.str_field("type");
        match kind {
            "cellIs" => {
                let v = self.value(r, c);
                let op = rule.str_field("op");
                if matches!(v, Value::Blank) && op != "equal" && op != "notEqual" {
                    return None;
                }
                let a = self.book.rule_formula(rule.get("f1"), self.sheet, r, c, area);
                let b = self.book.rule_formula(rule.get("f2"), self.sheet, r, c, area);
                let blank = Value::Blank;
                let cmp = |y: &Value| calc::value::compare(&v, y);
                let av = a.as_ref().unwrap_or(&blank);
                let (na, nb) = (value_number(a.as_ref()), value_number(b.as_ref()));
                // Math.min / Math.max: NaN if either is NaN
                let (lo, hi) = if na.is_nan() || nb.is_nan() { (f64::NAN, f64::NAN) } else { (na.min(nb), na.max(nb)) };
                let inside = || cmp(&Value::Num(lo)).is_ge() && cmp(&Value::Num(hi)).is_le();
                let ok = match op {
                    "greaterThan" => cmp(av).is_gt(),
                    "lessThan" => cmp(av).is_lt(),
                    "greaterThanOrEqual" => cmp(av).is_ge(),
                    "lessThanOrEqual" => cmp(av).is_le(),
                    "equal" => cmp(av).is_eq(),
                    "notEqual" => cmp(av).is_ne(),
                    "between" => inside(),
                    "notBetween" => !inside(),
                    _ => false,
                };
                Self::styled(rule, ok)
            }
            "expression" => {
                let v = self.book.rule_formula(rule.get("f1"), self.sheet, r, c, area);
                let ok = match v {
                    None | Some(Value::Err(_)) => false,
                    Some(v) => calc::value::to_bool(&v).unwrap_or(false),
                };
                Self::styled(rule, ok)
            }
            "containsText" | "notContainsText" | "beginsWith" | "endsWith" => {
                let needle = rule.text("text").to_lowercase();
                let text = self.book.display_text(self.sheet, r, c).to_lowercase();
                let ok = match kind {
                    "containsText" => text.contains(&needle),
                    "notContainsText" => !text.contains(&needle),
                    "beginsWith" => text.starts_with(&needle),
                    _ => text.ends_with(&needle),
                };
                Self::styled(rule, ok)
            }
            "blanks" | "notBlanks" => {
                let blank = match self.value(r, c) {
                    Value::Blank => true,
                    Value::Text(t) => t.trim_matches(is_js_space).is_empty(),
                    _ => false,
                };
                Self::styled(rule, (kind == "blanks") == blank)
            }
            "errors" | "noErrors" => {
                Self::styled(rule, (kind == "errors") == matches!(self.value(r, c), Value::Err(_)))
            }
            "duplicate" | "unique" => {
                let counts = lazy.counts.get_or_init(|| {
                    let mut m = FxHashMap::default();
                    let ext = self.book.sheets[self.sheet].used_extent();
                    for g in &rule.ranges {
                        let Some((er, ec)) = ext else { continue };
                        for rr in g.0..=g.2.min(er) {
                            for cc in g.1..=g.3.min(ec) {
                                let v = self.value(rr, cc);
                                if !matches!(v, Value::Blank) {
                                    *m.entry(dup_key(&v)).or_insert(0) += 1;
                                }
                            }
                        }
                    }
                    m
                });
                let v = self.value(r, c);
                if matches!(v, Value::Blank) {
                    return None;
                }
                let dup = counts.get(&dup_key(&v)).copied().unwrap_or(0) > 1;
                Self::styled(rule, (kind == "duplicate") == dup)
            }
            "top10" => {
                let Value::Num(v) = self.value(r, c) else { return None };
                let bottom = rule.truthy("bottom");
                let threshold = *lazy.threshold.get_or_init(|| {
                    let mut nums = self.numbers(rule);
                    nums.sort_by(|a, b| if bottom { a.total_cmp(b) } else { b.total_cmp(a) });
                    let rank = rule.get("rank").filter(|x| truthy(x)).and_then(Json::as_f64).unwrap_or(10.0);
                    #[allow(clippy::cast_precision_loss)]
                    let len = nums.len() as f64;
                    let n = if rule.truthy("percent") { (len * rank / 100.0).floor().max(1.0) } else { rank };
                    if nums.is_empty() {
                        0.0
                    } else {
                        let at = n.min(len) - 1.0;
                        // JavaScript indexing: a fractional or negative index reads undefined (NaN)
                        if at >= 0.0 && at.fract() == 0.0 {
                            #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
                            let at = at as usize;
                            nums[at]
                        } else {
                            f64::NAN
                        }
                    }
                });
                Self::styled(rule, if bottom { v <= threshold } else { v >= threshold })
            }
            "aboveAverage" => {
                let Value::Num(v) = self.value(r, c) else { return None };
                let avg = *lazy.avg.get_or_init(|| {
                    let nums = self.numbers(rule);
                    #[allow(clippy::cast_precision_loss)]
                    let n = nums.len().max(1) as f64;
                    nums.iter().fold(0.0, |a, b| a + b) / n
                });
                Self::styled(rule, if rule.truthy("below") { v < avg } else { v > avg })
            }
            "colorScale" | "dataBar" | "iconSet" => {
                let Value::Num(v) = self.value(r, c) else { return None };
                let (mn, mx, mid) = *lazy.stats.get_or_init(|| {
                    let nums = self.numbers(rule);
                    let mn = nums.iter().copied().fold(f64::INFINITY, f64::min);
                    let mx = nums.iter().copied().fold(f64::NEG_INFINITY, f64::max);
                    let mut sorted = nums.clone();
                    sorted.sort_by(f64::total_cmp);
                    let mid = if sorted.is_empty() {
                        0.0
                    } else {
                        #[allow(clippy::cast_precision_loss)]
                        let p = (sorted.len() - 1) as f64 * 0.5;
                        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
                        let (lo, hi) = (p.floor() as usize, p.ceil() as usize);
                        sorted[lo] + (sorted[hi] - sorted[lo]) * (p - p.floor())
                    };
                    (mn, mx, mid)
                });
                match kind {
                    "colorScale" => {
                        let cols: Vec<String> =
                            rule.get("colors").filter(|x| truthy(x)).and_then(Json::as_array).map_or_else(
                                || vec!["#F8696B".into(), "#FFEB84".into(), "#63BE7B".into()],
                                |a| a.iter().map(js_str).collect(),
                            );
                        let three = cols.len() == 3;
                        let pick = |i: usize| cols.get(i).cloned().unwrap_or_default();
                        let scale = if mx == mn {
                            pick(usize::from(three))
                        } else if three {
                            if v <= mid {
                                lerp_color(&pick(0), &pick(1), if mid == mn { 1.0 } else { (v - mn) / (mid - mn) })
                            } else {
                                lerp_color(&pick(1), &pick(2), if mx == mid { 1.0 } else { (v - mid) / (mx - mid) })
                            }
                        } else {
                            lerp_color(&pick(0), &pick(1), (v - mn) / (mx - mn))
                        };
                        Some(CondResult { scale: Some(scale), ..CondResult::default() })
                    }
                    "dataBar" => {
                        let lo = mn.min(0.0);
                        let pct = if mx == lo { 1.0 } else { (v - lo) / (mx - lo) };
                        let color =
                            rule.get("color").filter(|x| truthy(x)).map_or_else(|| "#638EC6".to_string(), js_str);
                        Some(CondResult { bar: Some((pct.clamp(0.02, 1.0), color)), ..CondResult::default() })
                    }
                    _ => {
                        let pct = if mx == mn { 1.0 } else { (v - mn) / (mx - mn) };
                        let icon = if pct >= 2.0 / 3.0 {
                            2
                        } else if pct >= 1.0 / 3.0 {
                            1
                        } else {
                            0
                        };
                        Some(CondResult { icon: Some(icon), ..CondResult::default() })
                    }
                }
            }
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn js_number_and_colors() {
        assert_eq!(js_number(" 12 "), 12.0);
        assert_eq!(js_number(""), 0.0);
        assert_eq!(js_number("0x1A"), 26.0);
        assert!(js_number("1,000").is_nan());
        assert!(js_number("abc").is_nan());
        assert_eq!(js_number("-Infinity"), f64::NEG_INFINITY);
        assert_eq!(js_number(".5e1"), 5.0);
        assert_eq!(lerp_color("#F8696B", "#63BE7B", 0.5), "#AE9473");
        assert_eq!(lerp_color("#000000", "#FFFFFF", 0.0), "#000000");
    }

    #[test]
    fn rule_formulas_follow_the_cells() {
        let mut b = Book::new(2);
        let one = |r1, c1, r2, c2| json!([{ "r1": r1, "c1": c1, "r2": r2, "c2": c2 }]);
        b.sheets[0].cond_formats = vec![
            RangeRule::from_json(&json!({ "type": "expression", "f1": "=A1>2", "ranges": one(0, 0, 9, 0) })),
            RangeRule::from_json(
                &json!({ "type": "cellIs", "op": "between", "f1": 4, "f2": "Sheet2!$B$2", "ranges": one(0, 1, 2, 1) }),
            ),
        ];
        b.sheets[0].validations = vec![
            RangeRule::from_json(&json!({ "type": "list", "f1": "A1,B2", "ranges": one(0, 2, 4, 2) })),
            RangeRule::from_json(
                &json!({ "type": "whole", "op": "greaterThan", "f1": "=Sheet2!B1", "ranges": one(0, 3, 4, 3) }),
            ),
        ];
        let f = |b: &Book, cf: bool, i: usize, k: &str| {
            let list = if cf { &b.sheets[0].cond_formats } else { &b.sheets[0].validations };
            list[i].rule[k].clone()
        };
        b.shift(0, crate::book::Axis::Rows, 0, 1).expect("insert");
        assert_eq!((b.sheets[0].cond_formats[0].ranges[0].0, f(&b, true, 0, "f1")), (1, json!("=A2>2")));
        assert_eq!(f(&b, true, 1, "f1"), json!(4), "a number stays a number");
        assert_eq!(f(&b, false, 0, "f1"), json!("A1,B2"), "a literal list is not a formula");
        b.shift(1, crate::book::Axis::Rows, 0, -1).expect("delete");
        assert_eq!((f(&b, true, 1, "f2"), f(&b, false, 1, "f1")), (json!("Sheet2!$B$1"), json!("=Sheet2!#REF!")));
        b.rename_sheet(1, "Data").expect("rename");
        assert_eq!(f(&b, true, 1, "f2"), json!("Data!$B$1"));
        b.remove_sheet(1).expect("delete");
        assert_eq!(f(&b, true, 1, "f2"), json!("#REF!"));
    }

    #[test]
    fn rules_follow_inserted_and_deleted_cells_and_cut_cells() {
        use crate::book::{Direction, PasteMode};
        let mut b = Book::new(2);
        let one = |r1, c1, r2, c2| json!([{ "r1": r1, "c1": c1, "r2": r2, "c2": c2 }]);
        b.sheets[0].cond_formats = vec![
            RangeRule::from_json(&json!({ "type": "expression", "f1": "=B4>0", "ranges": one(0, 0, 4, 2) })),
            RangeRule::from_json(&json!({ "type": "blanks", "ranges": one(0, 0, 2, 0) })),
            RangeRule::from_json(&json!({ "type": "expression", "f1": "=E1=1", "ranges": one(0, 4, 1, 4) })),
        ];
        b.sheets[1].validations =
            vec![RangeRule::from_json(&json!({ "type": "custom", "f1": "=Sheet1!B4>0", "ranges": one(0, 0, 0, 0) }))];
        b.shift_cells(0, (1, 1, 2, 1), Direction::Down).expect("shift");
        let cf = &b.sheets[0].cond_formats;
        assert_eq!(cf[0].ranges, vec![(0, 0, 4, 0), (0, 1, 6, 1), (0, 2, 4, 2)]);
        assert_eq!(
            (cf[0].rule["f1"].clone(), b.sheets[1].validations[0].rule["f1"].clone()),
            (json!("=B6>0"), json!("=Sheet1!B6>0"))
        );
        b.shift_cells(0, (0, 0, 1, 0), Direction::Up).expect("shift");
        assert_eq!(b.sheets[0].cond_formats[1].ranges, vec![(0, 0, 0, 0)]);
        let clip = b.copy(0, (0, 4, 0, 4), true);
        b.paste(0, (4, 6, 4, 6), &clip, PasteMode::All).expect("paste");
        // the cut cell's rule moves with it (reading the moved cell); what stays behind keeps reading its own
        let cf = &b.sheets[0].cond_formats;
        assert_eq!((cf[2].ranges.clone(), cf[2].rule["f1"].clone()), (vec![(1, 4, 1, 4)], json!("=E2=1")));
        assert_eq!((cf[3].ranges.clone(), cf[3].rule["f1"].clone()), (vec![(4, 6, 4, 6)], json!("=G5=1")));
    }

    #[test]
    fn copied_cells_take_their_rules_and_lists_read_relative_to_the_cell() {
        use crate::book::PasteMode;
        let mut b = Book::new(1);
        let one = |r1, c1, r2, c2| json!([{ "r1": r1, "c1": c1, "r2": r2, "c2": c2 }]);
        for (r, t) in [(0, "a"), (1, "b"), (2, "c")] {
            b.set_input(0, r, 1, t).expect("set");
        }
        b.sheets[0].cond_formats =
            vec![RangeRule::from_json(&json!({ "type": "expression", "f1": "=A1>2", "ranges": one(0, 0, 2, 0) }))];
        b.sheets[0].validations =
            vec![RangeRule::from_json(&json!({ "type": "list", "f1": "=B1:B1", "ranges": one(0, 0, 2, 0) }))];
        // the list's relative source reads from each cell's row
        let rule = b.sheets[0].validations[0].clone();
        assert_eq!(
            (b.validation_list(0, &rule, 0, 0), b.validation_list(0, &rule, 2, 0)),
            (vec!["a".to_string()], vec!["c".to_string()])
        );
        let clip = b.copy(0, (1, 0, 2, 0), false);
        b.paste(0, (5, 3, 5, 3), &clip, PasteMode::All).expect("paste");
        let (cf, dv) = (&b.sheets[0].cond_formats, &b.sheets[0].validations);
        assert_eq!((cf[1].ranges.clone(), cf[1].rule["f1"].clone()), (vec![(5, 3, 6, 3)], json!("=D6>2")));
        assert_eq!((dv[1].ranges.clone(), dv[1].rule["f1"].clone()), (vec![(5, 3, 6, 3)], json!("=E6:E6")));
        // pasting formats only takes the conditional format, and replaces the one there
        let clip = b.copy(0, (0, 0, 0, 0), false);
        b.paste(0, (5, 3, 5, 3), &clip, PasteMode::Formats).expect("paste");
        let cf = &b.sheets[0].cond_formats;
        assert_eq!(cf.len(), 3);
        assert_eq!((cf[1].ranges.clone(), cf[1].rule["f1"].clone()), (vec![(6, 3, 6, 3)], json!("=D7>2")));
        assert_eq!((cf[2].ranges.clone(), cf[2].rule["f1"].clone()), (vec![(5, 3, 5, 3)], json!("=D6>2")));
        assert_eq!(b.sheets[0].validations.len(), 2);
    }

    #[test]
    fn a_rule_over_several_areas_reads_relative_to_its_first_area() {
        let mut b = Book::new(1);
        for (r, c, t) in [(0, 0, "9"), (1, 0, "1"), (0, 2, "1"), (1, 2, "9")] {
            b.set_input(0, r, c, t).expect("set");
        }
        b.recalc();
        let areas = json!([{ "r1": 0, "c1": 0, "r2": 2, "c2": 0 }, { "r1": 0, "c1": 2, "r2": 2, "c2": 2 }]);
        b.sheets[0].cond_formats = vec![RangeRule::from_json(
            &json!({ "type": "expression", "f1": "=A1>5", "style": { "b": true }, "ranges": areas }),
        )];
        let ev = b.cond_eval(0);
        assert_eq!([(0, 0), (1, 0), (0, 2), (1, 2)].map(|(r, c)| ev.at(r, c).is_some()), [true, false, false, true]);
    }

    #[test]
    fn conditional_formats_and_validation() {
        let mut b = Book::new(1);
        for (r, v) in ["1", "5", "9", "5", "x"].iter().enumerate() {
            b.set_input(0, u32::try_from(r).unwrap_or(0), 0, v).expect("set");
        }
        b.recalc();
        let area = json!([{ "r1": 0, "c1": 0, "r2": 4, "c2": 0 }]);
        b.sheets[0].cond_formats = vec![
            RangeRule::from_json(
                &json!({ "type": "cellIs", "op": "greaterThan", "f1": "4", "style": { "b": true }, "ranges": area }),
            ),
            RangeRule::from_json(&json!({ "type": "duplicate", "style": { "i": true }, "ranges": area })),
            RangeRule::from_json(&json!({ "type": "dataBar", "ranges": area })),
        ];
        let ev = b.cond_eval(0);
        let at = |r| ev.at(r, 0);
        assert_eq!(at(0).and_then(|x| x.bar).map(|x| x.0), Some(1.0 / 9.0));
        let five = at(1).expect("5");
        assert_eq!(five.style, Some(json!({ "b": true })), "the first style wins");
        // text ranks above numbers, so "x" > 4; no bar for text
        assert!(at(4).is_some_and(|x| x.style == Some(json!({ "b": true })) && x.bar.is_none()));
        b.sheets[0].validations = vec![RangeRule::from_json(
            &json!({ "type": "whole", "op": "between", "f1": "1", "f2": "=A3", "ranges": [{ "r1": 0, "c1": 2, "r2": 9, "c2": 2 }] }),
        )];
        assert_eq!(b.validate(0, 0, 2, "7"), None);
        assert!(b.validate(0, 0, 2, "7.5").is_some());
        assert!(b.validate(0, 0, 2, "10").is_some());
        assert_eq!(b.validate(0, 0, 3, "anything"), None, "no rule");
        b.sheets[0].validations.push(RangeRule::from_json(
            &json!({ "type": "list", "f1": "A1:A5", "ranges": [{ "r1": 0, "c1": 4, "r2": 0, "c2": 4 }] }),
        ));
        let rule = b.validation_at(0, 0, 4).cloned().expect("rule");
        assert_eq!(b.validation_list(0, &rule, 0, 4), vec!["1", "5", "9", "5", "x"]);
        assert_eq!(b.validate(0, 0, 4, "X"), None);
        assert!(b.validate(0, 0, 4, "2").is_some());
    }
}
