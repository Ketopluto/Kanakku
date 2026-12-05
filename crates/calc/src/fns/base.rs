// SPDX-License-Identifier: MIT OR Apache-2.0
//! Core functions: aggregates, rounding, conditional aggregates, logical, information and reference
//! functions (v0 `functions/base.js`, function by function).

// A line-by-line port of v0: registry signatures fix the Result return; short names, exact float tests and
// index casts mirror the JavaScript.
#![allow(
    clippy::unnecessary_wraps,
    clippy::many_single_char_names,
    clippy::float_cmp,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_possible_wrap
)]

use std::collections::HashMap;
use std::sync::Arc;

use formula::Node;

use super::{
    boolean, criteria, def, dims, each_value, flatten, has_wildcard, int, is_missing, js_truthy, matrix, num, numbers,
    scalar, scalar_or_value, value_at, wildcard_regex, FnDef, FnKind, NumOpts,
};
use crate::eval::{js_pow, js_sign, power, Ctx, Scope};
use crate::value::{compare, js_lower, to_bool, ErrCode, Matrix, RefV, Value, R};

type Reg = HashMap<&'static str, FnDef>;

/// `abs(x)` rounded to `n` decimals, half away from zero at 15 significant digits: (integer digits, decimal
/// digits) (v0 `fixedParts`).
pub(crate) fn fixed_parts(x: f64, n: usize) -> (String, String) {
    let x = x.abs();
    if x == 0.0 {
        return ("0".into(), "0".repeat(n));
    }
    let ex = numfmt::jsnum::to_exponential(x, 14);
    let (mant, e) = ex.split_once('e').unwrap_or((&ex, "0"));
    let mut d: Vec<u8> = mant.bytes().filter(u8::is_ascii_digit).collect();
    while d.len() > 1 && d.last() == Some(&b'0') {
        d.pop();
    }
    let mut exp: i64 = e.parse::<i64>().unwrap_or(0) + 1;
    let mut keep = exp + n as i64;
    if keep < 0 {
        return ("0".into(), "0".repeat(n));
    }
    let k = usize::try_from(keep).unwrap_or(0);
    if d.len() > k {
        let up = d[k] >= b'5';
        d.truncate(k);
        if up {
            let mut i = d.len();
            loop {
                if i == 0 {
                    d.insert(0, b'1');
                    exp += 1;
                    keep += 1;
                    break;
                }
                i -= 1;
                if d[i] == b'9' {
                    d[i] = b'0';
                } else {
                    d[i] += 1;
                    break;
                }
            }
        }
    }
    let keep = usize::try_from(keep).unwrap_or(0);
    while d.len() < keep {
        d.push(b'0');
    }
    let s = String::from_utf8(d).unwrap_or_default();
    let (mut ip, mut fp) = if exp > 0 {
        let e = usize::try_from(exp).unwrap_or(0);
        (s[..e].to_string(), s[e..].to_string())
    } else {
        let mut f = "0".repeat(usize::try_from(-exp).unwrap_or(0)) + &s;
        f.truncate(n);
        ("0".to_string(), f)
    };
    let trimmed = ip.trim_start_matches('0');
    ip = if trimmed.is_empty() { "0".into() } else { trimmed.to_string() };
    while fp.len() < n {
        fp.push('0');
    }
    (ip, fp)
}

/// v0 `roundHalfAway`: round to `n` decimals (negative: tens, hundreds...), half away from zero.
pub(crate) fn round_half_away(x: f64, n: f64) -> f64 {
    if !x.is_finite() || n > 15.0 {
        return x;
    }
    let sign = |v: f64| if x < 0.0 { -v } else { v };
    if n >= 0.0 {
        // n is a small non-negative integer here
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        let (ip, fp) = fixed_parts(x, n as usize);
        let s = if n > 0.0 { format!("{ip}.{fp}") } else { ip };
        return sign(s.parse::<f64>().unwrap_or(0.0));
    }
    let f = js_pow(10.0, -n);
    let (ip, _) = fixed_parts(x / f, 0);
    sign(ip.parse::<f64>().unwrap_or(0.0) * f)
}

fn round15(x: f64) -> f64 {
    numfmt::jsnum::round15(x)
}

// ------------------------------------------------------------------------------------------------
// Aggregates

fn sum(a: &[Value], ctx: &Ctx) -> R {
    let mut s = 0.0;
    for x in numbers(ctx, a, NumOpts::default())? {
        s += x;
    }
    Ok(Value::Num(s))
}

fn product(a: &[Value], ctx: &Ctx) -> R {
    let xs = numbers(ctx, a, NumOpts::default())?;
    if xs.is_empty() {
        return Ok(Value::Num(0.0));
    }
    Ok(Value::Num(xs.iter().product()))
}

fn average(a: &[Value], ctx: &Ctx) -> R {
    let xs = numbers(ctx, a, NumOpts::default())?;
    if xs.is_empty() {
        return Err(ErrCode::Div0);
    }
    let mut s = 0.0;
    for x in &xs {
        s += x;
    }
    #[allow(clippy::cast_precision_loss)]
    Ok(Value::Num(s / xs.len() as f64))
}

