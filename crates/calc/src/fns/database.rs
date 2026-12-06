// SPDX-License-Identifier: MIT OR Apache-2.0
//! Database functions (v0 `functions/database.js`): DSUM, DAVERAGE, DCOUNT, DCOUNTA, DGET, DMAX, DMIN,
//! DPRODUCT, DSTDEV, DSTDEVP, DVAR, DVARP.
//!
//! `DFUNC(database, field, criteria)` with Excel's criteria-range rules:
//! - database: a range whose first row holds the column labels; each following row is a record;
//! - field: a column label (case-insensitive) or a 1-based column index (DCOUNT/DCOUNTA may omit it);
//! - criteria: a range whose first row holds labels and each following row a set of conditions, ANDed within
//!   a row and ORed across rows. Text without an operator matches values that begin with it; operators,
//!   wildcards and blanks work as in COUNTIF. A criteria cell holding a formula under a label that is blank
//!   or not a database column is a computed criterion: it is evaluated once per record, its relative
//!   references shifted from the first record row to the record being tested.

#![allow(
    clippy::unnecessary_wraps,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_precision_loss,
    clippy::float_cmp
)]

use std::collections::HashMap;
use std::sync::Arc;

use formula::parse::num_to_string;
use formula::Node;
use numfmt::input::js_trim;
use numfmt::jsnum::round15;

use super::stats::{js_max, js_min};
use super::{criteria, is_missing, matrix, scalar_or_value, wildcard_regex, FnDef, FnKind, Pred};
use crate::eval::Ctx;
use crate::value::{js_lower, parse_number_like, ErrCode, Value, R};

type Reg = HashMap<&'static str, FnDef>;

fn label_of(v: &Value) -> String {
    let s = match v {
        Value::Blank | Value::Missing => return String::new(),
        Value::Err(e) => e.text().to_string(),
        Value::Num(x) => num_to_string(*x),
        Value::Bool(b) => if *b { "true" } else { "false" }.to_string(),
        Value::Text(s) => s.to_string(),
        _ => String::new(),
    };
    js_lower(js_trim(&s))
}

/// The predicate of one plain criteria cell; `None` for "no condition".
fn cell_predicate(c: &Ctx, v: &Value) -> Option<Pred> {
    match v {
        Value::Text(s) if s.is_empty() => None,
        Value::Num(_) | Value::Bool(_) | Value::Err(_) => Some(criteria(c, v)),
        Value::Text(s) => {
            if ["<=", ">=", "<>", "<", ">", "="].iter().any(|o| s.starts_with(o)) {
                return Some(criteria(c, v));
            }
            let up = js_trim(s).to_uppercase();
            if parse_number_like(s, c.year()).is_some()
                || up == "TRUE"
                || up == "FALSE"
                || ErrCode::from_text(&up).is_some()
            {
                return Some(criteria(c, v));
            }
            // plain text: "begins with" (a trailing unescaped ~ would escape our *, so keep it literal)
            let cs: Vec<char> = s.chars().collect();
            let trailing_tilde = cs.last() == Some(&'~') && (cs.len() == 1 || cs[cs.len() - 2] != '~');
            let pat = if trailing_tilde { format!("{s}~*") } else { s.to_string() };
            let re = wildcard_regex(&format!("{pat}*"));
            Some(Box::new(move |x: &Value| matches!(x, Value::Text(t) if re.is_match(t))))
        }
        _ => None,
    }
}

struct Db {
    labels: Vec<String>,
    rows: Vec<Vec<Value>>,
    is_ref: bool,
}
fn parse_database(c: &Ctx, db: &Value) -> R<Db> {
    if !matches!(db, Value::Ref(_) | Value::Arr(_)) {
        return Err(ErrCode::Value);
    }
    let m = matrix(c, db);
    if m.rows == 0 {
        return Err(ErrCode::Value);
    }
    Ok(Db {
        labels: m.row(0).iter().map(label_of).collect(),
        rows: (1..m.rows).map(|i| m.row(i).to_vec()).collect(),
        is_ref: matches!(db, Value::Ref(_)),
    })
}

