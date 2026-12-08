// SPDX-License-Identifier: MIT OR Apache-2.0
//! The evaluator (v0 `engine.js`: `eval`, `invoke`, `deref`, `matrix`, operators, `finalizeValue`).
//!
//! Cell values come from a [`Host`], so the same evaluator serves workbooks, data-table calculated
//! columns (where `C2` means "this row's C") and tests.

// Port of v0 engine.js: short names and exact float tests mirror the JavaScript.
#![allow(clippy::many_single_char_names, clippy::float_cmp)]

use std::collections::HashMap;
use std::sync::Arc;

use formula::{Node, RefKind, StructRef};

use crate::fns::{registry, FnKind};
use crate::value::{compare, text_of, to_bool, to_number, ErrCode, Lambda, Matrix, RefV, Value, R};

/// Deepest nesting of `LAMBDA` calls (v0: 1,000). Evaluation threads get a stack large enough for it.
pub const MAX_LAMBDA_DEPTH: u32 = 1000;

/// Largest array an operator or a lifted function builds by broadcasting (as SEQUENCE's limit); past it the
/// result is `#NUM!` instead of exhausting memory (`=1:1*A:A` would be 17 billion cells).
pub const MAX_ARRAY_CELLS: usize = 5_000_000;

/// Where values come from.
pub trait Host {
    /// The (calculated) value of a cell; [`Value::Blank`] when empty.
    fn cell_value(&self, sheet: usize, r: u32, c: u32) -> Value;
    /// A sheet by name (case-insensitive).
    fn sheet_index(&self, name: &str) -> Option<usize>;
    /// The last used row and column of a sheet (whole-column ranges are trimmed to it).
    fn used_extent(&self, sheet: usize) -> (u32, u32);
    /// A defined name: its formula and the sheet it is evaluated on.
    fn lookup_name(&self, _name: &str, _sheet: usize) -> Option<(Arc<Node>, usize)> {
        None
    }
    /// The local year (dates typed without a year).
    fn current_year(&self) -> i32 {
        2026
    }
    /// The current local date and time as a serial number (NOW; TODAY is its whole part). The default is UTC;
    /// the app supplies local time.
    fn now_serial(&self) -> f64 {
        let ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0.0, |d| d.as_secs_f64() * 1000.0);
        // 1970-01-01 is serial 25569
        25569.0 + ms / 86_400_000.0
    }
    /// The parsed formula of a cell, if it holds one (computed database criteria, FORMULATEXT, ISFORMULA).
    fn cell_formula(&self, _sheet: usize, _r: u32, _c: u32) -> Option<Arc<Node>> {
        None
    }
    /// The name of a sheet (CELL("address") on another sheet).
    fn sheet_name(&self, sheet: usize) -> String {
        format!("Sheet{}", sheet + 1)
    }
    /// How many sheets the workbook has (SHEETS, INFO("numfile")).
    fn sheet_count(&self) -> usize {
        1
    }
    /// Whether the workbook calculates manually (INFO("recalc")).
    fn manual_calc(&self) -> bool {
        false
    }
    /// The style facts CELL reads: the cell's style, else its row's, else its column's.
    fn cell_style(&self, _sheet: usize, _r: u32, _c: u32) -> CellStyle {
        CellStyle::default()
    }
    /// A column's width in pixels when set (CELL("width")).
    fn col_width(&self, _sheet: usize, _c: u32) -> Option<f64> {
        None
    }
    /// The size (rows, columns) of the dynamic array anchored at a cell, calculating it first (`A1#`).
    fn spill_extent(&self, _sheet: usize, _r: u32, _c: u32) -> Option<(u32, u32)> {
        None
    }
    /// Whether a cell lies in a pivot table (GETPIVOTDATA).
    fn pivot_at(&self, _sheet: usize, _r: u32, _c: u32) -> bool {
        false
    }
    /// GETPIVOTDATA: the value of `field` in the pivot table at a cell, for the (field, item) pairs.
    ///
    /// # Errors
    /// `#REF!` when the pivot table has no such value.
    fn pivot_data(&self, _sheet: usize, _r: u32, _c: u32, _field: &str, _pairs: &[(String, Value)]) -> R {
        Err(ErrCode::Ref)
    }
    /// Whether a row is hidden, by hand or by a filter (SUBTOTAL 101-111 and AGGREGATE skip these).
    fn row_hidden(&self, _sheet: usize, _r: u32) -> bool {
        false
    }
    /// Whether a row is hidden by a filter (SUBTOTAL always skips these).
    fn row_filtered(&self, _sheet: usize, _r: u32) -> bool {
        false
    }
    /// Whether a cell's formula contains SUBTOTAL or AGGREGATE (they skip such cells, to avoid double counting).
    fn has_subtotal(&self, _sheet: usize, _r: u32, _c: u32) -> bool {
        false
    }
    /// The range a structured reference in a formula at `sheet`!(r, c) covers (`Table1[Price]`, `[@Price]`).
    ///
    /// # Errors
    /// `#REF!` for no such table or column, `#VALUE!` for `@` outside the table's data rows.
    fn struct_ref(&self, _s: &StructRef, _sheet: usize, _r: u32, _c: u32) -> Result<RefV, ErrCode> {
        Err(ErrCode::Ref)
    }
    /// A table name used as a reference (`=SUM(Table1)`): its data body.
    fn table_body(&self, _name: &str) -> Option<RefV> {
        None
    }
}