fn min(a: &[Value], ctx: &Ctx) -> R {
    let xs = numbers(ctx, a, NumOpts::default())?;
    Ok(Value::Num(xs.iter().copied().reduce(|p, q| if q < p { q } else { p }).unwrap_or(0.0)))
}

fn max(a: &[Value], ctx: &Ctx) -> R {
    let xs = numbers(ctx, a, NumOpts::default())?;
    Ok(Value::Num(xs.iter().copied().reduce(|p, q| if q > p { q } else { p }).unwrap_or(0.0)))
}

fn count(a: &[Value], ctx: &Ctx) -> R {
    let year = ctx.year();
    let mut n = 0u64;
    each_value(ctx, a, false, &mut |v, direct| {
        match v {
            Value::Num(_) => n += 1,
            Value::Bool(_) if direct => n += 1,
            Value::Text(s) if direct && crate::value::parse_number_like(s, year).is_some() => n += 1,
            _ => {}
        }
        Ok(())
    })?;
    #[allow(clippy::cast_precision_loss)]
    Ok(Value::Num(n as f64))
}

fn counta(a: &[Value], ctx: &Ctx) -> R {
    let mut n = 0u64;
    each_value(ctx, a, false, &mut |v, direct| {
        if !matches!(v, Value::Blank) || direct {
            n += 1;
        }
        Ok(())
    })?;
    #[allow(clippy::cast_precision_loss)]
    Ok(Value::Num(n as f64))
}

fn countblank(a: &[Value], ctx: &Ctx) -> R {
    let x = &a[0];
    if !matches!(x, Value::Ref(_) | Value::Arr(_)) {
        return Err(ErrCode::Value);
    }
    let (r, c) = dims(x);
    let mut non_blank = 0usize;
    each_value(ctx, std::slice::from_ref(x), false, &mut |v, _| {
        if !matches!(v, Value::Blank) && !matches!(v, Value::Text(s) if s.is_empty()) {
            non_blank += 1;
        }
        Ok(())
    })?;
    #[allow(clippy::cast_precision_loss)]
    Ok(Value::Num((r * c - non_blank) as f64))
}

fn abs(a: &[Value], ctx: &Ctx) -> R {
    Ok(Value::Num(num(ctx, a.first(), None)?.abs()))
}
fn sign(a: &[Value], ctx: &Ctx) -> R {
    let x = num(ctx, a.first(), None)?;
    Ok(Value::Num(if x > 0.0 {
        1.0
    } else if x < 0.0 {
        -1.0
    } else {
        0.0
    }))
}
fn int_fn(a: &[Value], ctx: &Ctx) -> R {
    Ok(Value::Num(num(ctx, a.first(), None)?.floor()))
}
fn trunc(a: &[Value], ctx: &Ctx) -> R {
    let x = num(ctx, a.first(), None)?;
    let d = int(ctx, a.get(1), Some(0.0))?;
    let f = js_pow(10.0, d);
    Ok(Value::Num(round15(x * f).trunc() / f))
}
fn round(a: &[Value], ctx: &Ctx) -> R {
    Ok(Value::Num(round_half_away(num(ctx, a.first(), None)?, int(ctx, a.get(1), None)?)))
}
fn round_dir(a: &[Value], ctx: &Ctx, up: bool) -> R {
    let x = num(ctx, a.first(), None)?;
    let d = int(ctx, a.get(1), None)?;
    let f = js_pow(10.0, d);
    let y = round15(x.abs() * f);
    Ok(Value::Num(js_sign(x) * if up { y.ceil() } else { y.floor() } / f))
}
fn roundup(a: &[Value], ctx: &Ctx) -> R {
    round_dir(a, ctx, true)
}
fn rounddown(a: &[Value], ctx: &Ctx) -> R {
    round_dir(a, ctx, false)
}
fn modulo(a: &[Value], ctx: &Ctx) -> R {
    let n = num(ctx, a.first(), None)?;
    let d = num(ctx, a.get(1), None)?;
    if d == 0.0 {
        return Err(ErrCode::Div0);
    }
    let r = n - d * (n / d).floor();
    Ok(Value::Num(if round15(r) == round15(d) { 0.0 } else { r }))
}
fn power_fn(a: &[Value], ctx: &Ctx) -> R {
    Ok(power(num(ctx, a.first(), None)?, num(ctx, a.get(1), None)?))
}
fn sqrt(a: &[Value], ctx: &Ctx) -> R {
    let x = num(ctx, a.first(), None)?;
    if x < 0.0 {
        return Err(ErrCode::Num);
    }
    Ok(Value::Num(x.sqrt()))
}
fn pi(_: &[Value], _: &Ctx) -> R {
    Ok(Value::Num(std::f64::consts::PI))
}

fn sumproduct(a: &[Value], ctx: &Ctx) -> R {
    let mut ms = Vec::with_capacity(a.len());
    for x in a {
        if let Value::Err(e) = x {
            return Err(*e);
        }
        ms.push(matrix(ctx, x));
    }
    let (r, c) = (ms[0].rows, ms[0].cols);
    if ms.iter().any(|m| m.rows != r || m.cols != c) {
        return Err(ErrCode::Value);
    }
    let mut s = 0.0;
    for i in 0..r * c {
        let mut p = 1.0;
        for m in &ms {
            match &m.cells[i] {
                Value::Err(e) => return Err(*e),
                Value::Num(x) => p *= x,
                _ => p *= 0.0,
            }
        }
        s += p;
    }
    Ok(Value::Num(s))
}