/// The 0-based field column; `None` when the field is omitted and that is allowed.
fn field_index(c: &Ctx, db: &Db, field: Option<&Value>, optional: bool) -> R<Option<usize>> {
    if is_missing(field) {
        return if optional { Ok(None) } else { Err(ErrCode::Value) };
    }
    let f = scalar_or_value(c, field.unwrap_or(&Value::Missing));
    match f {
        Value::Err(e) => Err(e),
        Value::Num(_) | Value::Bool(_) => {
            let x = match f {
                Value::Num(x) => x,
                _ => f64::from(u8::from(f == Value::Bool(true))),
            };
            let i = x.trunc();
            if i < 1.0 || i > db.labels.len() as f64 {
                return Err(ErrCode::Value);
            }
            Ok(Some(i as usize - 1))
        }
        Value::Blank | Value::Missing => {
            if optional {
                Ok(None)
            } else {
                Err(ErrCode::Value)
            }
        }
        other => {
            let l = label_of(&other);
            db.labels.iter().position(|x| *x == l).map(Some).ok_or(ErrCode::Value)
        }
    }
}

enum Cond {
    Never,
    Computed { node: Arc<Node>, sheet: usize, r: u32, c: u32 },
    Test { col: usize, pred: Pred },
}

/// The criteria rows (ORed), each a list of conditions (ANDed).
fn build_filter(c: &Ctx, db: &Db, crit: &Value) -> R<Vec<Vec<Cond>>> {
    if !matches!(crit, Value::Ref(_) | Value::Arr(_)) {
        return Err(ErrCode::Value);
    }
    let m = matrix(c, crit);
    if m.rows < 2 {
        return Err(ErrCode::Value);
    }
    let labels: Vec<String> = m.row(0).iter().map(label_of).collect();
    let crit_ref = match crit {
        Value::Ref(r) => Some(*r),
        _ => None,
    };
    let mut rows = Vec::new();
    for i in 1..m.rows {
        let mut conds = Vec::new();
        for (j, label) in labels.iter().enumerate() {
            let col = if label.is_empty() { None } else { db.labels.iter().position(|x| x == label) };
            if col.is_none() && db.is_ref {
                if let Some(r) = crit_ref {
                    let (row, cc) = (r.r1 + i as u32, r.c1 + j as u32);
                    if let Some(node) = c.host.cell_formula(r.sheet, row, cc) {
                        conds.push(Cond::Computed { node, sheet: r.sheet, r: row, c: cc });
                        continue;
                    }
                }
            }
            let Some(pred) = cell_predicate(c, m.get(i, j)) else { continue };
            match col {
                None => conds.push(Cond::Never),
                Some(col) => conds.push(Cond::Test { col, pred }),
            }
        }
        rows.push(conds);
    }
    Ok(rows)
}
fn keep(c: &Ctx, rows: &[Vec<Cond>], k: usize, rec: &[Value]) -> bool {
    rows.iter().any(|conds| {
        conds.iter().all(|cd| match cd {
            Cond::Never => false,
            Cond::Computed { node, sheet, r, c: col } => {
                let shifted = node.translate(i64::try_from(k).unwrap_or(i64::MAX), 0);
                let ctx = Ctx::new(c.host, *sheet, r + k as u32, *col);
                let v = scalar_or_value(&ctx, &ctx.eval(&shifted));
                v == Value::Bool(true) || matches!(v, Value::Num(x) if x != 0.0)
            }
            Cond::Test { col, pred } => pred(rec.get(*col).unwrap_or(&Value::Blank)),
        })
    })
}