/// The parts of a cell's style that formulas can read (CELL).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CellStyle {
    /// Number format code.
    pub nf: Option<String>,
    /// Horizontal alignment (`left`, `center`, `right`, `fill`, ...).
    pub align: Option<String>,
    /// Locked for protection (`None`: the default, locked).
    pub locked: Option<bool>,
}

/// Variables bound by `LET` / `LAMBDA`.
#[derive(Debug, Default, PartialEq)]
pub struct Scope {
    /// Name (upper case) -> value.
    pub map: HashMap<String, Value>,
    /// The enclosing scope.
    pub parent: Option<Arc<Scope>>,
}

/// Where a formula is being evaluated.
#[derive(Clone)]
pub struct Ctx<'a> {
    /// The values.
    pub host: &'a dyn Host,
    /// Sheet of the formula.
    pub sheet: usize,
    /// Row of the formula.
    pub row: u32,
    /// Column of the formula.
    pub col: u32,
    /// `LET` / `LAMBDA` variables.
    pub vars: Option<Arc<Scope>>,
    /// Depth of defined-name evaluation (guards against cycles).
    pub name_depth: u32,
    /// Depth of nested `LAMBDA` calls (runaway recursion is `#NUM!`).
    pub lambda_depth: u32,
}

impl<'a> Ctx<'a> {
    /// A context for a formula at (sheet, row, col).
    pub fn new(host: &'a dyn Host, sheet: usize, row: u32, col: u32) -> Self {
        Self { host, sheet, row, col, vars: None, name_depth: 0, lambda_depth: 0 }
    }
    /// The local year.
    pub fn year(&self) -> i32 {
        self.host.current_year()
    }
    /// v0 `toNumber`.
    ///
    /// # Errors
    /// See [`to_number`].
    pub fn num(&self, v: &Value) -> R<f64> {
        to_number(v, self.year())
    }

    /// Reads a reference: one cell's value, or the matrix of a range; other values pass through (v0 `deref`).
    pub fn deref(&self, v: Value) -> Value {
        match v {
            Value::Ref(r) if r.is_cell() => self.host.cell_value(r.sheet, r.r1, r.c1),
            Value::Ref(r) => Value::arr(self.matrix(&r)),
            other => other,
        }
    }

    /// The values of a range; ranges over 100,000 cells are trimmed to the used area (v0 `matrix`).
    pub fn matrix(&self, r: &RefV) -> Matrix {
        let (mut r2, mut c2) = (r.r2, r.c2);
        if u64::from(r.rows()) * u64::from(r.cols()) > 100_000 {
            let (er, ec) = self.host.used_extent(r.sheet);
            r2 = r2.min(er.max(r.r1));
            c2 = c2.min(ec.max(r.c1));
        }
        let rows = (r2 - r.r1 + 1) as usize;
        let cols = (c2 - r.c1 + 1) as usize;
        let mut cells = Vec::with_capacity(rows * cols);
        for i in r.r1..=r2 {
            for j in r.c1..=c2 {
                cells.push(self.host.cell_value(r.sheet, i, j));
            }
        }
        Matrix { rows, cols, cells }
    }