// ----- conditional aggregates -----

#[derive(Clone, Copy, PartialEq, Eq)]
enum Agg {
    Sum,
    Count,
    Avg,
    Max,
    Min,
}

fn if_aggregate(a: &[Value], ctx: &Ctx, kind: Agg) -> R {
    let range = &a[0];
    if !matches!(range, Value::Ref(_) | Value::Arr(_)) {
        return Err(ErrCode::Value);
    }
    let pred = criteria(ctx, a.get(1).unwrap_or(&Value::Missing));
    let m = matrix(ctx, range);
    // v0 tests `args[2] && ...`: a falsy sum range (0, "", FALSE, blank) means "use the criteria range"
    let sum_r = match a.get(2) {
        Some(v) if !matches!(v, Value::Missing) && js_truthy(v) => v,
        _ => range,
    };
    let (mut s, mut n) = (0.0, 0usize);
    for i in 0..m.rows {
        for j in 0..m.cols {
            if !pred(m.get(i, j)) {
                continue;
            }
            if kind == Agg::Count {
                n += 1;
                continue;
            }
            match value_at(ctx, sum_r, i, j) {
                Value::Err(e) => return Err(e),
                Value::Num(x) => {
                    s += x;
                    n += 1;
                }
                _ => {}
            }
        }
    }
    #[allow(clippy::cast_precision_loss)]
    match kind {
        Agg::Count => {
            // blanks beyond the trimmed used range also match blank criteria
            let (r, c) = dims(range);
            let seen = m.rows * m.cols;
            if r * c > seen && pred(&Value::Blank) {
                n += r * c - seen;
            }
            Ok(Value::Num(n as f64))
        }
        Agg::Avg => {
            if n == 0 {
                Err(ErrCode::Div0)
            } else {
                Ok(Value::Num(s / n as f64))
            }
        }
        _ => Ok(Value::Num(s)),
    }
}
fn sumif(a: &[Value], c: &Ctx) -> R {
    if_aggregate(a, c, Agg::Sum)
}
fn countif(a: &[Value], c: &Ctx) -> R {
    if_aggregate(a, c, Agg::Count)
}
fn averageif(a: &[Value], c: &Ctx) -> R {
    if_aggregate(a, c, Agg::Avg)
}

fn ifs_aggregate(a: &[Value], ctx: &Ctx, kind: Agg, offset: usize) -> R {
    // v0 tests `target || ...`: a falsy target (0, "", FALSE, blank) is treated as absent
    let target = (offset > 0).then(|| &a[0]).filter(|t| js_truthy(t));
    let rest = &a[offset..];
    if rest.len() < 2 || rest.len() % 2 == 1 {
        return Err(ErrCode::Value);
    }
    let mut pairs = Vec::new();
    for p in rest.chunks(2) {
        if !matches!(p[0], Value::Ref(_) | Value::Arr(_)) {
            return Err(ErrCode::Value);
        }
        pairs.push((&p[0], &p[1]));
    }
    let (r, c) = dims(target.unwrap_or(pairs[0].0));
    let tm = matrix(ctx, target.unwrap_or(pairs[0].0));
    let rt = r.min(tm.rows);
    let ct = c.min(if tm.rows > 0 { tm.cols } else { c });
    if pairs.iter().any(|p| dims(p.0) != (r, c)) {
        return Err(ErrCode::Value);
    }
    let preds: Vec<_> = pairs.iter().map(|p| criteria(ctx, p.1)).collect();
    let mats: Vec<Arc<Matrix>> = pairs.iter().map(|p| matrix(ctx, p.0)).collect();
    let (mut s, mut n) = (0.0, 0usize);
    let mut best: Option<f64> = None;
    let rows = if kind == Agg::Count { mats.iter().map(|m| m.rows).max().unwrap_or(0).max(rt) } else { rt };
    let cols = if kind == Agg::Count { c } else { ct };
    let mut counted = 0usize;
    for i in 0..rows {
        for j in 0..cols {
            counted += 1;
            let ok = preds.iter().zip(&mats).all(|(p, m)| {
                let v = if i < m.rows && j < m.cols { m.get(i, j).clone() } else { Value::Blank };
                p(&v)
            });
            if !ok {
                continue;
            }
            if kind == Agg::Count {
                n += 1;
                continue;
            }
            match tm.get(i, j) {
                Value::Err(e) => return Err(*e),
                Value::Num(v) => {
                    n += 1;
                    s += v;
                    let better = match best {
                        None => true,
                        Some(b) => {
                            if kind == Agg::Max {
                                *v > b
                            } else {
                                *v < b
                            }
                        }
                    };
                    if better {
                        best = Some(*v);
                    }
                }
                _ => {}
            }
        }
    }
    #[allow(clippy::cast_precision_loss)]
    match kind {
        Agg::Count => {
            let total = r * c;
            if total > counted && preds.iter().all(|p| p(&Value::Blank)) {
                n += total - counted;
            }
            Ok(Value::Num(n as f64))
        }
        Agg::Avg => {
            if n == 0 {
                Err(ErrCode::Div0)
            } else {
                Ok(Value::Num(s / n as f64))
            }
        }
        Agg::Max | Agg::Min => Ok(Value::Num(best.unwrap_or(0.0))),
        Agg::Sum => Ok(Value::Num(s)),
    }
}
fn sumifs(a: &[Value], c: &Ctx) -> R {
    ifs_aggregate(a, c, Agg::Sum, 1)
}
fn averageifs(a: &[Value], c: &Ctx) -> R {
    ifs_aggregate(a, c, Agg::Avg, 1)
}
fn maxifs(a: &[Value], c: &Ctx) -> R {
    ifs_aggregate(a, c, Agg::Max, 1)
}
fn minifs(a: &[Value], c: &Ctx) -> R {
    ifs_aggregate(a, c, Agg::Min, 1)
}
fn countifs(a: &[Value], c: &Ctx) -> R {
    ifs_aggregate(a, c, Agg::Count, 0)
}