struct Sel {
    values: Vec<Value>,
    matched: usize,
    field: Option<usize>,
}
fn select(a: &[Value], c: &Ctx, optional_field: bool) -> R<Sel> {
    let db = parse_database(c, &a[0])?;
    let field = field_index(c, &db, a.get(1), optional_field)?;
    let rows = build_filter(c, &db, &a[2])?;
    let mut sel = Sel { values: Vec::new(), matched: 0, field };
    for (k, rec) in db.rows.iter().enumerate() {
        if !keep(c, &rows, k, rec) {
            continue;
        }
        sel.matched += 1;
        if let Some(f) = field {
            sel.values.push(rec.get(f).cloned().unwrap_or(Value::Blank));
        }
    }
    Ok(sel)
}
fn numbers(a: &[Value], c: &Ctx) -> R<Vec<f64>> {
    let mut out = Vec::new();
    for v in select(a, c, false)?.values {
        match v {
            Value::Err(e) => return Err(e),
            Value::Num(x) => out.push(x),
            _ => {}
        }
    }
    Ok(out)
}
fn sum(xs: &[f64]) -> f64 {
    let mut s = 0.0;
    for x in xs {
        s += x;
    }
    s
}
fn variance(xs: &[f64], pop: bool) -> R<f64> {
    let n = xs.len();
    if n == 0 || (!pop && n < 2) {
        return Err(ErrCode::Div0);
    }
    let mean = sum(xs) / n as f64;
    let mut ss = 0.0;
    for x in xs {
        ss += (x - mean) * (x - mean);
    }
    Ok(ss / if pop { n as f64 } else { (n - 1) as f64 })
}
fn num(v: f64) -> R {
    Ok(Value::Num(v))
}

fn dsum(a: &[Value], c: &Ctx) -> R {
    num(round15(sum(&numbers(a, c)?)))
}
fn daverage(a: &[Value], c: &Ctx) -> R {
    let xs = numbers(a, c)?;
    if xs.is_empty() {
        return Err(ErrCode::Div0);
    }
    num(sum(&xs) / xs.len() as f64)
}
fn dcount(a: &[Value], c: &Ctx) -> R {
    let s = select(a, c, true)?;
    if s.field.is_none() {
        return num(s.matched as f64);
    }
    num(s.values.iter().filter(|v| matches!(v, Value::Num(_))).count() as f64)
}
fn dcounta(a: &[Value], c: &Ctx) -> R {
    let s = select(a, c, true)?;
    if s.field.is_none() {
        return num(s.matched as f64);
    }
    num(s.values.iter().filter(|v| !matches!(v, Value::Blank) && !matches!(v, Value::Text(t) if t.is_empty())).count()
        as f64)
}
fn dget(a: &[Value], c: &Ctx) -> R {
    let s = select(a, c, false)?;
    if s.values.is_empty() {
        return Err(ErrCode::Value);
    }
    if s.values.len() > 1 {
        return Err(ErrCode::Num);
    }
    match &s.values[0] {
        Value::Err(e) => Err(*e),
        Value::Blank => num(0.0),
        v => Ok(v.clone()),
    }
}
fn dmax(a: &[Value], c: &Ctx) -> R {
    let xs = numbers(a, c)?;
    num(if xs.is_empty() { 0.0 } else { xs.iter().fold(f64::NEG_INFINITY, |m, &x| js_max(m, x)) })
}
fn dmin(a: &[Value], c: &Ctx) -> R {
    let xs = numbers(a, c)?;
    num(if xs.is_empty() { 0.0 } else { xs.iter().fold(f64::INFINITY, |m, &x| js_min(m, x)) })
}
fn dproduct(a: &[Value], c: &Ctx) -> R {
    let xs = numbers(a, c)?;
    num(if xs.is_empty() { 0.0 } else { xs.iter().fold(1.0, |p, x| p * x) })
}
fn dstdev(a: &[Value], c: &Ctx) -> R {
    num(variance(&numbers(a, c)?, false)?.sqrt())
}
fn dstdevp(a: &[Value], c: &Ctx) -> R {
    num(variance(&numbers(a, c)?, true)?.sqrt())
}
fn dvar(a: &[Value], c: &Ctx) -> R {
    num(variance(&numbers(a, c)?, false)?)
}
fn dvarp(a: &[Value], c: &Ctx) -> R {
    num(variance(&numbers(a, c)?, true)?)
}

pub(super) fn register(m: &mut Reg) {
    for (name, f) in [
        ("DSUM", dsum as super::PlainFn),
        ("DAVERAGE", daverage),
        ("DCOUNT", dcount),
        ("DCOUNTA", dcounta),
        ("DGET", dget),
        ("DMAX", dmax),
        ("DMIN", dmin),
        ("DPRODUCT", dproduct),
        ("DSTDEV", dstdev),
        ("DSTDEVP", dstdevp),
        ("DVAR", dvar),
        ("DVARP", dvarp),
    ] {
        super::def(m, name, 3, Some(3), FnKind::Plain(f));
    }
}
