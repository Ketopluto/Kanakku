// SPDX-License-Identifier: MIT OR Apache-2.0
//! The PivotTable engine (v0 `js/core/pivot.js`, ported exactly): field typing of a source, aggregation,
//! value/label/top-N filters, sorting, date and number grouping, show-values-as, the compact / outline /
//! tabular layouts with subtotals and grand totals, drill-down, field items and recommendations.
//!
//! Inputs are plain data: a [`Source`] (fields and row values, as the page reads them from the sheet) and a
//! configuration as JSON (the page's `config` object, with JavaScript's loose semantics kept: missing keys,
//! truthiness, `String()` and `Number()` coercions). The result is the JSON the page's PivotTable UI reads:
//! the cells with their display roles, the geometry, and the row/column item trees for drill-down, field
//! settings and pivot charts.

// Port of JavaScript: exact float tests and float/int conversions mirror it.
#![allow(
    clippy::float_cmp,
    clippy::cast_precision_loss,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_possible_wrap,
    clippy::many_single_char_names
)]

use std::sync::Arc;

use calc::value::sort_compare;
use calc::{ErrCode, Value};
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::{json, Map, Value as J};

use crate::js::{self, jnum, jstr, truthy, Jv};

const MON: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const BLANK_LABEL: &str = "(blank)";
const DATE_PARTS: [Part; 4] = [Part::Years, Part::Quarters, Part::Months, Part::Days];

/// A JavaScript exception the v0 engine would throw (reading a value definition that doesn't exist).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Throw(pub String);

fn type_error() -> Throw {
    Throw("Cannot read properties of undefined (reading 'agg')".into())
}

// ---------- source ----------

/// A source column.
#[derive(Debug, Clone, PartialEq)]
pub struct Field {
    /// Heading (made unique).
    pub name: String,
    /// The number format of its first formatted number.
    pub nf: Option<String>,
    /// Mostly dates.
    pub date: bool,
    /// Mostly numbers.
    pub numeric: bool,
    /// Text values.
    pub text: usize,
    /// Number values.
    pub nums: usize,
    /// Distinct items (counted up to 100 000).
    pub distinct: usize,
}

/// A PivotTable source: fields and the non-blank rows.
#[derive(Debug, Clone, Default)]
pub struct Source {
    /// The columns.
    pub fields: Vec<Field>,
    /// The rows, one value per field.
    pub rows: Vec<Vec<Value>>,
}

impl Source {
    /// The number of values held (for bounding caches).
    pub fn size(&self) -> usize {
        self.rows.len() * self.fields.len().max(1)
    }
}

/// Column letters (v0 `colToName`).
pub fn col_name(c: u32) -> String {
    let mut n = u64::from(c) + 1;
    let mut s = Vec::new();
    while n > 0 {
        let r = ((n - 1) % 26) as u8;
        s.push(b'A' + r);
        n = (n - 1) / 26;
    }
    s.reverse();
    String::from_utf8(s).unwrap_or_default()
}

/// The text a value shows in a number format (v0 `Pivot.displayText`).
pub fn display_text(v: &Value, nf: Option<&str>) -> String {
    use numfmt::format::{format, FmtValue};
    let code = nf.unwrap_or("");
    let fv = match v {
        Value::Num(x) => FmtValue::Num(*x),
        Value::Text(s) => FmtValue::Text(s),
        Value::Bool(b) => FmtValue::Bool(*b),
        Value::Err(e) => return e.text().into(),
        _ => return String::new(),
    };
    format(fv, code).text
}

/// Types the columns of a source (v0 `readSource` after reading the sheet): `headers` are the heading
/// cells (value, number format), `cols` their sheet columns (for the message about a blank heading), `rows`
/// the non-blank rows and `nfs` each column's first number format found on a number.
///
/// # Errors
/// The message for a blank heading.
pub fn read_source(
    headers: &[(Value, Option<String>)],
    cols: &[u32],
    rows: Vec<Vec<Value>>,
    nfs: &[Option<String>],
) -> Result<Source, String> {
    let mut fields = Vec::with_capacity(headers.len());
    let mut seen: FxHashSet<String> = FxHashSet::default();
    for (j, (v, nf)) in headers.iter().enumerate() {
        let name = numfmt::input::js_trim(&display_text(v, nf.as_deref())).to_string();
        if name.is_empty() {
            let c = cols.get(j).copied().unwrap_or(j as u32);
            return Err(format!(
                "The PivotTable field name is not valid. Every column of the source needs a heading (column {} is blank).",
                col_name(c)
            ));
        }
        let mut n = name.clone();
        let mut i = 2;
        while seen.contains(&js::lower(&n)) {
            n = format!("{name}{i}");
            i += 1;
        }
        seen.insert(js::lower(&n));
        fields.push(Field { name: n, nf: None, date: false, numeric: false, text: 0, nums: 0, distinct: 0 });
    }
    for (j, f) in fields.iter_mut().enumerate() {
        // the item keys, as v0 counts them (at most 100000); a value seen before adds nothing new
        let mut keys: FxHashSet<KeyOf> = FxHashSet::default();
        let mut seen: FxHashSet<VKey> = FxHashSet::default();
        for row in &rows {
            let v = row.get(j).unwrap_or(&Value::Blank);
            match v {
                Value::Num(_) => f.nums += 1,
                Value::Text(_) => f.text += 1,
                _ => {}
            }
            if keys.len() < 100_000 && seen.insert(vkey(v)) {
                keys.insert(key_of(v));
            }
        }
        f.nf = nfs.get(j).cloned().flatten().filter(|s| !s.is_empty());
        let dates = if f.nf.as_deref().is_some_and(numfmt::format::is_date_code) { f.nums } else { 0 };
        f.distinct = keys.len();
        f.numeric = f.nums > 0 && f.nums >= f.text;
        f.date = dates > 0 && dates >= f.text;
    }
    Ok(Source { fields, rows })
}

fn field_index(src: &Source, name: &str) -> Option<usize> {
    let lo = js::lower(name);
    src.fields.iter().position(|f| js::lower(&f.name) == lo)
}

// ---------- items ----------

/// The stable key of an item (v0 `itemKey`).
pub fn item_key(v: &Value) -> String {
    match v {
        Value::Num(x) => format!("n:{}", js::js_num_string(*x)),
        Value::Text(s) if !s.is_empty() => format!("s:{}", js::lower(s)),
        Value::Bool(b) => format!("b:{b}"),
        Value::Err(e) => format!("e:{}", e.text()),
        _ => "blank".into(),
    }
}

/// A cell value by identity, to look up what was already worked out for an equal value cheaply (equal
/// values give equal items; -0 and 0 are distinct here, which only costs a second lookup).
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum VKey<'a> {
    Blank,
    Num(u64),
    Text(&'a str),
    Bool(bool),
    Err(ErrCode),
}

fn vkey(v: &Value) -> VKey<'_> {
    match v {
        Value::Num(x) => VKey::Num(x.to_bits()),
        Value::Text(s) => VKey::Text(s),
        Value::Bool(b) => VKey::Bool(*b),
        Value::Err(e) => VKey::Err(*e),
        _ => VKey::Blank,
    }
}

/// [`item_key`] as a value to hash: equal exactly when the keys are equal.
#[derive(PartialEq, Eq, Hash)]
enum KeyOf {
    Blank,
    Num(u64),
    Text(String),
    Bool(bool),
    Err(ErrCode),
}

fn key_of(v: &Value) -> KeyOf {
    match v {
        // String(x) is equal for equal numbers, and "0" for -0
        Value::Num(x) => KeyOf::Num(if x.is_nan() { f64::NAN.to_bits() } else { (x + 0.0).to_bits() }),
        Value::Text(s) if !s.is_empty() => KeyOf::Text(js::lower(s)),
        Value::Bool(b) => KeyOf::Bool(*b),
        Value::Err(e) => KeyOf::Err(*e),
        _ => KeyOf::Blank,
    }
}

#[derive(Debug, Clone)]
struct Item {
    key: String,
    label: Value,
    sort: Value,
    blank: bool,
    /// The item of the value itself (labels keep the case of the row that made the node).
    plain: bool,
}