// ------------------------------------------------------------------------------------------------
// Logical (lazy)

fn map_matrix(m: &Matrix, f: &mut dyn FnMut(&Value) -> Value) -> Value {
    Value::arr(Matrix { rows: m.rows, cols: m.cols, cells: m.cells.iter().map(f).collect() })
}

fn if_fn(nodes: &[Node], ctx: &Ctx) -> R {
    if nodes.is_empty() || nodes.len() > 3 {
        return Ok(Value::Err(ErrCode::Value));
    }
    let c = ctx.deref(ctx.eval(&nodes[0]));
    let pick = |cond: &Value| -> Value {
        if let Value::Err(e) = cond {
            return Value::Err(*e);
        }
        let t = if matches!(cond, Value::Missing | Value::Blank) {
            false
        } else {
            match to_bool(cond) {
                Ok(b) => b,
                Err(e) => return Value::Err(e),
            }
        };
        let branch = |k: usize, dflt: bool| -> Value {
            match nodes.get(k) {
                Some(Node::Missing) => Value::Num(0.0),
                Some(n) => ctx.eval(n),
                None => Value::Bool(dflt),
            }
        };
        if t {
            branch(1, true)
        } else {
            branch(2, false)
        }
    };
    if let Value::Arr(m) = &c {
        return Ok(map_matrix(m, &mut |x| match ctx.deref(pick(x)) {
            Value::Arr(a) => a.cells.first().cloned().unwrap_or(Value::Blank),
            v => v,
        }));
    }
    Ok(pick(&c))
}

fn ifs(nodes: &[Node], ctx: &Ctx) -> R {
    if nodes.len() < 2 || nodes.len() % 2 == 1 {
        return Ok(Value::Err(ErrCode::Value));
    }
    for p in nodes.chunks(2) {
        let c = scalar(ctx, &ctx.deref(ctx.eval(&p[0])))?;
        if to_bool(&c)? {
            return Ok(ctx.eval(&p[1]));
        }
    }
    Ok(Value::Err(ErrCode::NA))
}

fn iferror_like(nodes: &[Node], ctx: &Ctx, only_na: bool) -> R {
    if nodes.len() != 2 {
        return Ok(Value::Err(ErrCode::Value));
    }
    let catches = |v: &Value| matches!(v, Value::Err(e) if !only_na || *e == ErrCode::NA);
    let v = ctx.deref(ctx.eval(&nodes[0]));
    if let Value::Arr(m) = &v {
        let mut alt: Option<Value> = None;
        return Ok(map_matrix(m, &mut |x| {
            if catches(x) {
                alt.get_or_insert_with(|| scalar_or_value(ctx, &ctx.deref(ctx.eval(&nodes[1])))).clone()
            } else {
                x.clone()
            }
        }));
    }
    if catches(&v) {
        return Ok(if matches!(nodes[1], Node::Missing) { Value::Num(0.0) } else { ctx.eval(&nodes[1]) });
    }
    Ok(v)
}
fn iferror(n: &[Node], c: &Ctx) -> R {
    iferror_like(n, c, false)
}
fn ifna(n: &[Node], c: &Ctx) -> R {
    iferror_like(n, c, true)
}

fn logical_values(a: &[Value], ctx: &Ctx) -> R<Vec<bool>> {
    let mut out = Vec::new();
    each_value(ctx, a, false, &mut |v, direct| {
        match v {
            Value::Err(e) => return Err(*e),
            Value::Bool(b) => out.push(*b),
            Value::Num(x) => out.push(*x != 0.0),
            Value::Text(_) if direct => out.push(to_bool(v)?),
            Value::Blank if direct => out.push(false),
            _ => {}
        }
        Ok(())
    })?;
    if out.is_empty() {
        return Err(ErrCode::Value);
    }
    Ok(out)
}
fn and(a: &[Value], c: &Ctx) -> R {
    Ok(Value::Bool(logical_values(a, c)?.iter().all(|x| *x)))
}
fn or(a: &[Value], c: &Ctx) -> R {
    Ok(Value::Bool(logical_values(a, c)?.iter().any(|x| *x)))
}
fn xor(a: &[Value], c: &Ctx) -> R {
    Ok(Value::Bool(logical_values(a, c)?.iter().filter(|x| **x).count() % 2 == 1))
}
fn not(a: &[Value], c: &Ctx) -> R {
    Ok(Value::Bool(!boolean(c, a.first(), None)?))
}
fn true_fn(_: &[Value], _: &Ctx) -> R {
    Ok(Value::Bool(true))
}
fn false_fn(_: &[Value], _: &Ctx) -> R {
    Ok(Value::Bool(false))
}