    /// Evaluates a node (v0 `eval`).
    pub fn eval(&self, n: &Node) -> Value {
        match n {
            Node::Num(v) => Value::Num(*v),
            Node::Str(s) => Value::text(s),
            Node::Bool(b) => Value::Bool(*b),
            Node::Err(e) => Value::Err(ErrCode::from_text(e).unwrap_or(ErrCode::Value)),
            Node::Missing => Value::Missing,
            Node::RefErr(_) => Value::Err(ErrCode::Ref),
            Node::SRef(sr) => match self.host.struct_ref(sr, self.sheet, self.row, self.col) {
                Ok(r) => Value::Ref(r),
                Err(e) => Value::Err(e),
            },
            Node::Paren(a) => self.eval(a),
            Node::Ref(r) => {
                let sheet = match &r.sheet {
                    Some(name) => match self.host.sheet_index(name) {
                        Some(s) => s,
                        None => return Value::Err(ErrCode::Ref),
                    },
                    None => self.sheet,
                };
                let to_u = |x: i64| u32::try_from(x).unwrap_or(0);
                let _ = RefKind::Cell;
                Value::Ref(RefV { sheet, r1: to_u(r.r1), c1: to_u(r.c1), r2: to_u(r.r2), c2: to_u(r.c2) })
            }
            Node::Name(name, sheet) => self.eval_name(name, sheet.as_deref()),
            Node::Arr(rows) => {
                Value::arr(Matrix::from_rows(rows.iter().map(|r| r.iter().map(|x| self.eval(x)).collect()).collect()))
            }
            Node::Fn(name, args) => self.call(name, args),
            Node::Un(op, a) => {
                let v = self.deref(self.eval(a));
                if *op == "-" {
                    map_unary(&v, &|x| Ok(Value::Num(-self.num(x)?)))
                } else {
                    // unary plus keeps the value
                    map_unary(&v, &|x| Ok(x.clone()))
                }
            }
            Node::Pct(a) => {
                let v = self.deref(self.eval(a));
                map_unary(&v, &|x| Ok(Value::Num(self.num(x)? / 100.0)))
            }
            Node::Bin(op, a, b) => {
                if *op == ":" {
                    let (x, y) = (self.eval(a), self.eval(b));
                    if let Value::Err(e) = x {
                        return Value::Err(e);
                    }
                    if let Value::Err(e) = y {
                        return Value::Err(e);
                    }
                    return match (x, y) {
                        (Value::Ref(p), Value::Ref(q)) if p.sheet == q.sheet => Value::Ref(RefV {
                            sheet: p.sheet,
                            r1: p.r1.min(q.r1),
                            c1: p.c1.min(q.c1),
                            r2: p.r2.max(q.r2),
                            c2: p.c2.max(q.c2),
                        }),
                        _ => Value::Err(ErrCode::Value),
                    };
                }
                let x = self.deref(self.eval(a));
                let y = self.deref(self.eval(b));
                binary(self, op, &x, &y)
            }
        }
    }

    fn eval_name(&self, name: &str, sheet: Option<&str>) -> Value {
        if sheet.is_none() {
            let up = name.to_uppercase();
            let mut s = self.vars.as_deref();
            while let Some(scope) = s {
                if let Some(v) = scope.map.get(&up) {
                    return v.clone();
                }
                s = scope.parent.as_deref();
            }
        }
        let scope_sheet = match sheet {
            Some(n) => match self.host.sheet_index(n) {
                Some(s) => s,
                None => return Value::Err(ErrCode::Name),
            },
            None => self.sheet,
        };
        let Some((ast, host_sheet)) = self.host.lookup_name(name, scope_sheet) else {
            // a table's name means its data body
            if sheet.is_none() {
                if let Some(r) = self.host.table_body(name) {
                    return Value::Ref(r);
                }
            }
            return Value::Err(ErrCode::Name);
        };
        if self.name_depth >= 50 {
            return Value::Err(ErrCode::Name);
        }
        let mut c = self.clone();
        c.sheet = host_sheet;
        c.name_depth += 1;
        c.eval(&ast)
    }