fn plain(v: &Value) -> Item {
    let key = item_key(v);
    let blank = key == "blank";
    Item {
        key,
        label: if blank { Value::text(BLANK_LABEL) } else { v.clone() },
        sort: if blank { Value::Blank } else { v.clone() },
        blank,
        plain: true,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Part {
    Plain,
    Years,
    Quarters,
    Months,
    Days,
    Num,
}

impl Part {
    fn name(self) -> Option<&'static str> {
        match self {
            Self::Plain => None,
            Self::Years => Some("years"),
            Self::Quarters => Some("quarters"),
            Self::Months => Some("months"),
            Self::Days => Some("days"),
            Self::Num => Some("num"),
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct NumGroup {
    st: f64,
    en: f64,
    by: f64,
    intg: bool,
}

/// One level of an axis: a field, or one part of a grouped field.
#[derive(Debug, Clone)]
struct Level {
    field: String,
    fi: usize,
    part: Part,
    nf: Option<String>,
    num: Option<NumGroup>,
}

fn text(s: String) -> Value {
    Value::Text(Arc::from(s))
}

impl Level {
    fn get(&self, v: &Value) -> Item {
        match self.part {
            Part::Plain => plain(v),
            Part::Num => {
                let Value::Num(x) = v else { return plain(v) };
                let g = self.num.unwrap_or(NumGroup { st: 0.0, en: 0.0, by: 1.0, intg: true });
                let (st, en, by) = (g.st, g.en, g.by);
                if *x < st {
                    return Item {
                        key: "g<".into(),
                        label: text(format!("<{}", js::js_num_string(st))),
                        sort: Value::Num(f64::NEG_INFINITY),
                        blank: false,
                        plain: false,
                    };
                }
                if *x > en {
                    return Item {
                        key: "g>".into(),
                        label: text(format!(">{}", js::js_num_string(en))),
                        sort: Value::Num(f64::INFINITY),
                        blank: false,
                        plain: false,
                    };
                }
                let r15 = numfmt::jsnum::round15;
                let b = r15(st + r15((x - st) / by).floor() * by);
                let hi = r15(if g.intg { b + by - 1.0 } else { b + by });
                Item {
                    key: format!("g{}", js::js_num_string(b)),
                    label: text(format!("{}-{}", js::js_num_string(b), js::js_num_string(hi))),
                    sort: Value::Num(b),
                    blank: false,
                    plain: false,
                }
            }
            part => {
                let d = match v {
                    Value::Num(x) => numfmt::format::serial_to_date(*x),
                    _ => None,
                };
                let Some(d) = d else { return plain(v) };
                let (key, label, sort) = match part {
                    Part::Years => (format!("y{}", d.y), d.y.to_string(), d.y as f64),
                    Part::Quarters => {
                        let q = (d.m - 1) / 3 + 1;
                        (format!("q{q}"), format!("Qtr{q}"), f64::from(q))
                    }
                    Part::Months => (format!("m{}", d.m), MON[(d.m - 1) as usize].to_string(), f64::from(d.m)),
                    _ => {
                        let k = d.m * 100 + d.d;
                        (format!("d{k}"), format!("{}-{}", d.d, MON[(d.m - 1) as usize]), f64::from(k))
                    }
                };
                Item { key, label: text(label), sort: Value::Num(sort), blank: false, plain: false }
            }
        }
    }
}

/// A level's items, interned, and each row's item.
struct LevelItems {
    items: Vec<Item>,
    by_key: FxHashMap<String, u32>,
    of_row: Vec<u32>,
}

impl LevelItems {
    fn new(lv: &Level, src: &Source) -> Self {
        let mut items = Vec::new();
        let mut by_key: FxHashMap<String, u32> = FxHashMap::default();
        let mut of_row = Vec::with_capacity(src.rows.len());
        // consecutive equal values are common (sorted sources): reuse the previous row's item
        let mut prev: Option<(&Value, u32)> = None;
        // and an equal value seen before has the same item
        let mut known: FxHashMap<VKey, u32> = FxHashMap::default();
        for row in &src.rows {
            let v = row.get(lv.fi).unwrap_or(&Value::Blank);
            if let Some((pv, id)) = prev {
                if same_value(pv, v) {
                    of_row.push(id);
                    continue;
                }
            }
            if let Some(&id) = known.get(&vkey(v)) {
                of_row.push(id);
                prev = Some((v, id));
                continue;
            }
            let it = lv.get(v);
            let id = if let Some(&id) = by_key.get(&it.key) {
                id
            } else {
                let id = items.len() as u32;
                by_key.insert(it.key.clone(), id);
                items.push(it);
                id
            };
            known.insert(vkey(v), id);
            of_row.push(id);
            prev = Some((v, id));
        }
        Self { items, by_key, of_row }
    }
}

fn same_value(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Num(x), Value::Num(y)) => x.to_bits() == y.to_bits(),
        (Value::Text(x), Value::Text(y)) => x == y,
        (Value::Bool(x), Value::Bool(y)) => x == y,
        (Value::Err(x), Value::Err(y)) => x == y,
        (Value::Blank, Value::Blank) => true,
        _ => false,
    }
}

// ---------- aggregation ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Agg {
    Sum,
    Count,
    Average,
    Max,
    Min,
    Product,
    CountNums,
    StdDev,
    StdDevp,
    Var,
    Varp,
}

impl Agg {
    fn of(j: Option<&J>) -> Self {
        match j.and_then(J::as_str) {
            Some("count") => Self::Count,
            Some("average") => Self::Average,
            Some("max") => Self::Max,
            Some("min") => Self::Min,
            Some("product") => Self::Product,
            Some("countNums") => Self::CountNums,
            Some("stdDev") => Self::StdDev,
            Some("stdDevp") => Self::StdDevp,
            Some("var") => Self::Var,
            Some("varp") => Self::Varp,
            _ => Self::Sum,
        }
    }
}

fn agg_label(s: &str) -> Option<&'static str> {
    Some(match s {
        "sum" => "Sum",
        "count" => "Count",
        "average" => "Average",
        "max" => "Max",
        "min" => "Min",
        "product" => "Product",
        "countNums" => "Count Numbers",
        "stdDev" => "StdDev",
        "stdDevp" => "StdDevp",
        "var" => "Var",
        "varp" => "Varp",
        _ => return None,
    })
}

#[derive(Debug, Clone, Copy)]
struct Acc {
    n: f64,
    nn: f64,
    sum: f64,
    prod: f64,
    min: f64,
    max: f64,
    mean: f64,
    m2: f64,
    err: Option<ErrCode>,
}

impl Acc {
    const NEW: Self = Self {
        n: 0.0,
        nn: 0.0,
        sum: 0.0,
        prod: 1.0,
        min: f64::INFINITY,
        max: f64::NEG_INFINITY,
        mean: 0.0,
        m2: 0.0,
        err: None,
    };
    fn add(&mut self, v: &Value) {
        match v {
            Value::Blank | Value::Missing => {}
            Value::Err(e) => {
                self.n += 1.0;
                if self.err.is_none() {
                    self.err = Some(*e);
                }
            }
            Value::Num(x) => {
                let x = *x;
                self.n += 1.0;
                self.nn += 1.0;
                self.sum += x;
                self.prod *= x;
                if x < self.min {
                    self.min = x;
                }
                if x > self.max {
                    self.max = x;
                }
                let d = x - self.mean;
                self.mean += d / self.nn;
                self.m2 += d * (x - self.mean);
            }
            _ => self.n += 1.0,
        }
    }
    fn finish(&self, agg: Agg) -> Value {
        let div0 = Value::Err(ErrCode::Div0);
        match agg {
            Agg::Count => return Value::Num(self.n),
            Agg::CountNums => return Value::Num(self.nn),
            _ => {}
        }
        if let Some(e) = self.err {
            return Value::Err(e);
        }
        let nn = self.nn;
        match agg {
            Agg::Average => if nn > 0.0 { Value::Num(self.sum / nn) } else { div0 },
            Agg::Max => Value::Num(if nn > 0.0 { self.max } else { 0.0 }),
            Agg::Min => Value::Num(if nn > 0.0 { self.min } else { 0.0 }),
            Agg::Product => Value::Num(if nn > 0.0 { self.prod } else { 0.0 }),
            Agg::StdDev => if nn > 1.0 { Value::Num((self.m2 / (nn - 1.0)).max(0.0).sqrt()) } else { div0 },
            Agg::StdDevp => if nn > 0.0 { Value::Num((self.m2 / nn).max(0.0).sqrt()) } else { div0 },
            Agg::Var => if nn > 1.0 { Value::Num(self.m2 / (nn - 1.0)) } else { div0 },
            Agg::Varp => if nn > 0.0 { Value::Num(self.m2 / nn) } else { div0 },
            _ => Value::Num(self.sum),
        }
    }
}

// ---------- config ----------

static EMPTY_MAP: std::sync::LazyLock<Map<String, J>> = std::sync::LazyLock::new(Map::new);

fn empty() -> &'static Map<String, J> {
    &EMPTY_MAP
}

fn obj(j: Option<&J>) -> &Map<String, J> {
    match j {
        Some(J::Object(o)) => o,
        _ => empty(),
    }
}

/// One value field of the configuration.
struct ValueDef<'a> {
    o: &'a Map<String, J>,
    agg: Agg,
}

impl ValueDef<'_> {
    /// v0 `valueName`.
    fn name(&self) -> String {
        if truthy(self.o.get("name")) {
            return jstr(self.o.get("name"));
        }
        let a = self.o.get("agg").filter(|a| truthy(Some(a))).map_or_else(|| "sum".to_string(), |a| jstr(Some(a)));
        format!("{} of {}", agg_label(&a).unwrap_or("Sum"), jstr(self.o.get("field")))
    }
    fn show_as(&self) -> &Map<String, J> {
        if truthy(self.o.get("showAs")) {
            obj(self.o.get("showAs"))
        } else {
            empty()
        }
    }
}

/// The configuration, normalized (v0 `normalize`) and with references to missing fields dropped.
#[allow(clippy::struct_excessive_bools)] // the configuration's own switches
struct Cfg<'a> {
    rows: Vec<String>,
    cols: Vec<String>,
    filters: Vec<String>,
    values: Vec<ValueDef<'a>>,
    fields: &'a Map<String, J>,
    layout: Option<&'a str>,
    subtotals: Option<&'a str>,
    row_grand: bool,
    col_grand: bool,
    empty_text: Option<&'a J>,
    banded: bool,
    repeat_labels: bool,
}

fn names(j: Option<&J>) -> Vec<String> {
    match j {
        Some(J::Array(a)) => a.iter().map(|x| jstr(Some(x))).collect(),
        _ => Vec::new(),
    }
}