fn switch(nodes: &[Node], ctx: &Ctx) -> R {
    if nodes.len() < 3 {
        return Ok(Value::Err(ErrCode::Value));
    }
    let v = scalar(ctx, &ctx.deref(ctx.eval(&nodes[0])))?;
    let rank = |x: &Value| if matches!(x, Value::Blank) { 1 } else { x.type_rank() };
    let mut i = 1;
    while i + 1 < nodes.len() {
        let c = scalar(ctx, &ctx.deref(ctx.eval(&nodes[i])))?;
        if compare(&v, &c).is_eq() && rank(&v) == rank(&c) {
            return Ok(ctx.eval(&nodes[i + 1]));
        }
        i += 2;
    }
    if i < nodes.len() {
        return Ok(ctx.eval(&nodes[i]));
    }
    Ok(Value::Err(ErrCode::NA))
}

fn choose(nodes: &[Node], ctx: &Ctx) -> R {
    if nodes.len() < 2 {
        return Ok(Value::Err(ErrCode::Value));
    }
    let idx = ctx.deref(ctx.eval(&nodes[0]));
    let pick = |x: &Value| -> R<usize> {
        let i = ctx.num(x)?.trunc();
        // i is a small integer when in range
        #[allow(clippy::cast_precision_loss, clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        if i < 1.0 || i >= nodes.len() as f64 {
            Err(ErrCode::Value)
        } else {
            Ok(i as usize)
        }
    };
    if let Value::Arr(m) = &idx {
        // v0: a value that isn't a number throws out of the whole CHOOSE; an index out of range is #VALUE! in
        // that cell only
        let mut cells = Vec::with_capacity(m.cells.len());
        for x in &m.cells {
            let i = ctx.num(x)?.trunc();
            #[allow(clippy::cast_precision_loss, clippy::cast_possible_truncation, clippy::cast_sign_loss)]
            cells.push(if i < 1.0 || i >= nodes.len() as f64 {
                Value::Err(ErrCode::Value)
            } else {
                scalar_or_value(ctx, &ctx.deref(ctx.eval(&nodes[i as usize])))
            });
        }
        return Ok(Value::arr(Matrix { rows: m.rows, cols: m.cols, cells }));
    }
    if let Value::Err(e) = idx {
        return Ok(Value::Err(e));
    }
    let i = pick(&idx)?;
    Ok(ctx.eval(&nodes[i]))
}

fn let_fn(nodes: &[Node], ctx: &Ctx) -> R {
    if nodes.len() < 3 || nodes.len() % 2 == 0 {
        return Ok(Value::Err(ErrCode::Value));
    }
    let mut c2 = ctx.clone();
    for p in nodes[..nodes.len() - 1].chunks(2) {
        let Node::Name(name, None) = &p[0] else { return Ok(Value::Err(ErrCode::Value)) };
        let v = c2.eval(&p[1]);
        // each binding sees the previous ones
        let mut map = HashMap::new();
        map.insert(name.to_uppercase(), v);
        c2.vars = Some(Arc::new(Scope { map, parent: c2.vars.clone() }));
    }
    Ok(c2.eval(&nodes[nodes.len() - 1]))
}

// ------------------------------------------------------------------------------------------------
// Information