    fn call(&self, name: &str, args: &[Node]) -> Value {
        let Some(def) = registry().get(name) else {
            // a LET-bound or named LAMBDA called by name
            let mut lam = None;
            let mut s = self.vars.as_deref();
            while let Some(scope) = s {
                if let Some(v) = scope.map.get(name) {
                    lam = Some(v.clone());
                    break;
                }
                s = scope.parent.as_deref();
            }
            if lam.is_none() && self.vars.is_none() {
                if let Some((ast, _)) = self.host.lookup_name(name, self.sheet) {
                    lam = Some(self.eval(&ast));
                }
            }
            if let Some(Value::Lambda(l)) = lam {
                let vals: Vec<Value> = args.iter().map(|a| self.eval(a)).collect();
                return self.call_lambda(&l, &vals);
            }
            return Value::Err(ErrCode::Name);
        };
        if let FnKind::Lazy(f) = def.kind {
            return f(args, self).unwrap_or_else(Value::Err);
        }
        let n = args.len();
        if n < def.min || def.max.is_some_and(|m| n > m) {
            return Value::Err(ErrCode::Value);
        }
        let vals: Vec<Value> = args.iter().map(|a| self.eval(a)).collect();
        self.invoke(def.kind, vals)
    }

    /// Calls a `LAMBDA` with evaluated arguments, in the scope and at the position where it was written
    /// (v0 `callLambda`); omitted trailing arguments are bound to [`Value::Missing`] (ISOMITTED).
    pub fn call_lambda(&self, l: &Lambda, args: &[Value]) -> Value {
        if args.len() > l.params.len() {
            return Value::Err(ErrCode::Value);
        }
        if self.lambda_depth >= MAX_LAMBDA_DEPTH {
            return Value::Err(ErrCode::Num); // runaway recursion
        }
        let mut map = HashMap::new();
        for (k, p) in l.params.iter().enumerate() {
            map.insert(p.clone(), args.get(k).cloned().unwrap_or(Value::Missing));
        }
        let c = Ctx {
            host: self.host,
            sheet: l.sheet,
            row: l.row,
            col: l.col,
            vars: Some(Arc::new(Scope { map, parent: l.vars.clone() })),
            name_depth: self.name_depth,
            lambda_depth: self.lambda_depth + 1,
        };
        c.eval(&l.body)
    }

    /// Calls a function with evaluated arguments, lifting scalar functions over arrays (v0 `invoke`).
    pub fn invoke(&self, kind: FnKind, mut args: Vec<Value>) -> Value {
        match kind {
            FnKind::Plain(f) => f(&args, self).unwrap_or_else(Value::Err),
            FnKind::Scalar(f, array_args) => {
                let (mut lift, mut rows, mut cols) = (false, 1usize, 1usize);
                for (i, a) in args.iter_mut().enumerate() {
                    if array_args.contains(&i) {
                        continue;
                    }
                    if let Value::Ref(r) = a {
                        *a = if r.is_cell() {
                            self.host.cell_value(r.sheet, r.r1, r.c1)
                        } else {
                            Value::arr(self.matrix(r))
                        };
                    }
                    if let Value::Arr(m) = a {
                        if m.rows == 1 && m.cols == 1 {
                            *a = m.cells[0].clone();
                            continue;
                        }
                        lift = true;
                        rows = rows.max(m.rows);
                        cols = cols.max(m.cols);
                    }
                }
                if !lift {
                    return f(&args, self).unwrap_or_else(Value::Err);
                }
                if rows * cols > MAX_ARRAY_CELLS {
                    return Value::Err(ErrCode::Num);
                }
                let mut cells = Vec::with_capacity(rows * cols);
                for i in 0..rows {
                    for j in 0..cols {
                        let sa: Vec<Value> = args
                            .iter()
                            .enumerate()
                            .map(|(k, a)| match a {
                                Value::Arr(m) if !array_args.contains(&k) => {
                                    let ri = if m.rows == 1 { 0 } else { i };
                                    let ci = if m.cols == 1 { 0 } else { j };
                                    if ri >= m.rows || ci >= m.cols {
                                        Value::Err(ErrCode::NA)
                                    } else {
                                        m.get(ri, ci).clone()
                                    }
                                }
                                other => other.clone(),
                            })
                            .collect();
                        let v = f(&sa, self).unwrap_or_else(Value::Err);
                        cells.push(match v {
                            Value::Arr(m) => m.cells.first().cloned().unwrap_or(Value::Blank),
                            other => other,
                        });
                    }
                }
                Value::arr(Matrix { rows, cols, cells })
            }
            FnKind::Lazy(_) => Value::Err(ErrCode::Value),
        }
    }