impl<'a> Cfg<'a> {
    fn new(cfg: &'a J, src: Option<&Source>) -> Self {
        let o = obj(Some(cfg));
        let has = |k: &str| o.contains_key(k);
        let mut c = Cfg {
            rows: names(o.get("rows")),
            cols: names(o.get("cols")),
            filters: names(o.get("filters")),
            values: match o.get("values") {
                Some(J::Array(a)) => a
                    .iter()
                    .map(|v| {
                        let vo = obj(Some(v));
                        ValueDef { o: vo, agg: if vo.contains_key("agg") { Agg::of(vo.get("agg")) } else { Agg::Sum } }
                    })
                    .collect(),
                _ => Vec::new(),
            },
            fields: if truthy(o.get("fields")) { obj(o.get("fields")) } else { empty() },
            layout: if has("layout") { o.get("layout").and_then(J::as_str) } else { Some("compact") },
            subtotals: if has("subtotals") { o.get("subtotals").and_then(J::as_str) } else { Some("top") },
            row_grand: if has("rowGrand") { truthy(o.get("rowGrand")) } else { true },
            col_grand: if has("colGrand") { truthy(o.get("colGrand")) } else { true },
            empty_text: if has("emptyText") { o.get("emptyText") } else { None },
            banded: truthy(o.get("banded")),
            repeat_labels: truthy(o.get("repeatLabels")),
        };
        if let Some(src) = src {
            let exists = |n: &String| field_index(src, n).is_some();
            c.rows.retain(exists);
            c.cols.retain(exists);
            c.filters.retain(exists);
            c.values.retain(|v| field_index(src, &jstr(v.o.get("field"))).is_some());
        }
        c
    }
    fn fs(&self, field: &str) -> &'a Map<String, J> {
        let f = self.fields.get(field);
        if truthy(f) {
            obj(f)
        } else {
            empty()
        }
    }
    fn subtotal_on(&self, lv: &Level) -> bool {
        if self.subtotals == Some("none") {
            return false;
        }
        self.fs(&lv.field).get("subtotal") != Some(&J::Bool(false))
    }
    /// `cfg.values[x]` for an index from the configuration (`x || 0`).
    fn vi_of(&self, j: Option<&J>) -> Option<usize> {
        if truthy(j) {
            js::js_index(j.unwrap_or(&J::Null), self.values.len())
        } else {
            (!self.values.is_empty()).then_some(0)
        }
    }
}

/// Expands an area's field names into levels (date grouping can turn one field into several).
fn levels_for(src: &Source, cfg: &Cfg, names: &[String]) -> Vec<Level> {
    let mut out = Vec::new();
    for name in names {
        let Some(fi) = field_index(src, name) else { continue };
        let f = &src.fields[fi];
        let gj = cfg.fs(name).get("group");
        let g = obj(gj);
        let by = g.get("by");
        let by_len = match by {
            Some(J::Array(a)) => !a.is_empty(),
            Some(J::String(s)) => !s.is_empty(),
            _ => false,
        };
        let is_type = |t: &str| truthy(gj) && g.get("type").and_then(J::as_str) == Some(t);
        if is_type("date") && by_len {
            for p in DATE_PARTS {
                let pn = p.name().unwrap_or("");
                let has = match by {
                    Some(J::Array(a)) => a.iter().any(|x| x.as_str() == Some(pn)),
                    Some(J::String(s)) => s.contains(pn),
                    _ => false,
                };
                if has {
                    out.push(Level { field: name.clone(), fi, part: p, nf: None, num: None });
                }
            }
        } else if is_type("number") {
            let given = |k: &str| g.get(k).filter(|x| !x.is_null()).map(|x| jnum(Some(x)));
            let (mut st, mut en) = (given("start"), given("end"));
            if st.is_none() || en.is_none() {
                let (mut mn, mut mx) = (f64::INFINITY, f64::NEG_INFINITY);
                for r in &src.rows {
                    if let Some(Value::Num(v)) = r.get(fi) {
                        if *v < mn {
                            mn = *v;
                        }
                        if *v > mx {
                            mx = *v;
                        }
                    }
                }
                if st.is_none() {
                    st = Some(if mn.is_finite() { mn.floor() } else { 0.0 });
                }
                if en.is_none() {
                    en = Some(if mx.is_finite() { mx.ceil() } else { st.unwrap_or(0.0) });
                }
            }
            let byv = if truthy(by) { jnum(by) } else { 10.0 };
            let byv = if byv > 0.0 { byv } else { 1.0 };
            let st = st.unwrap_or(0.0);
            let int = |x: f64| x.is_finite() && x.fract() == 0.0;
            out.push(Level {
                field: name.clone(),
                fi,
                part: Part::Num,
                nf: None,
                num: Some(NumGroup { st, en: en.unwrap_or(0.0), by: byv, intg: int(byv) && int(st) }),
            });
        } else {
            out.push(Level { field: name.clone(), fi, part: Part::Plain, nf: f.nf.clone(), num: None });
        }
    }
    out
}

fn is_last(levels: &[Level], i: usize) -> bool {
    !levels[i + 1..].iter().any(|l| l.field == levels[i].field)
}

// ---------- trees ----------

const NONE: u32 = u32::MAX;

#[derive(Debug, Clone)]
struct Node {
    parent: u32,
    depth: u32,
    item: u32,
    label: Value,
    children: Vec<u32>,
    map: FxHashMap<u32, u32>,
}

#[derive(Debug, Clone)]
struct Tree {
    nodes: Vec<Node>,
}

impl Tree {
    fn new() -> Self {
        Self {
            nodes: vec![Node {
                parent: NONE,
                depth: 0,
                item: NONE,
                label: Value::text(""),
                children: Vec::new(),
                map: FxHashMap::default(),
            }],
        }
    }
    fn child(&mut self, n: u32, item: u32, label: impl FnOnce() -> Value) -> u32 {
        if let Some(&c) = self.nodes[n as usize].map.get(&item) {
            return c;
        }
        let id = self.nodes.len() as u32;
        let depth = self.nodes[n as usize].depth + 1;
        self.nodes.push(Node { parent: n, depth, item, label: label(), children: Vec::new(), map: FxHashMap::default() });
        let p = &mut self.nodes[n as usize];
        p.map.insert(item, id);
        p.children.push(id);
        id
    }
    fn get(&self, n: u32) -> &Node {
        &self.nodes[n as usize]
    }
    /// The node's ancestors below the root, top first, ending with the node.
    fn chain(&self, mut n: u32) -> Vec<u32> {
        let mut out = Vec::new();
        while n != NONE && self.get(n).depth > 0 {
            out.push(n);
            n = self.get(n).parent;
        }
        out.reverse();
        out
    }
}

struct Aggregated {
    row: Tree,
    col: Tree,
    accs: AccIndex,
    store: Vec<Acc>,
    v: usize,
}

/// Everything compute needs about the levels of the three areas.
struct Axes {
    row: Vec<Level>,
    col: Vec<Level>,
    fil: Vec<Level>,
    row_items: Vec<LevelItems>,
    col_items: Vec<LevelItems>,
}

fn node_label(lv_items: &LevelItems, item: u32, v: &Value) -> Value {
    let it = &lv_items.items[item as usize];
    if it.plain && !it.blank {
        v.clone()
    } else {
        it.label.clone()
    }
}

/// Where each (row node, column node) pair's accumulators start in the store: a table when the pairs fit in
/// one, a map otherwise.
enum AccIndex {
    Dense { cols: usize, at: Vec<u32> },
    Sparse(FxHashMap<(u32, u32), u32>),
}

const NO_ACC: u32 = u32::MAX;
/// The most pairs a table holds (16 MB of indexes).
const DENSE_MAX: usize = 1 << 22;

impl AccIndex {
    fn new(rows: usize, cols: usize) -> Self {
        if rows.saturating_mul(cols) <= DENSE_MAX {
            Self::Dense { cols, at: vec![NO_ACC; rows * cols] }
        } else {
            Self::Sparse(FxHashMap::default())
        }
    }
    fn get(&self, rn: u32, cn: u32) -> Option<u32> {
        match self {
            Self::Dense { cols, at } => at.get(rn as usize * cols + cn as usize).copied().filter(|&b| b != NO_ACC),
            Self::Sparse(m) => m.get(&(rn, cn)).copied(),
        }
    }
    /// The pair's start, made with `make` the first time.
    fn get_or(&mut self, rn: u32, cn: u32, make: impl FnOnce() -> u32) -> u32 {
        match self {
            Self::Dense { cols, at } => {
                let slot = &mut at[rn as usize * *cols + cn as usize];
                if *slot == NO_ACC {
                    *slot = make();
                }
                *slot
            }
            Self::Sparse(m) => *m.entry((rn, cn)).or_insert_with(make),
        }
    }
}