fn raw_scalar(ctx: &Ctx, v: &Value) -> Value {
    scalar_or_value(ctx, v)
}
fn is_test(a: &[Value], f: fn(&Value) -> bool) -> R {
    Ok(Value::Bool(f(a.first().unwrap_or(&Value::Missing))))
}
fn isblank(a: &[Value], _: &Ctx) -> R {
    is_test(a, |v| matches!(v, Value::Blank))
}
fn isnumber(a: &[Value], _: &Ctx) -> R {
    is_test(a, |v| matches!(v, Value::Num(_)))
}
fn istext(a: &[Value], _: &Ctx) -> R {
    is_test(a, |v| matches!(v, Value::Text(_)))
}
fn isnontext(a: &[Value], _: &Ctx) -> R {
    is_test(a, |v| !matches!(v, Value::Text(_)))
}
fn islogical(a: &[Value], _: &Ctx) -> R {
    is_test(a, |v| matches!(v, Value::Bool(_)))
}
fn iserror(a: &[Value], _: &Ctx) -> R {
    is_test(a, |v| matches!(v, Value::Err(_)))
}
fn iserr(a: &[Value], _: &Ctx) -> R {
    is_test(a, |v| matches!(v, Value::Err(e) if *e != ErrCode::NA))
}
fn isna(a: &[Value], _: &Ctx) -> R {
    is_test(a, |v| *v == Value::Err(ErrCode::NA))
}
fn iseven(a: &[Value], c: &Ctx) -> R {
    Ok(Value::Bool(num(c, a.first(), None)?.trunc() % 2.0 == 0.0))
}
fn isodd(a: &[Value], c: &Ctx) -> R {
    Ok(Value::Bool((num(c, a.first(), None)?.trunc() % 2.0).abs() == 1.0))
}
fn isref(a: &[Value], _: &Ctx) -> R {
    Ok(Value::Bool(matches!(a.first(), Some(Value::Ref(_)))))
}
fn na(_: &[Value], _: &Ctx) -> R {
    Ok(Value::Err(ErrCode::NA))
}
fn error_type(a: &[Value], c: &Ctx) -> R {
    match raw_scalar(c, &a[0]) {
        Value::Err(e) => Ok(e.type_num().map_or(Value::Err(ErrCode::NA), |n| Value::Num(f64::from(n)))),
        _ => Ok(Value::Err(ErrCode::NA)),
    }
}
fn type_fn(a: &[Value], c: &Ctx) -> R {
    let v = &a[0];
    if matches!(v, Value::Arr(_)) || matches!(v, Value::Ref(r) if !r.is_cell()) {
        return Ok(Value::Num(64.0));
    }
    Ok(Value::Num(match raw_scalar(c, v) {
        Value::Text(_) => 2.0,
        Value::Bool(_) => 4.0,
        Value::Err(_) => 16.0,
        _ => 1.0,
    }))
}
fn n_fn(a: &[Value], c: &Ctx) -> R {
    match raw_scalar(c, &a[0]) {
        Value::Err(e) => Err(e),
        Value::Num(x) => Ok(Value::Num(x)),
        Value::Bool(b) => Ok(Value::Num(if b { 1.0 } else { 0.0 })),
        _ => Ok(Value::Num(0.0)),
    }
}

// ------------------------------------------------------------------------------------------------
// Reference

fn row(a: &[Value], ctx: &Ctx) -> R {
    if is_missing(a.first()) {
        return Ok(Value::Num(f64::from(ctx.row) + 1.0));
    }
    let Value::Ref(r) = &a[0] else { return Err(ErrCode::Value) };
    if r.rows() == 1 {
        return Ok(Value::Num(f64::from(r.r1) + 1.0));
    }
    Ok(Value::arr(Matrix {
        rows: r.rows() as usize,
        cols: 1,
        cells: (r.r1..=r.r2).map(|i| Value::Num(f64::from(i) + 1.0)).collect(),
    }))
}
fn column(a: &[Value], ctx: &Ctx) -> R {
    if is_missing(a.first()) {
        return Ok(Value::Num(f64::from(ctx.col) + 1.0));
    }
    let Value::Ref(r) = &a[0] else { return Err(ErrCode::Value) };
    if r.cols() == 1 {
        return Ok(Value::Num(f64::from(r.c1) + 1.0));
    }
    Ok(Value::arr(Matrix {
        rows: 1,
        cols: r.cols() as usize,
        cells: (r.c1..=r.c2).map(|i| Value::Num(f64::from(i) + 1.0)).collect(),
    }))
}
fn rows(a: &[Value], _: &Ctx) -> R {
    if let Value::Err(e) = a[0] {
        return Err(e);
    }
    #[allow(clippy::cast_precision_loss)]
    Ok(Value::Num(dims(&a[0]).0 as f64))
}
fn columns(a: &[Value], _: &Ctx) -> R {
    if let Value::Err(e) = a[0] {
        return Err(e);
    }
    #[allow(clippy::cast_precision_loss)]
    Ok(Value::Num(dims(&a[0]).1 as f64))
}

fn index(a: &[Value], ctx: &Ctx) -> R {
    let src = &a[0];
    if let Value::Err(e) = src {
        return Err(*e);
    }
    let (dr, dc) = dims(src);
    let mut r = if is_missing(a.get(1)) { 0.0 } else { int(ctx, a.get(1), None)? };
    let mut c = if is_missing(a.get(2)) { 0.0 } else { int(ctx, a.get(2), None)? };
    if r < 0.0 || c < 0.0 {
        return Err(ErrCode::Value);
    }
    if (a.len() == 2 || is_missing(a.get(2))) && dr == 1 && dc > 1 {
        c = r;
        r = 0.0;
    }
    #[allow(clippy::cast_precision_loss)]
    if r > dr as f64 || c > dc as f64 {
        return Err(ErrCode::Ref);
    }
    // r and c are within the source's size
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let (r, c) = (r as u32, c as u32);
    if let Value::Ref(s) = src {
        let rf = |r1, c1, r2, c2| Ok(Value::Ref(RefV { sheet: s.sheet, r1, c1, r2, c2 }));
        if r == 0 && c == 0 {
            return Ok(src.clone());
        }
        if r == 0 {
            return rf(s.r1, s.c1 + c - 1, s.r2, s.c1 + c - 1);
        }
        if c == 0 {
            if dc == 1 {
                return rf(s.r1 + r - 1, s.c1, s.r1 + r - 1, s.c1);
            }
            return rf(s.r1 + r - 1, s.c1, s.r1 + r - 1, s.c2);
        }
        return rf(s.r1 + r - 1, s.c1 + c - 1, s.r1 + r - 1, s.c1 + c - 1);
    }
    let m = matrix(ctx, src);
    let (r, c) = (r as usize, c as usize);
    if r == 0 && c == 0 {
        return Ok(Value::Arr(m));
    }
    if r == 0 {
        return Ok(Value::arr(Matrix {
            rows: m.rows,
            cols: 1,
            cells: (0..m.rows).map(|i| m.get(i, c - 1).clone()).collect(),
        }));
    }
    if c == 0 {
        if dc == 1 {
            return Ok(m.get(r - 1, 0).clone());
        }
        return Ok(Value::arr(Matrix { rows: 1, cols: m.cols, cells: m.row(r - 1).to_vec() }));
    }
    Ok(m.get(r - 1, c - 1).clone())
}

