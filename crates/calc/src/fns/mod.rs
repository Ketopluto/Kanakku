// SPDX-License-Identifier: MIT OR Apache-2.0
//! The function library: registry and shared argument helpers (v0 `functions/base.js` `FH`).
//!
//! Conventions (as v0): a plain function receives evaluated arguments raw — references stay references, so
//! `SUM(A:A)` can read sparsely; a scalar function receives dereferenced scalars and is lifted over array
//! arguments automatically (except the argument positions it lists); a lazy function receives the
//! unevaluated nodes (`IF`, `LET`, ...).

// Port of v0 helpers: short names and exact float tests mirror the JavaScript.
#![allow(clippy::many_single_char_names, clippy::float_cmp)]

use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

use formula::Node;
use regex::Regex;

use crate::eval::Ctx;
use crate::value::{compare, js_lower, js_str_cmp, parse_number_like, to_bool, to_text, ErrCode, Matrix, Value, R};

mod base;
mod database;
mod date;
mod dynamic;
mod engineering;
mod financial;
mod lookup;
pub use lookup::cell_format_code;
mod math;
mod stats;
mod text;

/// A function taking evaluated arguments.
pub type PlainFn = fn(&[Value], &Ctx) -> R;
/// A function taking unevaluated arguments.
pub type LazyFn = fn(&[Node], &Ctx) -> R;

/// How a function receives its arguments.
#[derive(Clone, Copy)]
pub enum FnKind {
    /// Evaluated, references kept.
    Plain(PlainFn),
    /// Dereferenced scalars, lifted over arrays except at the listed argument positions.
    Scalar(PlainFn, &'static [usize]),
    /// Unevaluated nodes.
    Lazy(LazyFn),
}

/// A registered function.
#[derive(Clone, Copy)]
pub struct FnDef {
    /// Fewest arguments.
    pub min: usize,
    /// Most arguments (`None`: any number).
    pub max: Option<usize>,
    /// The implementation.
    pub kind: FnKind,
}

/// Functions whose result can change without any input changing (v0 `volatile: true`): a formula using one
/// is recalculated on every recalculation.
pub const VOLATILE: [&str; 8] = ["CELL", "INDIRECT", "NOW", "OFFSET", "RAND", "RANDARRAY", "RANDBETWEEN", "TODAY"];

/// Whether `name` (upper case) is a volatile function.
pub fn is_volatile(name: &str) -> bool {
    VOLATILE.contains(&name)
}

/// The function table, by upper-case name (looked up on every call: a fast hash).
pub type Registry = HashMap<&'static str, FnDef, rustc_hash::FxBuildHasher>;

/// The function table.
pub fn registry() -> &'static Registry {
    static REG: OnceLock<Registry> = OnceLock::new();
    REG.get_or_init(|| {
        let mut m = Registry::default();
        base::register(&mut m);
        database::register(&mut m);
        date::register(&mut m);
        dynamic::register(&mut m);
        engineering::register(&mut m);
        financial::register(&mut m);
        lookup::register(&mut m);
        math::register(&mut m);
        stats::register(&mut m);
        text::register(&mut m);
        m
    })
}

pub(crate) fn def(m: &mut Registry, name: &'static str, min: usize, max: Option<usize>, kind: FnKind) {
    m.insert(name, FnDef { min, max, kind });
}

// ------------------------------------------------------------------------------------------------
// Argument helpers (v0 FH)

/// A scalar from a value: a one-cell reference is read, a range is `#VALUE!`, an array gives its first cell,
/// an error is returned as an error, an omitted argument is blank (v0 `FH.scalar`).
pub(crate) fn scalar(ctx: &Ctx, v: &Value) -> R {
    let v = match v {
        Value::Ref(r) => {
            if !r.is_cell() {
                return Err(ErrCode::Value);
            }
            ctx.host.cell_value(r.sheet, r.r1, r.c1)
        }
        Value::Arr(m) => m.cells.first().cloned().unwrap_or(Value::Blank),
        other => other.clone(),
    };
    match v {
        Value::Err(e) => Err(e),
        Value::Missing => Ok(Value::Blank),
        other => Ok(other),
    }
}

pub(crate) fn is_missing(v: Option<&Value>) -> bool {
    matches!(v, None | Some(Value::Missing))
}