    /// The final value of a formula: references read, a blank result as 0, non-finite numbers as `#NUM!`,
    /// a 1x1 array as its value (v0 `finalizeValue`).
    pub fn finalize(&self, v: Value) -> Value {
        let v = self.deref(v);
        match v {
            Value::Arr(m) => {
                if m.rows == 0 || m.cols == 0 {
                    return Value::Err(ErrCode::Calc);
                }
                if m.rows == 1 && m.cols == 1 {
                    return Self::finalize_scalar(m.cells[0].clone());
                }
                let cells = m
                    .cells
                    .iter()
                    .map(|x| if matches!(x, Value::Ref(_)) { Value::Err(ErrCode::Value) } else { x.clone() })
                    .collect();
                Value::arr(Matrix { rows: m.rows, cols: m.cols, cells })
            }
            other => Self::finalize_scalar(other),
        }
    }

    fn finalize_scalar(v: Value) -> Value {
        match v {
            Value::Blank | Value::Missing => Value::Num(0.0),
            Value::Num(x) if !x.is_finite() => Value::Err(ErrCode::Num),
            Value::Lambda(_) => Value::Err(ErrCode::Calc),
            other => other,
        }
    }
}

/// Evaluates formula text at (sheet, row, col) to its final value.
pub fn evaluate(host: &dyn Host, src: &str, sheet: usize, row: u32, col: u32) -> Value {
    match formula::parse(src) {
        Ok(ast) => {
            let ctx = Ctx::new(host, sheet, row, col);
            ctx.finalize(ctx.eval(&ast))
        }
        Err(_) => Value::Err(ErrCode::Name),
    }
}

// ------------------------------------------------------------------------------------------------
// Operators (v0 mapUnary / binary / scalarBinary)

fn map_unary(v: &Value, f: &dyn Fn(&Value) -> R) -> Value {
    let one = |x: &Value| -> Value {
        match x {
            Value::Err(e) => Value::Err(*e),
            Value::Missing => f(&Value::Num(0.0)).unwrap_or_else(Value::Err),
            other => f(other).unwrap_or_else(Value::Err),
        }
    };
    match v {
        Value::Arr(m) => Value::arr(Matrix { rows: m.rows, cols: m.cols, cells: m.cells.iter().map(one).collect() }),
        other => one(other),
    }
}

/// A binary operator over values, broadcasting arrays (v0 `binary`).
pub fn binary(ctx: &Ctx, op: &str, a: &Value, b: &Value) -> Value {
    if matches!(a, Value::Arr(_)) || matches!(b, Value::Arr(_)) {
        let one = |v: &Value| Arc::new(Matrix { rows: 1, cols: 1, cells: vec![v.clone()] });
        let ma = if let Value::Arr(m) = a { m.clone() } else { one(a) };
        let mb = if let Value::Arr(m) = b { m.clone() } else { one(b) };
        let rows = ma.rows.max(mb.rows);
        let cols = ma.cols.max(mb.cols);
        if rows * cols > MAX_ARRAY_CELLS {
            return Value::Err(ErrCode::Num);
        }
        let pick = |m: &Matrix, i: usize, j: usize| -> Option<Value> {
            let ri = if m.rows == 1 { 0 } else { i };
            let ci = if m.cols == 1 { 0 } else { j };
            (ri < m.rows && ci < m.cols).then(|| m.get(ri, ci).clone())
        };
        let mut cells = Vec::with_capacity(rows * cols);
        for i in 0..rows {
            for j in 0..cols {
                cells.push(match (pick(&ma, i, j), pick(&mb, i, j)) {
                    (Some(x), Some(y)) => scalar_binary(ctx, op, &x, &y),
                    _ => Value::Err(ErrCode::NA),
                });
            }
        }
        return Value::arr(Matrix { rows, cols, cells });
    }
    scalar_binary(ctx, op, a, b)
}