fn aggregate(src: &Source, cfg: &Cfg, ax: &Axes, include: &[bool]) -> Aggregated {
    let mut row = Tree::new();
    let mut col = Tree::new();
    let mut store: Vec<Acc> = Vec::new();
    let v = cfg.values.len();
    let vfi: Vec<Option<usize>> = cfg.values.iter().map(|d| field_index(src, &jstr(d.o.get("field")))).collect();
    let (r, m) = (ax.row.len(), ax.col.len());
    // first the trees, and each row's nodes on both axes
    let w = r + m + 2;
    let mut paths: Vec<u32> = Vec::new();
    for (i, data_row) in src.rows.iter().enumerate() {
        if !include[i] {
            continue;
        }
        let at = paths.len();
        paths.resize(at + w, 0);
        for a in 0..r {
            let li = &ax.row_items[a];
            let it = li.of_row[i];
            paths[at + a + 1] = row.child(paths[at + a], it, || node_label(li, it, data_row.get(ax.row[a].fi).unwrap_or(&Value::Blank)));
        }
        let c0 = at + r + 1;
        for b in 0..m {
            let li = &ax.col_items[b];
            let it = li.of_row[i];
            paths[c0 + b + 1] = col.child(paths[c0 + b], it, || node_label(li, it, data_row.get(ax.col[b].fi).unwrap_or(&Value::Blank)));
        }
    }
    // then the values, row by row as v0 adds them
    let mut accs = AccIndex::new(row.nodes.len(), col.nodes.len());
    let mut k = 0;
    for (i, data_row) in src.rows.iter().enumerate() {
        if !include[i] {
            continue;
        }
        let p = &paths[k * w..(k + 1) * w];
        k += 1;
        let (rn, cn) = p.split_at(r + 1);
        for &rp in rn {
            for &cp in cn {
                let base = accs.get_or(rp, cp, || {
                    let b = store.len() as u32;
                    store.extend(std::iter::repeat_n(Acc::NEW, v));
                    b
                }) as usize;
                for (x, fi) in vfi.iter().enumerate() {
                    store[base + x].add(fi.and_then(|f| data_row.get(f)).unwrap_or(&Value::Blank));
                }
            }
        }
    }
    Aggregated { row, col, accs, store, v }
}

impl Aggregated {
    /// v0 `rawValue`: `vi` is `None` for an index with no value definition (reading it throws).
    fn raw(&self, cfg: &Cfg, rn: u32, cn: u32, vi: Option<usize>) -> Result<Option<Value>, Throw> {
        let Some(base) = self.accs.get(rn, cn) else { return Ok(None) };
        let vi = vi.ok_or_else(type_error)?;
        debug_assert!(vi < self.v);
        Ok(Some(self.store[base as usize + vi].finish(cfg.values[vi].agg)))
    }
    fn raw_ok(&self, cfg: &Cfg, rn: u32, cn: u32, vi: usize) -> Option<Value> {
        self.raw(cfg, rn, cn, Some(vi)).ok().flatten()
    }
}

// ---------- filters ----------

/// v0 `cmpLabel`.
fn cmp_label(a: &Jv, b: &Jv) -> f64 {
    if let (Jv::Num(x), Jv::Num(y)) = (a, b) {
        return x - y;
    }
    js::ord_num(js::locale_compare(&js::lower(&a.string()), &js::lower(&b.string())))
}

/// UTF-16 `indexOf`.
fn index_of(s: &str, t: &str) -> Option<usize> {
    let s: Vec<u16> = s.encode_utf16().collect();
    let t: Vec<u16> = t.encode_utf16().collect();
    if t.is_empty() {
        return Some(0);
    }
    s.windows(t.len()).position(|w| w == t.as_slice())
}

fn ends_with16(s: &str, t: &str) -> bool {
    // s.slice(s.length - t.length) === t (a longer t compares the whole of s)
    let s: Vec<u16> = s.encode_utf16().collect();
    let t: Vec<u16> = t.encode_utf16().collect();
    let k = s.len().saturating_sub(t.len());
    s[k..] == t[..]
}

/// v0 `testOp`.
fn test_op(op: Option<&str>, x: &Jv, v: &Jv, v2: &Jv) -> bool {
    let lo = |j: &Jv| js::lower(&j.string());
    match op {
        Some("eq") => cmp_label(x, v) == 0.0,
        Some("ne") => cmp_label(x, v) != 0.0,
        Some("gt") => cmp_label(x, v) > 0.0,
        Some("ge") => cmp_label(x, v) >= 0.0,
        Some("lt") => cmp_label(x, v) < 0.0,
        Some("le") => cmp_label(x, v) <= 0.0,
        Some("between") => cmp_label(x, v) >= 0.0 && cmp_label(x, v2) <= 0.0,
        Some("notBetween") => cmp_label(x, v) < 0.0 || cmp_label(x, v2) > 0.0,
        Some("begins") => index_of(&lo(x), &lo(v)) == Some(0),
        Some("notBegins") => index_of(&lo(x), &lo(v)) != Some(0),
        Some("ends") => ends_with16(&lo(x), &lo(v)),
        Some("notEnds") => !ends_with16(&lo(x), &lo(v)),
        Some("contains") => index_of(&lo(x), &lo(v)).is_some(),
        Some("notContains") => index_of(&lo(x), &lo(v)).is_none(),
        _ => true,
    }
}

/// v0 `coerce`: a numeric string compared with a number label becomes a number.
fn coerce(v: Option<&J>, like: &Jv) -> Jv {
    if let (Jv::Num(_), Some(J::String(s))) = (like, v) {
        if !numfmt::input::js_trim(s).is_empty() {
            let n = js::str_to_number(s);
            if n.is_finite() {
                return Jv::Num(n);
            }
        }
    }
    Jv::of(v)
}

fn field_set(fs: &Map<String, J>, key: &str) -> Option<FxHashSet<String>> {
    match fs.get(key) {
        Some(J::Array(a)) if !a.is_empty() => Some(a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()),
        _ => None,
    }
}

/// Rows to include after report filters, manual item filters and label filters (v0 `baseInclude`).
fn base_include(src: &Source, cfg: &Cfg, levels: &[(&Level, &LevelItems)]) -> Vec<bool> {
    let n = src.rows.len();
    let mut inc = vec![true; n];
    let all: Vec<Level> = levels.iter().map(|(l, _)| (*l).clone()).collect();
    for (k, (lv, li)) in levels.iter().enumerate() {
        let fs = cfg.fs(&lv.field);
        let hidden = field_set(fs, "hidden");
        let lf = obj(fs.get("labelFilter"));
        let lf_on = truthy(fs.get("labelFilter")) && truthy(lf.get("op")) && is_last(&all, k);
        if hidden.is_none() && !lf_on {
            continue;
        }
        // the decision depends only on the item: make it once per item
        let ok: Vec<bool> = li
            .items
            .iter()
            .map(|it| {
                if hidden.as_ref().is_some_and(|h| h.contains(&it.key)) {
                    return false;
                }
                if lf_on {
                    let lab = if it.blank {
                        Jv::Str(BLANK_LABEL.into())
                    } else if matches!(it.label, Value::Num(_))
                        && lv.nf.as_deref().is_some_and(|s| !s.is_empty())
                        && matches!(lf.get("v"), Some(J::String(_)))
                    {
                        Jv::Str(display_text(&it.label, lv.nf.as_deref()))
                    } else {
                        Jv::of_value(&it.label)
                    };
                    let op = lf.get("op").and_then(J::as_str);
                    if !test_op(op, &lab, &coerce(lf.get("v"), &lab), &coerce(lf.get("v2"), &lab)) {
                        return false;
                    }
                }
                true
            })
            .collect();
        for (i, x) in inc.iter_mut().enumerate() {
            if *x && !ok[li.of_row[i] as usize] {
                *x = false;
            }
        }
    }
    inc
}

fn num_of(v: Option<Value>) -> Option<f64> {
    v.and_then(|v| if let Value::Num(x) = v { Some(x) } else { None })
}

/// Value filters and top N: the nodes they hide (v0 `valueFilterExclusions`).
fn value_filter_exclusions(agg: &Aggregated, cfg: &Cfg, levels: &[Level], row_axis: bool) -> Result<Vec<bool>, Throw> {
    let tree = if row_axis { &agg.row } else { &agg.col };
    let mut out = vec![false; tree.nodes.len()];
    let vcount = cfg.values.len();
    for (depth, lv) in levels.iter().enumerate() {
        if !is_last(levels, depth) {
            continue;
        }
        let fs = cfg.fs(&lv.field);
        let vf = obj(fs.get("valueFilter"));
        let vf_on = truthy(fs.get("valueFilter")) && truthy(vf.get("op"));
        let top = obj(fs.get("top"));
        let top_on = truthy(fs.get("top")) && jnum(top.get("n")) > 0.0;
        if !vf_on && !top_on {
            continue;
        }
        let parents: Vec<u32> =
            tree.nodes.iter().enumerate().filter(|(_, n)| n.depth as usize == depth).map(|(i, _)| i as u32).collect();
        for p in parents {
            let children = &tree.get(p).children;
            let val = |n: u32, vi: Option<usize>| -> Result<Option<f64>, Throw> {
                let v = if row_axis { agg.raw(cfg, n, 0, vi)? } else { agg.raw(cfg, 0, n, vi)? };
                Ok(num_of(v))
            };
            let mut keep: Vec<u32> = children.clone();
            if vf_on {
                let vi = cfg.vi_of(vf.get("vi"));
                let (a, b) = (Jv::Num(jnum(vf.get("v"))), Jv::Num(jnum(vf.get("v2"))));
                let op = vf.get("op").and_then(J::as_str);
                let mut k2 = Vec::with_capacity(keep.len());
                for &n in &keep {
                    if let Some(x) = val(n, vi)? {
                        if test_op(op, &Jv::Num(x), &a, &b) {
                            k2.push(n);
                        }
                    }
                }
                keep = k2;
            }
            if top_on && vcount > 0 {
                let vi = cfg.vi_of(top.get("vi"));
                let tn = jnum(top.get("n"));
                let by = top.get("by").and_then(J::as_str);
                let bottom = top.get("dir").and_then(J::as_str) == Some("bottom");
                // the comparator reads every item once there are two; the sum reads them all
                if vi.is_none() && (keep.len() >= 2 || (by == Some("sum") && !keep.is_empty())) {
                    return Err(type_error());
                }
                let vals: FxHashMap<u32, Option<f64>> =
                    keep.iter().map(|&n| (n, vi.and_then(|vi| num_of(agg.raw_ok(cfg, if row_axis { n } else { 0 }, if row_axis { 0 } else { n }, vi))))).collect();
                let mut sorted = keep.clone();
                js::js_sort(&mut sorted, |a, b| {
                    let (x, y) = (vals[a], vals[b]);
                    match (x, y) {
                        (None, _) => 1.0,
                        (_, None) => -1.0,
                        (Some(x), Some(y)) => {
                            if bottom {
                                x - y
                            } else {
                                y - x
                            }
                        }
                    }
                });
                let or0 = |x: Option<f64>| x.filter(|x| !x.is_nan() && *x != 0.0).unwrap_or(0.0);
                let len = sorted.len() as f64;
                let n = if by == Some("percent") {
                    (len * tn / 100.0).ceil().max(1.0)
                } else if by == Some("sum") {
                    let total = sorted.iter().fold(0.0, |s, x| s + or0(vals[x]));
                    let mut acc = 0.0;
                    let mut n = 0usize;
                    while n < sorted.len() && acc < total * tn / 100.0 {
                        acc += or0(vals[&sorted[n]]);
                        n += 1;
                    }
                    n as f64
                } else {
                    tn
                };
                let take = if n.is_nan() { 0 } else { n.trunc().clamp(0.0, len) as usize };
                let set: FxHashSet<u32> = sorted[..take].iter().copied().collect();
                keep.retain(|x| set.contains(x));
            }
            let ks: FxHashSet<u32> = keep.into_iter().collect();
            for &c in children {
                if !ks.contains(&c) {
                    out[c as usize] = true;
                }
            }
        }
    }
    Ok(out)
}