/// v0 `FH.lookupEq`.
fn lookup_eq(needle: &Value, v: &Value) -> bool {
    if matches!(v, Value::Blank) {
        return false;
    }
    if let (Value::Text(a), Value::Text(b)) = (needle, v) {
        return js_lower(a) == js_lower(b);
    }
    if std::mem::discriminant(needle) != std::mem::discriminant(v) {
        return false;
    }
    compare(needle, v).is_eq()
}

/// v0 `FH.approxAsc`: largest value <= needle in an ascending vector (binary search with type probing).
fn approx_asc(vec: &[Value], needle: &Value) -> Option<usize> {
    let (mut lo, mut hi, mut ans): (i64, i64, i64) = (0, vec.len() as i64 - 1, -1);
    let t = needle.type_rank();
    while lo <= hi {
        let mid = (lo + hi) >> 1;
        let mut m = mid;
        while m <= hi && (matches!(vec[m as usize], Value::Blank) || vec[m as usize].type_rank() != t) {
            m += 1;
        }
        if m > hi {
            hi = mid - 1;
            continue;
        }
        if compare(&vec[m as usize], needle).is_le() {
            ans = m;
            lo = m + 1;
        } else {
            hi = mid - 1;
        }
    }
    usize::try_from(ans).ok()
}

/// v0 `FH.matchIndex`.
pub(crate) fn match_index(vec: &[Value], needle: &Value, kind: i8) -> Option<usize> {
    if kind == 0 {
        if let Value::Text(s) = needle {
            if has_wildcard(s) {
                let re = wildcard_regex(s);
                return vec.iter().position(|v| matches!(v, Value::Text(t) if re.is_match(t)));
            }
        }
        return vec.iter().position(|v| lookup_eq(needle, v));
    }
    if kind > 0 {
        return approx_asc(vec, needle);
    }
    // descending: smallest value >= needle
    let mut ans = None;
    for (i, v) in vec.iter().enumerate() {
        if matches!(v, Value::Blank) || v.type_rank() != needle.type_rank() {
            continue;
        }
        if compare(v, needle).is_ge() {
            ans = Some(i);
        } else {
            break;
        }
    }
    ans
}

fn sign_of(x: f64) -> i8 {
    if x > 0.0 {
        1
    } else if x < 0.0 {
        -1
    } else {
        0
    }
}

fn match_fn(a: &[Value], ctx: &Ctx) -> R {
    let needle = scalar(ctx, &a[0])?;
    let kind = if a.len() > 2 {
        if matches!(a[2], Value::Missing) {
            0
        } else {
            sign_of(num(ctx, a.get(2), None)?)
        }
    } else {
        1
    };
    let (r, c) = dims(&a[1]);
    if r > 1 && c > 1 {
        return Err(ErrCode::NA);
    }
    let vec = flatten(ctx, &a[1]);
    let needle = if matches!(needle, Value::Blank) { Value::Num(0.0) } else { needle };
    let i = match_index(&vec, &needle, kind).ok_or(ErrCode::NA)?;
    #[allow(clippy::cast_precision_loss)]
    Ok(Value::Num(i as f64 + 1.0))
}

fn vhlookup(a: &[Value], ctx: &Ctx, vertical: bool) -> R {
    let needle = scalar(ctx, &a[0])?;
    let table = &a[1];
    if let Value::Err(e) = table {
        return Err(*e);
    }
    let idx = int(ctx, a.get(2), None)?;
    let approx = if a.len() > 3 {
        if matches!(a[3], Value::Missing) {
            false
        } else {
            boolean(ctx, a.get(3), None)?
        }
    } else {
        true
    };
    let (dr, dc) = dims(table);
    if idx < 1.0 {
        return Err(ErrCode::Value);
    }
    #[allow(clippy::cast_precision_loss)]
    if idx > (if vertical { dc } else { dr }) as f64 {
        return Err(ErrCode::Ref);
    }
    // idx is within the table
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let idx = idx as u32;
    let vec: Vec<Value> = if let Value::Ref(t) = table {
        let sub = if vertical {
            RefV { sheet: t.sheet, r1: t.r1, c1: t.c1, r2: t.r2, c2: t.c1 }
        } else {
            RefV { sheet: t.sheet, r1: t.r1, c1: t.c1, r2: t.r1, c2: t.c2 }
        };
        flatten(ctx, &Value::Ref(sub))
    } else {
        let m = matrix(ctx, table);
        if vertical {
            (0..m.rows).map(|i| m.get(i, 0).clone()).collect()
        } else {
            m.row(0).to_vec()
        }
    };
    let needle = if matches!(needle, Value::Blank) { Value::Num(0.0) } else { needle };
    let i = match_index(&vec, &needle, i8::from(approx)).ok_or(ErrCode::NA)?;
    if let Value::Ref(t) = table {
        let i = u32::try_from(i).unwrap_or(0);
        return Ok(if vertical {
            ctx.host.cell_value(t.sheet, t.r1 + i, t.c1 + idx - 1)
        } else {
            ctx.host.cell_value(t.sheet, t.r1 + idx - 1, t.c1 + i)
        });
    }
    let m = matrix(ctx, table);
    let k = idx as usize - 1;
    Ok(if vertical { m.get(i, k).clone() } else { m.get(k, i).clone() })
}
fn vlookup(a: &[Value], c: &Ctx) -> R {
    vhlookup(a, c, true)
}
fn hlookup(a: &[Value], c: &Ctx) -> R {
    vhlookup(a, c, false)
}