fn check_num(x: f64) -> Value {
    if x.is_finite() {
        Value::Num(x)
    } else {
        Value::Err(ErrCode::Num)
    }
}

pub use numfmt::jsnum::js_pow;

/// JavaScript's `Math.sign` (keeps -0 and NaN).
pub fn js_sign(x: f64) -> f64 {
    if x > 0.0 {
        1.0
    } else if x < 0.0 {
        -1.0
    } else {
        x
    }
}

/// `x ^ y` with Excel's special cases (v0 `^`).
pub fn power(x: f64, y: f64) -> Value {
    if x == 0.0 && y == 0.0 {
        return Value::Err(ErrCode::Num);
    }
    if x == 0.0 && y < 0.0 {
        return Value::Err(ErrCode::Div0);
    }
    if x < 0.0 && y.floor() != y {
        // odd roots like (-8)^(1/3)
        let inv = 1.0 / y;
        if (inv - inv.round()).abs() < 1e-10 && inv.round() % 2.0 != 0.0 {
            return Value::Num(-js_pow(-x, y));
        }
        return Value::Err(ErrCode::Num);
    }
    check_num(js_pow(x, y))
}

fn scalar_binary(ctx: &Ctx, op: &str, a: &Value, b: &Value) -> Value {
    let a = if matches!(a, Value::Missing) { &Value::Blank } else { a };
    let b = if matches!(b, Value::Missing) { &Value::Blank } else { b };
    if let Value::Err(e) = a {
        return Value::Err(*e);
    }
    if let Value::Err(e) = b {
        return Value::Err(*e);
    }
    let r = (|| -> R {
        Ok(match op {
            "+" | "-" => {
                let (x, y) = (ctx.num(a)?, ctx.num(b)?);
                let r = if op == "+" { x + y } else { x - y };
                // Excel snaps cancellation noise to zero
                if r != 0.0 && r.abs() < x.abs().max(y.abs()) * 1e-15 {
                    return Ok(Value::Num(0.0));
                }
                check_num(r)
            }
            "*" => check_num(ctx.num(a)? * ctx.num(b)?),
            "/" => {
                let (x, y) = (ctx.num(a)?, ctx.num(b)?);
                if y == 0.0 {
                    return Ok(Value::Err(ErrCode::Div0));
                }
                check_num(x / y)
            }
            "^" => power(ctx.num(a)?, ctx.num(b)?),
            "&" => {
                let (x, y) = (text_of(a)?, text_of(b)?);
                let mut s = String::with_capacity(x.len() + y.len());
                s.push_str(&x);
                s.push_str(&y);
                Value::text(&s)
            }
            "=" => Value::Bool(compare(a, b).is_eq()),
            "<>" => Value::Bool(compare(a, b).is_ne()),
            "<" => Value::Bool(compare(a, b).is_lt()),
            ">" => Value::Bool(compare(a, b).is_gt()),
            "<=" => Value::Bool(compare(a, b).is_le()),
            ">=" => Value::Bool(compare(a, b).is_ge()),
            _ => Value::Err(ErrCode::Value),
        })
    })();
    r.unwrap_or_else(Value::Err)
}

/// v0 `toBool` with the evaluator's blank handling.
///
/// # Errors
/// See [`to_bool`].
pub fn truthy(v: &Value) -> R<bool> {
    to_bool(v)
}
