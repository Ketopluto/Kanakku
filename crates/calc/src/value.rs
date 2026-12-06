// SPDX-License-Identifier: MIT OR Apache-2.0
//! Formula values and Excel's coercion and comparison rules (v0 `util.js`: `toNumber`, `toText`, `toBool`,
//! `compare`).

// Port of v0 util.js: exact float tests mirror the JavaScript.
#![allow(clippy::float_cmp)]

use std::cmp::Ordering;
use std::fmt;
use std::sync::Arc;

/// An error value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ErrCode {
    /// `#NULL!`
    Null,
    /// `#DIV/0!`
    Div0,
    /// `#VALUE!`
    Value,
    /// `#REF!`
    Ref,
    /// `#NAME?`
    Name,
    /// `#NUM!`
    Num,
    /// `#N/A`
    NA,
    /// `#SPILL!`
    Spill,
    /// `#CALC!`
    Calc,
    /// `#GETTING_DATA`
    GettingData,
}

impl ErrCode {
    /// All error values, in the order the data-table store numbers them.
    pub const ALL: [ErrCode; 10] = [
        Self::Null,
        Self::Div0,
        Self::Value,
        Self::Ref,
        Self::Name,
        Self::Num,
        Self::NA,
        Self::Spill,
        Self::Calc,
        Self::GettingData,
    ];

    /// The error as written.
    pub const fn text(self) -> &'static str {
        match self {
            Self::Null => "#NULL!",
            Self::Div0 => "#DIV/0!",
            Self::Value => "#VALUE!",
            Self::Ref => "#REF!",
            Self::Name => "#NAME?",
            Self::Num => "#NUM!",
            Self::NA => "#N/A",
            Self::Spill => "#SPILL!",
            Self::Calc => "#CALC!",
            Self::GettingData => "#GETTING_DATA",
        }
    }

    /// The error from its text (exact, upper case).
    pub fn from_text(s: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|e| e.text() == s)
    }

    /// `ERROR.TYPE` number.
    pub const fn type_num(self) -> Option<u8> {
        Some(match self {
            Self::Null => 1,
            Self::Div0 => 2,
            Self::Value => 3,
            Self::Ref => 4,
            Self::Name => 5,
            Self::Num => 6,
            Self::NA => 7,
            Self::GettingData => 8,
            Self::Spill => 9,
            Self::Calc => 14,
        })
    }
}

impl fmt::Display for ErrCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.text())
    }
}

/// Result of a calculation step: a value, or an error being propagated.
pub type R<T = Value> = Result<T, ErrCode>;

/// A rectangle of cells on one sheet.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RefV {
    /// Sheet index.
    pub sheet: usize,
    /// Top row.
    pub r1: u32,
    /// Left column.
    pub c1: u32,
    /// Bottom row.
    pub r2: u32,
    /// Right column.
    pub c2: u32,
}

impl RefV {
    /// Rows spanned.
    pub const fn rows(&self) -> u32 {
        self.r2 - self.r1 + 1
    }
    /// Columns spanned.
    pub const fn cols(&self) -> u32 {
        self.c2 - self.c1 + 1
    }
    /// One cell.
    pub const fn is_cell(&self) -> bool {
        self.r1 == self.r2 && self.c1 == self.c2
    }
}

/// A 2-D array value (row-major, never empty once built by the evaluator).
#[derive(Debug, Clone, PartialEq)]
pub struct Matrix {
    /// Rows.
    pub rows: usize,
    /// Columns.
    pub cols: usize,
    /// Cells, row by row.
    pub cells: Vec<Value>,
}

impl Matrix {
    /// A matrix from rows (all the same length).
    pub fn from_rows(rows: Vec<Vec<Value>>) -> Self {
        let r = rows.len();
        let c = rows.first().map_or(0, Vec::len);
        Self { rows: r, cols: c, cells: rows.into_iter().flatten().collect() }
    }
    /// Cell (i, j).
    pub fn get(&self, i: usize, j: usize) -> &Value {
        &self.cells[i * self.cols + j]
    }
    /// The rows as slices.
    pub fn row(&self, i: usize) -> &[Value] {
        &self.cells[i * self.cols..(i + 1) * self.cols]
    }
}

/// A `LAMBDA` value.
#[derive(Debug, Clone, PartialEq)]
pub struct Lambda {
    /// Parameter names (upper case).
    pub params: Vec<String>,
    /// Body.
    pub body: Arc<formula::Node>,
    /// The `LET`/`LAMBDA` variables where the lambda was written (its closure).
    pub vars: Option<Arc<crate::eval::Scope>>,
    /// Where it was written: sheet, row, column (relative references in the body resolve from there).
    pub sheet: usize,
    /// Row.
    pub row: u32,
    /// Column.
    pub col: u32,
}