fn sort_tree(tree: &mut Tree, levels: &[Level], li: &[LevelItems], cfg: &Cfg, agg: &Aggregated, row_axis: bool) -> Result<(), Throw> {
    let mut stack = vec![0u32];
    while let Some(n) = stack.pop() {
        let node = tree.get(n);
        if node.children.is_empty() {
            continue;
        }
        let depth = node.depth as usize;
        let lv = levels.get(depth);
        let fs = lv.map_or(empty(), |l| cfg.fs(&l.field));
        let s = obj(fs.get("sort"));
        let s = if truthy(fs.get("sort")) { s } else { empty() };
        let dir = if s.get("dir").and_then(J::as_str) == Some("desc") { -1.0 } else { 1.0 };
        let mut ch = node.children.clone();
        if s.get("by").and_then(J::as_str) == Some("value") && !cfg.values.is_empty() {
            let x = if truthy(s.get("vi")) { jnum(s.get("vi")) } else { 0.0 };
            let x = x.min((cfg.values.len() - 1) as f64);
            let vi = if x.is_nan() { None } else { js::index_of_num(x, cfg.values.len()) };
            if vi.is_none() && ch.len() >= 2 {
                return Err(type_error());
            }
            let vals: FxHashMap<u32, Option<f64>> = ch
                .iter()
                .map(|&c| (c, vi.and_then(|vi| num_of(agg.raw_ok(cfg, if row_axis { c } else { 0 }, if row_axis { 0 } else { c }, vi)))))
                .collect();
            js::js_sort(&mut ch, |a, b| match (vals[a], vals[b]) {
                (None, None) => 0.0,
                (None, _) => 1.0,
                (_, None) => -1.0,
                (Some(x), Some(y)) => (x - y) * dir,
            });
        } else if let Some(lv_items) = li.get(depth) {
            let info = |c: u32| {
                let nd = tree.get(c);
                let it = &lv_items.items[nd.item as usize];
                (it.blank, if it.plain { nd.label.clone() } else { it.sort.clone() })
            };
            let keys: FxHashMap<u32, (bool, Value)> = ch.iter().map(|&c| (c, info(c))).collect();
            js::js_sort(&mut ch, |a, b| {
                let (ba, sa) = &keys[a];
                let (bb, sb) = &keys[b];
                if *ba || *bb {
                    return if ba == bb {
                        0.0
                    } else if *ba {
                        1.0
                    } else {
                        -1.0
                    };
                }
                js::ord_num(sort_compare(sa, sb)) * dir
            });
        }
        stack.extend(ch.iter().rev());
        tree.nodes[n as usize].children = ch;
    }
    Ok(())
}

// ---------- compute + layout ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RowType {
    Item,
    Head,
    Sub,
    Grand,
}