/// JavaScript truthiness of a value (v0 sometimes tests `x || ...`, so 0, "", FALSE and blank count as absent).
pub(crate) fn js_truthy(v: &Value) -> bool {
    !matches!(v, Value::Num(x) if *x == 0.0 || x.is_nan())
        && !matches!(v, Value::Text(t) if t.is_empty())
        && !matches!(v, Value::Bool(false) | Value::Blank)
}

/// v0 `FH.num`.
pub(crate) fn num(ctx: &Ctx, v: Option<&Value>, dflt: Option<f64>) -> R<f64> {
    match v {
        None | Some(Value::Missing) => Ok(dflt.unwrap_or(0.0)),
        Some(v) => ctx.num(&scalar(ctx, v)?),
    }
}

/// v0 `FH.int` (truncated).
pub(crate) fn int(ctx: &Ctx, v: Option<&Value>, dflt: Option<f64>) -> R<f64> {
    Ok(num(ctx, v, dflt)?.trunc())
}

/// v0 `FH.str`.
pub(crate) fn text(ctx: &Ctx, v: Option<&Value>, dflt: Option<&str>) -> R<String> {
    match v {
        None | Some(Value::Missing) => Ok(dflt.unwrap_or("").to_string()),
        Some(v) => to_text(&scalar(ctx, v)?),
    }
}

/// v0 `FH.bool`.
pub(crate) fn boolean(ctx: &Ctx, v: Option<&Value>, dflt: Option<bool>) -> R<bool> {
    match v {
        None | Some(Value::Missing) => Ok(dflt.unwrap_or(false)),
        Some(v) => {
            let s = scalar(ctx, v)?;
            if matches!(s, Value::Blank) {
                return Ok(false);
            }
            to_bool(&s)
        }
    }
}

/// Any value as a matrix (references read; errors stay values) (v0 `FH.matrix`).
pub(crate) fn matrix(ctx: &Ctx, v: &Value) -> Arc<Matrix> {
    match v {
        Value::Ref(r) => Arc::new(ctx.matrix(r)),
        Value::Arr(m) => Arc::clone(m),
        Value::Missing => Arc::new(Matrix { rows: 1, cols: 1, cells: vec![Value::Blank] }),
        other => Arc::new(Matrix { rows: 1, cols: 1, cells: vec![other.clone()] }),
    }
}

/// (rows, cols) of a value (a reference's full size, untrimmed) (v0 `FH.dims`).
pub(crate) fn dims(v: &Value) -> (usize, usize) {
    match v {
        Value::Ref(r) => (r.rows() as usize, r.cols() as usize),
        Value::Arr(m) => (m.rows, m.cols),
        _ => (1, 1),
    }
}

/// All cells of a value, row by row (v0 `FH.flatten`).
pub(crate) fn flatten(ctx: &Ctx, v: &Value) -> Vec<Value> {
    matrix(ctx, v).cells.clone()
}

/// Calls `f(value, direct)` for the values of the arguments the way SUM reads them: references and arrays
/// give their non-blank values (all values with `include_blanks`), other arguments are direct (v0
/// `FH.eachValue`).
pub(crate) fn each_value(
    ctx: &Ctx,
    args: &[Value],
    include_blanks: bool,
    f: &mut dyn FnMut(&Value, bool) -> R<()>,
) -> R<()> {
    each_value_at(ctx, args, include_blanks, &mut |v, direct, _| f(v, direct))
}

/// Where a value came from: its cell (sheet, row, column) when it was read through a reference.
pub(crate) type CellAt = Option<(usize, u32, u32)>;

/// [`each_value`] that also gives each referenced value's cell.
pub(crate) fn each_value_at(
    ctx: &Ctx,
    args: &[Value],
    include_blanks: bool,
    f: &mut dyn FnMut(&Value, bool, CellAt) -> R<()>,
) -> R<()> {
    for a in args {
        match a {
            Value::Missing => f(&Value::Blank, true, None)?,
            Value::Ref(r) => {
                let m = ctx.matrix(r);
                for (k, v) in m.cells.iter().enumerate() {
                    if include_blanks || !matches!(v, Value::Blank) {
                        let (i, j) = (k / m.cols, k % m.cols);
                        #[allow(clippy::cast_possible_truncation)]
                        f(v, false, Some((r.sheet, r.r1 + i as u32, r.c1 + j as u32)))?;
                    }
                }
            }
            Value::Arr(m) => {
                for v in &m.cells {
                    if include_blanks || !matches!(v, Value::Blank) {
                        f(v, false, None)?;
                    }
                }
            }
            other => f(other, true, None)?,
        }
    }
    Ok(())
}