/// A value during calculation.
#[derive(Debug, Clone, PartialEq)]
pub enum Value {
    /// An empty cell.
    Blank,
    /// An omitted argument.
    Missing,
    /// A number.
    Num(f64),
    /// Text.
    Text(Arc<str>),
    /// TRUE / FALSE.
    Bool(bool),
    /// An error.
    Err(ErrCode),
    /// An array.
    Arr(Arc<Matrix>),
    /// A reference (not yet read).
    Ref(RefV),
    /// A `LAMBDA`.
    Lambda(Arc<Lambda>),
}

impl Value {
    /// Text value.
    pub fn text(s: &str) -> Self {
        Self::Text(Arc::from(s))
    }
    /// Array value.
    pub fn arr(m: Matrix) -> Self {
        Self::Arr(Arc::new(m))
    }
    /// v0 `typeRank`: numbers 1, text 2, logicals 3, anything else 0.
    pub const fn type_rank(&self) -> u8 {
        match self {
            Self::Num(_) => 1,
            Self::Text(_) => 2,
            Self::Bool(_) => 3,
            _ => 0,
        }
    }
}

// ------------------------------------------------------------------------------------------------
// Coercion

/// v0 `isNumericString`.
pub fn is_numeric_string(s: &str) -> bool {
    let t = numfmt::input::js_trim(s);
    let b = t.as_bytes();
    let mut i = usize::from(matches!(b.first(), Some(b'+' | b'-')));
    let i0 = i;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    let int_d = i - i0;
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
        return false;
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
            return false;
        }
    }
    i == b.len()
}

/// `parseFloat` of a string that [`is_numeric_string`] accepted.
fn parse_float(s: &str) -> f64 {
    numfmt::input::js_trim(s).parse().unwrap_or(f64::NAN)
}

/// v0 `parseNumberLike`: text Excel coerces to a number ("12", "1,234.5", "50%", "$10", "1/2/2020", "10:30").
pub fn parse_number_like(s: &str, year: i32) -> Option<f64> {
    let t = numfmt::input::js_trim(s);
    if t.is_empty() {
        return None;
    }
    // text too large for a number (1e400, a thousand digits) is not a number (Excel: #VALUE!)
    if is_numeric_string(t) {
        return Some(parse_float(t)).filter(|v| v.is_finite());
    }
    match numfmt::parse_input(t, year) {
        numfmt::Input::Number(v, _) if v.is_finite() => Some(v),
        _ => None,
    }
}

/// v0 `toNumber`.
///
/// # Errors
/// `#VALUE!` for text that isn't a number (or empty text); the error itself for an error value.
pub fn to_number(v: &Value, year: i32) -> R<f64> {
    match v {
        Value::Num(x) => Ok(*x),
        Value::Blank | Value::Missing => Ok(0.0),
        Value::Text(s) if s.is_empty() => Err(ErrCode::Value),
        Value::Bool(b) => Ok(if *b { 1.0 } else { 0.0 }),
        Value::Err(e) => Err(*e),
        Value::Text(s) => parse_number_like(s, year).ok_or(ErrCode::Value),
        _ => Err(ErrCode::Value),
    }
}

/// v0 `toText`.
///
/// # Errors
/// The error itself for an error value.
pub fn to_text(v: &Value) -> R<String> {
    text_of(v).map(std::borrow::Cow::into_owned)
}

/// [`to_text`] without copying text values.
///
/// # Errors
/// The error itself for an error value.
pub fn text_of(v: &Value) -> R<std::borrow::Cow<'_, str>> {
    use std::borrow::Cow;
    match v {
        Value::Blank | Value::Missing => Ok(Cow::Borrowed("")),
        Value::Text(s) => Ok(Cow::Borrowed(s)),
        Value::Num(x) => Ok(Cow::Owned(formula::parse::num_to_string(*x))),
        Value::Bool(b) => Ok(Cow::Borrowed(if *b { "TRUE" } else { "FALSE" })),
        Value::Err(e) => Err(*e),
        Value::Arr(_) | Value::Ref(_) | Value::Lambda(_) => Err(ErrCode::Value),
    }
}

/// v0 `toBool`.
///
/// # Errors
/// `#VALUE!` for text other than TRUE/FALSE; the error itself for an error value.
pub fn to_bool(v: &Value) -> R<bool> {
    match v {
        Value::Bool(b) => Ok(*b),
        Value::Num(x) => Ok(*x != 0.0),
        Value::Blank | Value::Missing => Ok(false),
        Value::Err(e) => Err(*e),
        Value::Text(s) => match numfmt::input::js_trim(s).to_uppercase().as_str() {
            "TRUE" => Ok(true),
            "FALSE" => Ok(false),
            _ => Err(ErrCode::Value),
        },
        _ => Err(ErrCode::Value),
    }
}

/// JavaScript string order (UTF-16 code units).
pub fn js_str_cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// JavaScript `toLowerCase`.
pub fn js_lower(s: &str) -> String {
    s.to_lowercase()
}