impl RowType {
    fn name(self) -> &'static str {
        match self {
            Self::Item => "item",
            Self::Head => "head",
            Self::Sub => "sub",
            Self::Grand => "grand",
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct RowRef {
    node: u32,
    ty: RowType,
    parent: bool,
    solo: bool,
}

#[derive(Debug, Clone, Copy)]
struct ColItem {
    node: u32,
    ty: RowType,
}

/// A computed PivotTable: the result the page reads ([`Computed::text`]) and what drill-down needs.
pub struct Computed {
    /// The result for the page but its cells.
    json: J,
    cells: Vec<Vec<Option<Cell>>>,
    include: Vec<bool>,
    row_refs: Vec<Option<RowRef>>,
    col_refs: Vec<Option<(usize, usize)>>,
    col_items: Vec<ColItem>,
    row_tree: Tree,
    col_tree: Tree,
    row_items: Vec<LevelItems>,
    col_items_lv: Vec<LevelItems>,
}

impl Computed {
    /// The result for the page, as JSON text: `{cells: [[{v, k, l, nf, b?, d?, t?} | null]], width, …}`. The
    /// cells are written straight out (a large PivotTable has hundreds of thousands).
    pub fn text(&self) -> String {
        let rest = self.json.to_string();
        let mut out: Vec<u8> = Vec::with_capacity(rest.len() + self.cells.len() * self.cells.first().map_or(0, Vec::len) * 48);
        out.extend_from_slice(b"{\"cells\":[");
        for (r, row) in self.cells.iter().enumerate() {
            if r > 0 {
                out.push(b',');
            }
            out.push(b'[');
            for (c, cell) in row.iter().enumerate() {
                if c > 0 {
                    out.push(b',');
                }
                let Some(cell) = cell else {
                    out.extend_from_slice(b"null");
                    continue;
                };
                out.extend_from_slice(b"{\"v\":");
                write_json(&mut out, &cell.v);
                out.extend_from_slice(b",\"k\":");
                let _ = serde_json::to_writer(&mut out, cell.k);
                out.extend_from_slice(b",\"l\":");
                out.extend_from_slice(cell.l.to_string().as_bytes());
                out.extend_from_slice(b",\"nf\":");
                write_json(&mut out, &cell.nf);
                if let Some(b) = cell.b {
                    out.extend_from_slice(b",\"b\":");
                    out.extend_from_slice(b.to_string().as_bytes());
                }
                if cell.d {
                    out.extend_from_slice(b",\"d\":1");
                }
                if cell.t {
                    out.extend_from_slice(b",\"t\":1");
                }
                out.push(b'}');
            }
            out.push(b']');
        }
        out.push(b']');
        // the other members: `rest` is an object with members
        out.push(b',');
        out.extend_from_slice(&rest.as_bytes()[1..]);
        String::from_utf8(out).unwrap_or_default()
    }
    /// The result for the page as a JSON value.
    pub fn to_json(&self) -> J {
        serde_json::from_str(&self.text()).unwrap_or(J::Null)
    }
}

fn write_json(out: &mut Vec<u8>, v: &J) {
    let _ = serde_json::to_writer(&mut *out, v);
}

/// Computes a PivotTable (v0 `compute`).
///
/// # Errors
/// What v0 throws: a value filter, top N or value sort naming a value field that doesn't exist.
pub fn compute(src: &Source, config: &J) -> Result<Computed, Throw> {
    let cfg = Cfg::new(config, Some(src));
    let row = levels_for(src, &cfg, &cfg.rows);
    let col = levels_for(src, &cfg, &cfg.cols);
    let fil = levels_for(src, &cfg, &cfg.filters);
    let row_items: Vec<LevelItems> = row.iter().map(|l| LevelItems::new(l, src)).collect();
    let col_items: Vec<LevelItems> = col.iter().map(|l| LevelItems::new(l, src)).collect();
    let fil_items: Vec<LevelItems> = fil.iter().map(|l| LevelItems::new(l, src)).collect();
    let all: Vec<(&Level, &LevelItems)> =
        row.iter().zip(&row_items).chain(col.iter().zip(&col_items)).chain(fil.iter().zip(&fil_items)).collect();
    let mut include = base_include(src, &cfg, &all);
    let ax = Axes { row, col, fil, row_items, col_items };
    let mut agg = aggregate(src, &cfg, &ax, &include);
    let ex_r = value_filter_exclusions(&agg, &cfg, &ax.row, true)?;
    let ex_c = value_filter_exclusions(&agg, &cfg, &ax.col, false)?;
    if ex_r.iter().any(|x| *x) || ex_c.iter().any(|x| *x) {
        for (i, inc) in include.iter_mut().enumerate() {
            if !*inc {
                continue;
            }
            let mut n = 0u32;
            for li in &ax.row_items {
                n = agg.row.get(n).map[&li.of_row[i]];
                if ex_r[n as usize] {
                    *inc = false;
                    break;
                }
            }
            if !*inc {
                continue;
            }
            let mut n = 0u32;
            for li in &ax.col_items {
                n = agg.col.get(n).map[&li.of_row[i]];
                if ex_c[n as usize] {
                    *inc = false;
                    break;
                }
            }
        }
        agg = aggregate(src, &cfg, &ax, &include);
    }
    let mut rt = std::mem::replace(&mut agg.row, Tree::new());
    sort_tree(&mut rt, &ax.row, &ax.row_items, &cfg, &agg, true)?;
    agg.row = rt;
    let mut ct = std::mem::replace(&mut agg.col, Tree::new());
    sort_tree(&mut ct, &ax.col, &ax.col_items, &cfg, &agg, false)?;
    agg.col = ct;
    Ok(layout(src, &cfg, agg, ax, include))
}

fn cap(s: &str) -> String {
    let mut c = s.chars();
    c.next().map_or_else(String::new, |f| f.to_uppercase().collect::<String>() + c.as_str())
}

struct Grid {
    cells: Vec<Vec<Option<Cell>>>,
}

#[derive(Debug, Clone)]
struct Cell {
    v: J,
    k: &'static str,
    l: u32,
    nf: J,
    b: Option<u32>,
    d: bool,
    t: bool,
}

impl Grid {
    fn put(&mut self, r: usize, c: usize, v: J, k: &'static str, l: u32, nf: J) {
        self.cells[r][c] = Some(Cell { v, k, l, nf, b: None, d: false, t: false });
    }
    fn cell(&mut self, r: usize, c: usize) -> &mut Cell {
        self.cells[r][c].get_or_insert(Cell { v: J::Null, k: "", l: 0, nf: J::Null, b: None, d: false, t: false })
    }
}

fn nf_json(nf: Option<&str>) -> J {
    nf.filter(|s| !s.is_empty()).map_or(J::Null, |s| J::String(s.into()))
}

#[allow(clippy::too_many_lines)]
fn layout(src: &Source, cfg: &Cfg, agg: Aggregated, ax: Axes, include: Vec<bool>) -> Computed {
    let v = cfg.values.len();
    let (r_n, m_n) = (ax.row.len(), ax.col.len());
    let tab = cfg.layout == Some("tabular");
    let outline = cfg.layout == Some("outline");
    let compact = !tab && !outline;
    let sub_bottom = tab || cfg.subtotals == Some("bottom");
    let rows_t = &agg.row;
    let cols_t = &agg.col;
    let label_text = |t: &Tree, lvls: &[Level], n: u32| -> String {
        let nd = t.get(n);
        match &nd.label {
            Value::Text(s) => s.to_string(),
            other => display_text(other, lvls.get(nd.depth as usize - 1).and_then(|l| l.nf.as_deref())),
        }
    };
    let level_nf = |lvls: &[Level], t: &Tree, n: u32| -> J { nf_json(lvls.get(t.get(n).depth as usize - 1).and_then(|l| l.nf.as_deref())) };
    // ----- columns -----
    let mut col_items: Vec<ColItem> = Vec::new();
    if m_n > 0 {
        fn walk(t: &Tree, n: u32, cfg: &Cfg, lv: &[Level], out: &mut Vec<ColItem>) {
            for &ch in &t.get(n).children {
                if t.get(ch).children.is_empty() {
                    out.push(ColItem { node: ch, ty: RowType::Item });
                } else {
                    walk(t, ch, cfg, lv, out);
                    if cfg.subtotal_on(&lv[t.get(ch).depth as usize - 1]) {
                        out.push(ColItem { node: ch, ty: RowType::Sub });
                    }
                }
            }
        }
        walk(cols_t, 0, cfg, &ax.col, &mut col_items);
        if cfg.row_grand {
            col_items.push(ColItem { node: 0, ty: RowType::Grand });
        }
    } else {
        col_items.push(ColItem { node: 0, ty: RowType::Item });
    }
    let data_cols: Vec<(usize, usize)> = (0..col_items.len()).flat_map(|ci| (0..v).map(move |vi| (ci, vi))).collect();
    // ----- rows -----
    let mut row_items: Vec<RowRef> = Vec::new();
    if r_n > 0 {
        fn walk(t: &Tree, n: u32, cfg: &Cfg, lv: &[Level], tab: bool, sub_bottom: bool, out: &mut Vec<RowRef>) {
            for &ch in &t.get(n).children {
                let level = &lv[t.get(ch).depth as usize - 1];
                if t.get(ch).children.is_empty() {
                    out.push(RowRef { node: ch, ty: RowType::Item, parent: false, solo: false });
                    continue;
                }
                let sub = cfg.subtotal_on(level);
                if tab {
                    walk(t, ch, cfg, lv, tab, sub_bottom, out);
                    if sub {
                        out.push(RowRef { node: ch, ty: RowType::Sub, parent: false, solo: false });
                    }
                    continue;
                }
                let ty = if sub && !sub_bottom { RowType::Item } else { RowType::Head };
                out.push(RowRef { node: ch, ty, parent: true, solo: false });
                walk(t, ch, cfg, lv, tab, sub_bottom, out);
                if sub && sub_bottom {
                    out.push(RowRef { node: ch, ty: RowType::Sub, parent: false, solo: false });
                }
            }
        }
        walk(rows_t, 0, cfg, &ax.row, tab, sub_bottom, &mut row_items);
        if cfg.col_grand {
            row_items.push(RowRef { node: 0, ty: RowType::Grand, parent: false, solo: false });
        }
    } else if v > 0 {
        row_items.push(RowRef { node: 0, ty: RowType::Item, parent: false, solo: true });
    }
    // ----- geometry -----
    let label_cols = if r_n > 0 {
        if compact {
            1
        } else {
            r_n
        }
    } else {
        usize::from(m_n > 0)
    };
    let hdr_rows = if m_n > 0 { 1 + m_n + usize::from(v > 1) } else { usize::from(v > 0 || r_n > 0) };
    let width = (if cfg.filters.is_empty() { 1 } else { 2 }).max(label_cols + data_cols.len());
    let f_n = if ax.fil.is_empty() { 0 } else { cfg.filters.len() };
    let body_top = if f_n > 0 { f_n + 1 } else { 0 };
    let height = body_top + hdr_rows + row_items.len();
    let mut g = Grid { cells: vec![vec![None; width]; height] };
    let s = |x: &str| J::String(x.to_string());
    // ----- report filters -----
    let mut filter_cells = Vec::new();
    for (i, name) in cfg.filters.iter().enumerate() {
        let fs = cfg.fs(name);
        let hid: Vec<&str> = match fs.get("hidden") {
            Some(J::Array(a)) => a.iter().map(|x| x.as_str().unwrap_or("\u{0}")).collect(),
            _ => Vec::new(),
        };
        let mut label = "(All)".to_string();
        if !hid.is_empty() {
            if let Some(fi) = field_index(src, name) {
                let mut seen: FxHashMap<String, Value> = FxHashMap::default();
                let mut order: Vec<String> = Vec::new();
                for r in &src.rows {
                    let it = plain(r.get(fi).unwrap_or(&Value::Blank));
                    if let std::collections::hash_map::Entry::Vacant(e) = seen.entry(it.key) {
                        order.push(e.key().clone());
                        e.insert(it.label);
                    }
                }
                let vis: Vec<&String> = order.iter().filter(|k| !hid.contains(&k.as_str())).collect();
                label = if vis.len() == 1 {
                    let t = display_text(&seen[vis[0]], src.fields[fi].nf.as_deref());
                    if t.is_empty() {
                        BLANK_LABEL.into()
                    } else {
                        t
                    }
                } else if vis.is_empty() {
                    "(None)".into()
                } else {
                    "(Multiple Items)".into()
                };
            }
        }
        g.put(i, 0, s(name), "fl", 0, J::Null);
        g.put(i, 1, J::String(label), "fv", 0, J::Null);
        filter_cells.push(json!({ "r": i, "c": 1, "field": name }));
    }
    // ----- header -----
    let top = body_top;
    let vname = |vi: usize| cfg.values[vi].name();
    let mut header_cells = Vec::new();
    if hdr_rows > 0 {
        if m_n > 0 {
            g.put(top, 0, if v == 1 { J::String(vname(0)) } else { J::Null }, "cap", 0, J::Null);
            for c in 1..width {
                g.put(top, c, J::Null, "cap", 0, J::Null);
            }
            if label_cols < width {
                g.put(top, label_cols, s("Column Labels"), "cap", 0, J::Null);
                header_cells.push(json!({ "r": top, "c": label_cols, "axis": "col" }));
            }
            for lvl in 0..m_n + usize::from(v > 1) {
                for c in 0..width {
                    g.put(top + 1 + lvl, c, J::Null, "ch", 0, J::Null);
                }
            }
            let mut prev: Option<Vec<u32>> = None;
            for (j, &(ci, vi)) in data_cols.iter().enumerate() {
                let c = label_cols + j;
                let it = col_items[ci];
                if it.ty == RowType::Item {
                    let chain = cols_t.chain(it.node);
                    for (d, &nd) in chain.iter().enumerate() {
                        if prev.as_ref().is_none_or(|p| p.get(d) != Some(&nd)) {
                            g.put(top + 1 + d, c, js::to_json(&cols_t.get(nd).label), "ch", 0, level_nf(&ax.col, cols_t, nd));
                        }
                    }
                    prev = Some(chain);
                } else {
                    prev = None;
                    let grand = it.ty == RowType::Grand;
                    if vi == 0 {
                        let r = if grand { top + 1 } else { top + cols_t.get(it.node).depth as usize };
                        let t = if grand { "Grand Total".to_string() } else { label_text(cols_t, &ax.col, it.node) + " Total" };
                        g.put(r, c, J::String(t), if grand { "chg" } else { "chs" }, 0, J::Null);
                    } else {
                        let cell = g.cell(top + 1, c);
                        if cell.k == "ch" {
                            cell.k = if grand { "chg" } else { "chs" };
                        }
                    }
                }
                if v > 1 {
                    let lab = match it.ty {
                        RowType::Grand => format!("Total {}", vname(vi)),
                        RowType::Sub => format!("{} {}", label_text(cols_t, &ax.col, it.node), vname(vi)),
                        _ => vname(vi),
                    };
                    let k = match it.ty {
                        RowType::Item => "ch",
                        RowType::Grand => "chg",
                        _ => "chs",
                    };
                    g.put(top + m_n + 1, c, J::String(lab), k, 0, J::Null);
                }
            }
        } else {
            for c in 0..width {
                g.put(top, c, J::Null, "ch", 0, J::Null);
            }
            for (j, &(_, vi)) in data_cols.iter().enumerate() {
                g.put(top, label_cols + j, J::String(vname(vi)), "ch", 0, J::Null);
            }
        }
        let hr = top + hdr_rows - 1;
        if r_n > 0 {
            if compact {
                g.put(hr, 0, s("Row Labels"), "rh", 0, J::Null);
                header_cells.push(json!({ "r": hr, "c": 0, "axis": "row" }));
            } else {
                for (i, lv) in ax.row.iter().enumerate() {
                    let t = match lv.part.name() {
                        Some(p) if p != "num" && !is_last(&ax.row, i) => cap(p),
                        _ => lv.field.clone(),
                    };
                    g.put(hr, i, J::String(t), "rh", 0, J::Null);
                    header_cells.push(json!({ "r": hr, "c": i, "axis": "row", "field": lv.field }));
                }
            }
        }
    }
    // ----- body -----
    let mut row_refs: Vec<Option<RowRef>> = vec![None; height];
    let mut col_refs: Vec<Option<(usize, usize)>> = vec![None; width];
    for (j, dc) in data_cols.iter().enumerate() {
        col_refs[label_cols + j] = Some(*dc);
    }
    let mut band: u32 = 0;
    let empty_text = cfg.empty_text.filter(|e| !e.is_null() && e.as_str() != Some(""));
    for (i, ri) in row_items.iter().enumerate() {
        let r = top + hdr_rows + i;
        let n = ri.node;
        let is_grand = ri.ty == RowType::Grand;
        let is_sub = ri.ty == RowType::Sub;
        let is_head = ri.ty == RowType::Head;
        let role = if is_grand {
            "g"
        } else if is_sub {
            "s"
        } else if ri.parent {
            "p"
        } else {
            "r"
        };
        if !is_grand && !is_sub && !ri.parent {
            band += 1;
        }
        for c in 0..width {
            g.put(r, c, J::Null, role, 0, J::Null);
        }
        if role == "r" && cfg.banded {
            for c in 0..width {
                g.cell(r, c).b = Some(band % 2);
            }
        }
        let nd = rows_t.get(n);
        if is_grand {
            g.put(r, 0, s("Grand Total"), "g", 0, J::Null);
        } else if ri.solo {
            let t = if label_cols > 0 { J::String(if v == 1 { vname(0) } else { "Values".into() }) } else { J::Null };
            g.put(r, 0, t, "r", 0, J::Null);
        } else if compact {
            if is_sub {
                g.put(r, 0, J::String(label_text(rows_t, &ax.row, n) + " Total"), role, nd.depth - 1, J::Null);
            } else {
                g.put(r, 0, js::to_json(&nd.label), role, nd.depth - 1, level_nf(&ax.row, rows_t, n));
            }
        } else {
            let col = (label_cols - 1).min(nd.depth as usize - 1);
            if is_sub {
                g.put(r, col, J::String(label_text(rows_t, &ax.row, n) + " Total"), role, 0, J::Null);
            } else {
                g.put(r, col, js::to_json(&nd.label), role, 0, level_nf(&ax.row, rows_t, n));
            }
            if tab && !is_sub {
                let (mut p, mut cur) = (nd.parent, n);
                let mut cc = col as isize - 1;
                while p != NONE && rows_t.get(p).depth > 0 && cc >= 0 {
                    let pn = rows_t.get(p);
                    if pn.children.first() == Some(&cur) || cfg.repeat_labels {
                        g.put(r, cc as usize, js::to_json(&pn.label), role, 0, level_nf(&ax.row, rows_t, p));
                    }
                    cur = p;
                    p = pn.parent;
                    cc -= 1;
                }
            } else if cfg.repeat_labels && !is_sub {
                let mut p = nd.parent;
                let mut cc = col as isize - 1;
                while p != NONE && rows_t.get(p).depth > 0 && cc >= 0 {
                    let pn = rows_t.get(p);
                    g.put(r, cc as usize, js::to_json(&pn.label), role, 0, level_nf(&ax.row, rows_t, p));
                    p = pn.parent;
                    cc -= 1;
                }
            }
        }
        row_refs[r] = Some(*ri);
        if is_head {
            continue;
        }
        for (j, &(ci, vi)) in data_cols.iter().enumerate() {
            let c = label_cols + j;
            let vdef = &cfg.values[vi];
            let val = show_as(&agg, cfg, &ax, n, col_items[ci].node, vi);
            let mut out = val.as_ref().map_or(J::Null, js::to_json);
            if val.is_none() {
                if let Some(e) = empty_text {
                    out = e.clone();
                }
            }
            let sa = vdef.show_as().get("type");
            let pct = matches!(sa.and_then(J::as_str), Some("pctGrand" | "pctCol" | "pctRow" | "pctOf" | "pctDiff"))
                && truthy(vdef.o.get("showAs"));
            let nf = if truthy(vdef.o.get("nf")) {
                vdef.o.get("nf").cloned().unwrap_or(J::Null)
            } else if pct {
                s("0.00%")
            } else {
                J::Null
            };
            g.put(r, c, out, role, 0, nf);
            let cell = g.cell(r, c);
            if role == "r" && cfg.banded {
                cell.b = Some(band % 2);
            }
            cell.d = true;
            if matches!(col_items[ci].ty, RowType::Grand | RowType::Sub) {
                cell.t = true;
            }
        }
    }
    // ----- the result for the page -----
    let lv_json = |l: &[Level]| -> J {
        J::Array(l.iter().map(|x| json!({ "field": x.field, "fi": x.fi, "part": x.part.name(), "nf": nf_json(x.nf.as_deref()) })).collect())
    };
    let nodes_json = |t: &Tree, li: &[LevelItems]| -> J {
        J::Array(
            t.nodes
                .iter()
                .map(|n| {
                    if n.depth == 0 {
                        return json!([-1, "", "", false]);
                    }
                    let it = &li[n.depth as usize - 1].items[n.item as usize];
                    json!([n.parent, it.key, js::to_json(&n.label), it.blank])
                })
                .collect(),
        )
    };
    let json = json!({
        "width": width, "height": height, "bodyTop": body_top, "hdrRows": hdr_rows, "labelCols": label_cols,
        "dataTop": top + hdr_rows, "valueCount": v,
        "filterCells": filter_cells, "headerCells": header_cells,
        "rowLevels": lv_json(&ax.row), "colLevels": lv_json(&ax.col),
        "rowNodes": nodes_json(rows_t, &ax.row_items), "colNodes": nodes_json(cols_t, &ax.col_items),
        "rowRefs": row_refs.iter().map(|r| r.map_or(J::Null, |r| json!([r.ty.name(), r.node, r.parent, r.solo]))).collect::<Vec<_>>(),
        "colItems": col_items.iter().map(|c| json!([c.ty.name(), c.node])).collect::<Vec<_>>(),
        "colRefs": col_refs.iter().map(|c| c.map_or(J::Null, |(ci, vi)| json!([ci, vi]))).collect::<Vec<_>>(),
    });
    let Aggregated { row, col, .. } = agg;
    Computed {
        json,
        cells: g.cells,
        include,
        row_refs,
        col_refs,
        col_items,
        row_tree: row,
        col_tree: col,
        row_items: ax.row_items,
        col_items_lv: ax.col_items,
    }
}

// ---------- show values as ----------

fn div(a: Value, b: Option<Value>) -> Value {
    if !matches!(a, Value::Num(_)) {
        return a;
    }
    if let Some(Value::Err(e)) = b {
        return Value::Err(e);
    }
    match (a, b) {
        (Value::Num(x), Some(Value::Num(y))) if y != 0.0 => Value::Num(x / y),
        _ => Value::Err(ErrCode::Div0),
    }
}

fn show_as(agg: &Aggregated, cfg: &Cfg, ax: &Axes, rn: u32, cn: u32, vi: usize) -> Option<Value> {
    let vdef = &cfg.values[vi];
    let sa = vdef.show_as();
    let raw = agg.raw_ok(cfg, rn, cn, vi);
    let t = if truthy(sa.get("type")) { jstr(sa.get("type")) } else { "normal".into() };
    let raw = raw?;
    if t == "normal" {
        return Some(raw);
    }
    if matches!(raw, Value::Err(_)) {
        return Some(raw);
    }
    match t.as_str() {
        "pctGrand" => return Some(div(raw, agg.raw_ok(cfg, 0, 0, vi))),
        "pctCol" => return Some(div(raw, agg.raw_ok(cfg, 0, cn, vi))),
        "pctRow" => return Some(div(raw, agg.raw_ok(cfg, rn, 0, vi))),
        _ => {}
    }
    let running = t == "running";
    let sf = sa.get("field").and_then(J::as_str);
    let on_rows = ax.row.iter().any(|l| Some(l.field.as_str()) == sf);
    let (levels, items, tree) = if on_rows { (&ax.row, &ax.row_items, &agg.row) } else { (&ax.col, &ax.col_items, &agg.col) };
    let Some(depth) = levels.iter().position(|l| Some(l.field.as_str()) == sf) else {
        return Some(if running { raw } else { Value::Err(ErrCode::NA) });
    };
    let node = if on_rows { rn } else { cn };
    if tree.get(node).depth as usize <= depth {
        return None;
    }
    let mut target = node;
    while tree.get(target).depth as usize > depth + 1 {
        target = tree.get(target).parent;
    }
    let parent = tree.get(target).parent;
    let sibs = &tree.get(parent).children;
    let idx = sibs.iter().position(|&x| x == target).unwrap_or(0);
    // the node's path with `target` replaced by `base`
    let below: Vec<u32> = {
        let ch = tree.chain(node);
        ch[depth + 1..].iter().map(|&n| tree.get(n).item).collect()
    };
    let swap = |base: u32| -> Option<Value> {
        let mut n = base;
        for it in &below {
            n = *tree.get(n).map.get(it)?;
        }
        if on_rows {
            agg.raw_ok(cfg, n, cn, vi)
        } else {
            agg.raw_ok(cfg, rn, n, vi)
        }
    };
    if running {
        let mut sum = 0.0;
        for &s in &sibs[..=idx] {
            match swap(s) {
                Some(Value::Err(e)) => return Some(Value::Err(e)),
                Some(Value::Num(x)) => sum += x,
                _ => {}
            }
        }
        return Some(Value::Num(sum));
    }
    let item = sa.get("item").and_then(J::as_str);
    let base = match item {
        Some("(previous)") => idx.checked_sub(1).map(|i| sibs[i]),
        Some("(next)") => sibs.get(idx + 1).copied(),
        Some(k) => items[depth].by_key.get(k).and_then(|it| tree.get(parent).map.get(it).copied()),
        None => None,
    };
    let pct_of = t == "pctOf";
    if (item == Some("(previous)") && idx == 0) || (item == Some("(next)") && idx == sibs.len() - 1) || base == Some(target) {
        return if pct_of { Some(Value::Num(1.0)) } else { None };
    }
    let Some(base) = base else { return Some(Value::Err(ErrCode::NA)) };
    let Some(bv) = swap(base) else { return Some(Value::Err(ErrCode::NA)) };
    let Value::Num(x) = raw else { return Some(raw) };
    Some(match t.as_str() {
        "diff" => match bv {
            Value::Num(y) => Value::Num(x - y),
            other => other,
        },
        "pctOf" => div(raw, Some(bv)),
        "pctDiff" => {
            let y = if let Value::Num(y) = bv { y } else { 0.0 };
            div(Value::Num(x - y), Some(bv))
        }
        _ => raw,
    })
}

// ---------- drill-down, field items, recommendations ----------

/// The rows (indexes into the source's rows) behind the value cell `(r, c)` of a computed PivotTable, or
/// `None` when it is not a value cell (v0 `drillRows`).
pub fn drill_rows(src: &Source, res: &Computed, r: usize, c: usize) -> Option<Vec<usize>> {
    let ri = res.row_refs.get(r).copied().flatten()?;
    let (ci, _) = res.col_refs.get(c).copied().flatten()?;
    if ri.ty == RowType::Head {
        return None;
    }
    let rchain: Vec<u32> = res.row_tree.chain(ri.node).iter().map(|&n| res.row_tree.get(n).item).collect();
    let cchain: Vec<u32> = res.col_tree.chain(res.col_items[ci].node).iter().map(|&n| res.col_tree.get(n).item).collect();
    let rows = (0..src.rows.len())
        .filter(|&i| {
            res.include[i]
                && rchain.iter().enumerate().all(|(d, &it)| res.row_items[d].of_row[i] == it)
                && cchain.iter().enumerate().all(|(d, &it)| res.col_items_lv[d].of_row[i] == it)
        })
        .collect();
    Some(rows)
}

/// The distinct items of a field, sorted as the PivotTable sorts them: `[{key, label, text}]` (v0
/// `fieldItems`).
pub fn field_items(src: &Source, config: &J, name: &str) -> J {
    let cfg = Cfg::new(config, None);
    if field_index(src, name).is_none() {
        return json!([]);
    }
    let lvls = levels_for(src, &cfg, &[name.to_string()]);
    let Some(lv) = lvls.last() else { return json!([]) };
    let li = LevelItems::new(lv, src);
    let mut ids: Vec<u32> = (0..li.items.len() as u32).collect();
    js::js_sort(&mut ids, |a, b| {
        let (x, y) = (&li.items[*a as usize], &li.items[*b as usize]);
        if x.blank || y.blank {
            return if x.blank == y.blank {
                0.0
            } else if x.blank {
                1.0
            } else {
                -1.0
            };
        }
        js::ord_num(sort_compare(&x.sort, &y.sort))
    });
    J::Array(
        ids.iter()
            .map(|&i| {
                let it = &li.items[i as usize];
                let text = if it.blank { BLANK_LABEL.to_string() } else { display_text(&it.label, lv.nf.as_deref()) };
                json!({ "key": it.key, "label": js::to_json(&it.label), "text": text })
            })
            .collect(),
    )
}

/// Two to four suggested layouts from the shape of the data: `[{title, config}]` (v0 `suggest`; the
/// configurations are not yet normalized).
pub fn suggest(src: &Source) -> J {
    let n = src.rows.len() as f64;
    let nums: Vec<&Field> = src.fields.iter().filter(|f| f.numeric && !f.date && f.distinct > 1).collect();
    let dates: Vec<&Field> = src.fields.iter().filter(|f| f.date).collect();
    let cats: Vec<&Field> = src
        .fields
        .iter()
        .filter(|f| !f.numeric && !f.date && f.distinct > 1 && (f.distinct as f64) <= 12f64.max(n * 0.6))
        .collect();
    let mut out: Vec<J> = Vec::new();
    let mut add = |title: String, cfg: J| {
        if out.len() < 4 {
            out.push(json!({ "title": title, "config": cfg }));
        }
    };
    let sum = |f: &Field| json!([{ "field": f.name, "agg": "sum" }]);
    let (v0, v1) = (nums.first(), nums.get(1));
    if let (Some(c), Some(v)) = (cats.first(), v0) {
        add(format!("Sum of {} by {}", v.name, c.name), json!({ "rows": [c.name], "values": sum(v) }));
    }
    if let (Some(d), Some(v)) = (dates.first(), v0) {
        let mut fields = Map::new();
        fields.insert(d.name.clone(), json!({ "group": { "type": "date", "by": ["years", "months"] } }));
        add(format!("Sum of {} by {}", v.name, d.name), json!({ "rows": [d.name], "values": sum(v), "fields": fields }));
    }
    if let (Some(c0), Some(c1), Some(v)) = (cats.first(), cats.get(1), v0) {
        if c1.distinct <= 10 {
            add(
                format!("Sum of {} by {} and {}", v.name, c0.name, c1.name),
                json!({ "rows": [c0.name], "cols": [c1.name], "values": sum(v) }),
            );
        }
    }
    if let (Some(c), Some(v)) = (cats.first(), v1) {
        add(format!("Sum of {} by {}", v.name, c.name), json!({ "rows": [c.name], "values": sum(v) }));
    }
    if let (Some(c), Some(v)) = (cats.get(1), v0) {
        add(format!("Sum of {} by {}", v.name, c.name), json!({ "rows": [c.name], "values": sum(v) }));
    }
    if let Some(c) = cats.first() {
        add(format!("Count of {}", c.name), json!({ "rows": [c.name], "values": [{ "field": c.name, "agg": "count" }] }));
    }
    if out.is_empty() {
        if let Some(v) = v0 {
            out.push(json!({ "title": format!("Sum of {}", v.name), "config": { "values": sum(v) } }));
        }
    }
    J::Array(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn src() -> Source {
        let t = |s: &str| Value::text(s);
        let rows = vec![
            vec![t("East"), Value::Num(100.0)],
            vec![t("West"), Value::Num(50.0)],
            vec![t("east"), Value::Num(300.0)],
            vec![Value::Blank, Value::Num(25.0)],
        ];
        read_source(&[(t("Region"), None), (t("Sales"), None)], &[0, 1], rows, &[None, None]).unwrap()
    }

    #[test]
    fn sums_by_region() {
        let res = compute(&src(), &json!({ "rows": ["Region"], "values": [{ "field": "Sales" }] })).unwrap();
        let out = res.to_json();
        let cells = out["cells"].as_array().unwrap();
        let col = |c: usize| cells.iter().map(|r| r[c]["v"].clone()).collect::<Vec<_>>();
        assert_eq!(col(0), vec![json!("Row Labels"), json!("East"), json!("West"), json!("(blank)"), json!("Grand Total")]);
        assert_eq!(col(1), vec![json!("Sum of Sales"), json!(400.0), json!(50.0), json!(25.0), json!(475.0)]);
        assert_eq!(drill_rows(&src(), &res, 1, 1), Some(vec![0, 2]));
    }

    #[test]
    fn missing_value_definition_throws() {
        let cfg = json!({ "rows": ["Region"], "fields": { "Region": { "valueFilter": { "op": "gt", "v": 1 } } } });
        assert!(compute(&src(), &cfg).is_err());
    }

    #[test]
    fn column_names() {
        assert_eq!(col_name(0), "A");
        assert_eq!(col_name(25), "Z");
        assert_eq!(col_name(26), "AA");
        assert_eq!(col_name(16383), "XFD");
    }
}