/// Options of [`numbers`].
#[derive(Default, Clone, Copy)]
pub(crate) struct NumOpts {
    /// Text and logicals in ranges count as 0 / 0-1 (the `A` functions).
    pub text_as_zero: bool,
    /// A directly typed blank argument is skipped instead of counting as 0.
    pub direct_blank_skipped: bool,
}

/// Numbers SUM-style: ranges and arrays give their numbers, direct arguments are coerced, errors are returned
/// (v0 `FH.numbers`).
pub(crate) fn numbers(ctx: &Ctx, args: &[Value], o: NumOpts) -> R<Vec<f64>> {
    let mut out = Vec::new();
    each_value(ctx, args, false, &mut |v, direct| {
        if let Value::Err(e) = v {
            return Err(*e);
        }
        if let Value::Num(x) = v {
            out.push(*x);
            return Ok(());
        }
        if direct {
            if matches!(v, Value::Blank) {
                if !o.direct_blank_skipped {
                    out.push(0.0);
                }
                return Ok(());
            }
            out.push(ctx.num(v)?);
            return Ok(());
        }
        if o.text_as_zero {
            match v {
                Value::Text(_) => out.push(0.0),
                Value::Bool(b) => out.push(if *b { 1.0 } else { 0.0 }),
                _ => {}
            }
        }
        Ok(())
    })?;
    Ok(out)
}

/// The first cell of a value, for criteria and lookups (v0 `FH.scalarOrValue`).
pub(crate) fn scalar_or_value(ctx: &Ctx, v: &Value) -> Value {
    match v {
        Value::Ref(r) => ctx.host.cell_value(r.sheet, r.r1, r.c1),
        Value::Arr(m) => m.cells.first().cloned().unwrap_or(Value::Blank),
        Value::Missing => Value::Blank,
        other => other.clone(),
    }
}

// ------------------------------------------------------------------------------------------------
// Criteria (COUNTIF, SUMIF, ...)

/// v0 `FH.hasWildcard`.
pub(crate) fn has_wildcard(s: &str) -> bool {
    let cs: Vec<char> = s.chars().collect();
    cs.iter().enumerate().any(|(i, &c)| (c == '*' || c == '?') && (i == 0 || cs[i - 1] != '~'))
}

/// v0 `FH.wildcardToRegex` (whole text, case-insensitive).
pub(crate) fn wildcard_regex(pat: &str) -> Regex {
    let cs: Vec<char> = pat.chars().collect();
    let mut re = String::from("(?is)^");
    let mut i = 0;
    while i < cs.len() {
        let ch = cs[i];
        if ch == '~' && i + 1 < cs.len() && matches!(cs[i + 1], '*' | '?' | '~') {
            re.push_str(&regex::escape(&cs[i + 1].to_string()));
            i += 2;
            continue;
        }
        match ch {
            '*' => re.push_str(".*"),
            '?' => re.push('.'),
            _ => re.push_str(&regex::escape(&ch.to_string())),
        }
        i += 1;
    }
    re.push('$');
    Regex::new(&re).unwrap_or_else(|_| Regex::new("$^").expect("valid"))
}

fn cmp_op(op: &str, c: std::cmp::Ordering) -> bool {
    match op {
        "=" => c.is_eq(),
        "<>" => c.is_ne(),
        "<" => c.is_lt(),
        ">" => c.is_gt(),
        "<=" => c.is_le(),
        ">=" => c.is_ge(),
        _ => false,
    }
}

/// A predicate for an Excel criteria value (v0 `FH.criteria`).
/// A test of one value against criteria.
pub type Pred = Box<dyn Fn(&Value) -> bool + Send + Sync>;

/// The predicate of an Excel criteria value (`">5"`, `"a*"`, `3`...), as COUNTIF applies it (v0 `FH.criteria`).
pub fn criteria(ctx: &Ctx, crit: &Value) -> Pred {
    let year = ctx.year();
    let crit = scalar_or_value(ctx, crit);
    match crit {
        Value::Num(c) => Box::new(move |v| match v {
            Value::Num(x) => numfmt::jsnum::num_eq(*x, c),
            Value::Text(s) => parse_number_like(s, year).is_some_and(|n| numfmt::jsnum::num_eq(n, c)),
            _ => false,
        }),
        Value::Bool(b) => Box::new(move |v| *v == Value::Bool(b)),
        Value::Err(e) => Box::new(move |v| *v == Value::Err(e)),
        Value::Blank => Box::new(|v| matches!(v, Value::Blank) || matches!(v, Value::Text(s) if s.is_empty())),
        Value::Text(s) => text_criteria(&s, year),
        _ => Box::new(|_| false),
    }
}