/// v0 `compare`: Excel's ordering of two scalars (blanks act as 0, "" or FALSE depending on the other side;
/// numbers < text < logicals; text case-insensitive; numbers equal at 15 digits).
pub fn compare(a: &Value, b: &Value) -> Ordering {
    let blank = |x: &Value| matches!(x, Value::Blank | Value::Missing);
    let fill = |other: &Value| match other {
        Value::Text(_) => Value::text(""),
        Value::Bool(_) => Value::Bool(false),
        _ => Value::Num(0.0),
    };
    let a2;
    let b2;
    let (a, b) = match (blank(a), blank(b)) {
        (true, true) => (&Value::Num(0.0), &Value::Num(0.0)),
        (true, false) => {
            a2 = fill(b);
            (&a2, b)
        }
        (false, true) => {
            b2 = fill(a);
            (a, &b2)
        }
        _ => (a, b),
    };
    let (ta, tb) = (a.type_rank(), b.type_rank());
    if ta != tb {
        return ta.cmp(&tb);
    }
    match (a, b) {
        (Value::Num(x), Value::Num(y)) => {
            if numfmt::jsnum::num_eq(*x, *y) {
                Ordering::Equal
            } else if x < y {
                Ordering::Less
            } else {
                Ordering::Greater
            }
        }
        (Value::Text(x), Value::Text(y)) => js_str_cmp(&js_lower(x), &js_lower(y)),
        (Value::Bool(x), Value::Bool(y)) => x.cmp(y),
        _ => Ordering::Equal,
    }
}

/// Unicode collation of two texts ignoring case and accents (JavaScript `a.localeCompare(b, undefined,
/// { sensitivity: "base" })`, ICU root collation at primary strength).
pub fn collate(a: &str, b: &str) -> Ordering {
    use icu_collator::options::{CollatorOptions, Strength};
    use icu_collator::{Collator, CollatorBorrowed, CollatorPreferences};
    static C: std::sync::OnceLock<Option<CollatorBorrowed<'static>>> = std::sync::OnceLock::new();
    let c = C.get_or_init(|| {
        let mut o = CollatorOptions::default();
        o.strength = Some(Strength::Primary);
        Collator::try_new(CollatorPreferences::default(), o).ok()
    });
    match c {
        Some(c) => c.compare(a, b),
        None => js_str_cmp(&js_lower(a), &js_lower(b)),
    }
}

/// v0 `sortCompare`, the order SORT, SORTBY and the sort commands use: numbers < text < logicals < errors <
/// blanks (blanks and "" always last); text by Unicode collation, ignoring case and accents.
pub fn sort_compare(a: &Value, b: &Value) -> Ordering {
    let blank = |x: &Value| matches!(x, Value::Blank | Value::Missing) || matches!(x, Value::Text(t) if t.is_empty());
    let (ba, bb) = (blank(a), blank(b));
    if ba || bb {
        return ba.cmp(&bb);
    }
    let (ea, eb) = (matches!(a, Value::Err(_)), matches!(b, Value::Err(_)));
    if ea || eb {
        return ea.cmp(&eb);
    }
    let (ta, tb) = (a.type_rank(), b.type_rank());
    if ta != tb {
        return ta.cmp(&tb);
    }
    if let (Value::Text(x), Value::Text(y)) = (a, b) {
        return collate(x, y);
    }
    compare(a, b)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coercions() {
        assert_eq!(to_number(&Value::text(" 1,234.5 "), 2026), Ok(1234.5));
        assert_eq!(to_number(&Value::text("50%"), 2026), Ok(0.5));
        assert_eq!(to_number(&Value::text(""), 2026), Err(ErrCode::Value));
        assert_eq!(to_number(&Value::text("abc"), 2026), Err(ErrCode::Value));
        assert_eq!(to_number(&Value::Bool(true), 2026), Ok(1.0));
        assert_eq!(to_text(&Value::Num(0.1 + 0.2)), Ok("0.3".into()));
        assert_eq!(to_bool(&Value::text(" true ")), Ok(true));
        assert_eq!(to_bool(&Value::text("yes")), Err(ErrCode::Value));
    }

    #[test]
    fn comparisons() {
        assert_eq!(compare(&Value::Num(1.0), &Value::text("a")), Ordering::Less);
        assert_eq!(compare(&Value::text("Z"), &Value::Bool(false)), Ordering::Less);
        assert_eq!(compare(&Value::text("abc"), &Value::text("ABC")), Ordering::Equal);
        assert_eq!(compare(&Value::Blank, &Value::text("")), Ordering::Equal);
        assert_eq!(compare(&Value::Blank, &Value::Num(0.0)), Ordering::Equal);
        assert_eq!(compare(&Value::Num(0.1 + 0.2), &Value::Num(0.3)), Ordering::Equal);
    }
}