pub(super) fn register(m: &mut Reg) {
    use FnKind::{Lazy, Plain, Scalar};
    let s = |f| Scalar(f, &[]);
    for (name, min, max, kind) in [
        ("SUM", 1, None, Plain(sum)),
        ("PRODUCT", 1, None, Plain(product)),
        ("AVERAGE", 1, None, Plain(average)),
        ("MIN", 1, None, Plain(min)),
        ("MAX", 1, None, Plain(max)),
        ("COUNT", 1, None, Plain(count)),
        ("COUNTA", 1, None, Plain(counta)),
        ("COUNTBLANK", 1, Some(1), Plain(countblank)),
        ("ABS", 1, Some(1), s(abs)),
        ("SIGN", 1, Some(1), s(sign)),
        ("INT", 1, Some(1), s(int_fn)),
        ("TRUNC", 1, Some(2), s(trunc)),
        ("ROUND", 2, Some(2), s(round)),
        ("ROUNDUP", 2, Some(2), s(roundup)),
        ("ROUNDDOWN", 2, Some(2), s(rounddown)),
        ("MOD", 2, Some(2), s(modulo)),
        ("POWER", 2, Some(2), s(power_fn)),
        ("SQRT", 1, Some(1), s(sqrt)),
        ("PI", 0, Some(0), Plain(pi)),
        ("SUMPRODUCT", 1, None, Plain(sumproduct)),
        ("SUMIF", 2, Some(3), Plain(sumif)),
        ("COUNTIF", 2, Some(2), Plain(countif)),
        ("AVERAGEIF", 2, Some(3), Plain(averageif)),
        ("SUMIFS", 3, None, Plain(sumifs)),
        ("AVERAGEIFS", 3, None, Plain(averageifs)),
        ("MAXIFS", 3, None, Plain(maxifs)),
        ("MINIFS", 3, None, Plain(minifs)),
        ("COUNTIFS", 2, None, Plain(countifs)),
        ("IF", 0, None, Lazy(if_fn)),
        ("IFS", 0, None, Lazy(ifs)),
        ("IFERROR", 0, None, Lazy(iferror)),
        ("IFNA", 0, None, Lazy(ifna)),
        ("AND", 1, None, Plain(and)),
        ("OR", 1, None, Plain(or)),
        ("XOR", 1, None, Plain(xor)),
        ("NOT", 1, Some(1), s(not)),
        ("TRUE", 0, Some(0), Plain(true_fn)),
        ("FALSE", 0, Some(0), Plain(false_fn)),
        ("SWITCH", 0, None, Lazy(switch)),
        ("CHOOSE", 0, None, Lazy(choose)),
        ("LET", 0, None, Lazy(let_fn)),
        ("ISBLANK", 1, Some(1), s(isblank)),
        ("ISNUMBER", 1, Some(1), s(isnumber)),
        ("ISTEXT", 1, Some(1), s(istext)),
        ("ISNONTEXT", 1, Some(1), s(isnontext)),
        ("ISLOGICAL", 1, Some(1), s(islogical)),
        ("ISERROR", 1, Some(1), s(iserror)),
        ("ISERR", 1, Some(1), s(iserr)),
        ("ISNA", 1, Some(1), s(isna)),
        ("ISEVEN", 1, Some(1), s(iseven)),
        ("ISODD", 1, Some(1), s(isodd)),
        ("ISREF", 1, Some(1), Plain(isref)),
        ("NA", 0, Some(0), Plain(na)),
        ("ERROR.TYPE", 1, Some(1), Plain(error_type)),
        ("TYPE", 1, Some(1), Plain(type_fn)),
        ("N", 1, Some(1), Plain(n_fn)),
        ("ROW", 0, Some(1), Plain(row)),
        ("COLUMN", 0, Some(1), Plain(column)),
        ("ROWS", 1, Some(1), Plain(rows)),
        ("COLUMNS", 1, Some(1), Plain(columns)),
        ("INDEX", 2, Some(4), Plain(index)),
        ("MATCH", 2, Some(3), Scalar(match_fn, &[1])),
        ("VLOOKUP", 3, Some(4), Scalar(vlookup, &[1])),
        ("HLOOKUP", 3, Some(4), Scalar(hlookup, &[1])),
    ] {
        def(m, name, min, max, kind);
    }
}