fn text_criteria(s: &str, year: i32) -> Pred {
    let (op, rest, has_op) = ["<=", ">=", "<>", "<", ">", "="]
        .iter()
        .find(|o| s.starts_with(**o))
        .map_or(("=", s.to_string(), false), |o| (*o, s[o.len()..].to_string(), true));
    let rest_u = rest.to_uppercase();
    let num_v = if numfmt::input::js_trim(&rest).is_empty() { None } else { parse_number_like(&rest, year) };
    let is_empty_text = |v: &Value| matches!(v, Value::Text(t) if t.is_empty());
    if rest.is_empty() {
        return match op {
            "=" if has_op => Box::new(|v| matches!(v, Value::Blank)),
            "=" => Box::new(move |v| matches!(v, Value::Blank) || is_empty_text(v)),
            "<>" => Box::new(move |v| !matches!(v, Value::Blank) && !is_empty_text(v)),
            _ => Box::new(|_| false),
        };
    }
    if let Some(nv) = num_v {
        return Box::new(move |v| {
            let mut x = v.clone();
            if let Value::Text(t) = v {
                if op == "=" || op == "<>" {
                    if let Some(n) = parse_number_like(t, year) {
                        x = Value::Num(n);
                    }
                }
            }
            if !matches!(x, Value::Num(_)) {
                return op == "<>";
            }
            cmp_op(op, compare(&x, &Value::Num(nv)))
        });
    }
    if rest_u == "TRUE" || rest_u == "FALSE" {
        let b = rest_u == "TRUE";
        return Box::new(move |v| {
            if !matches!(v, Value::Bool(_)) {
                return op == "<>";
            }
            cmp_op(op, compare(v, &Value::Bool(b)))
        });
    }
    if let Some(e) = ErrCode::from_text(&rest_u) {
        return Box::new(move |v| {
            let eq = *v == Value::Err(e);
            match op {
                "<>" => !eq,
                "=" => eq,
                _ => false,
            }
        });
    }
    if (op == "=" || op == "<>") && has_wildcard(&rest) {
        let re = wildcard_regex(&rest);
        return Box::new(move |v| {
            let t = matches!(v, Value::Text(s) if re.is_match(s));
            if op == "=" {
                t
            } else {
                !t
            }
        });
    }
    // ~* ~? ~~ unescape, then a case-insensitive literal
    let mut lit = String::new();
    let cs: Vec<char> = rest.chars().collect();
    let mut i = 0;
    while i < cs.len() {
        if cs[i] == '~' && i + 1 < cs.len() && matches!(cs[i + 1], '*' | '?' | '~') {
            lit.push(cs[i + 1]);
            i += 2;
        } else {
            lit.push(cs[i]);
            i += 1;
        }
    }
    let lit = js_lower(&lit);
    Box::new(move |v| {
        if op == "=" || op == "<>" {
            let eq = matches!(v, Value::Text(s) if js_lower(s) == lit);
            return if op == "=" { eq } else { !eq };
        }
        let Value::Text(s) = v else { return false };
        cmp_op(op, js_str_cmp(&js_lower(s), &lit))
    })
}

/// The value at offset (i, j) of a reference or array, for SUMIF's sum range (v0 `FH.valueAt`).
pub(crate) fn value_at(ctx: &Ctx, v: &Value, i: usize, j: usize) -> Value {
    match v {
        Value::Ref(r) => {
            let (row, col) = (u64::from(r.r1) + i as u64, u64::from(r.c1) + j as u64);
            if row >= u64::from(formula::refs::MAX_ROWS) || col >= u64::from(formula::refs::MAX_COLS) {
                return Value::Blank;
            }
            ctx.host.cell_value(r.sheet, u32::try_from(row).unwrap_or(0), u32::try_from(col).unwrap_or(0))
        }
        Value::Arr(m) => {
            if i < m.rows && j < m.cols {
                m.get(i, j).clone()
            } else {
                Value::Blank
            }
        }
        _ => Value::Blank,
    }
}
