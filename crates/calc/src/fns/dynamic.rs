// SPDX-License-Identifier: MIT OR Apache-2.0
//! Dynamic-array functions (v0 `functions/dynamic.js`): FILTER, SORT, SORTBY, UNIQUE, SEQUENCE, RANDARRAY,
//! TAKE, DROP, CHOOSEROWS, CHOOSECOLS, VSTACK, HSTACK, TOCOL, TOROW, WRAPROWS, WRAPCOLS, EXPAND; and LAMBDA
//! with its helpers MAP, REDUCE, SCAN, BYROW, BYCOL, MAKEARRAY, ISOMITTED.

#![allow(
    clippy::unnecessary_wraps,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_precision_loss,
    clippy::float_cmp,
    clippy::needless_pass_by_value
)]

use std::cmp::Ordering;
use std::collections::HashMap;
use std::sync::Arc;

use formula::refs::{MAX_COLS, MAX_ROWS};
use formula::Node;
use numfmt::jsnum::{js_string, round15};

use super::math::random;
use super::{boolean, dims, flatten, matrix, num, scalar_or_value, FnDef, FnKind};
use crate::eval::Ctx;
use crate::value::{js_lower, sort_compare, ErrCode, Lambda, Matrix, RefV, Value, R};

type Reg = HashMap<&'static str, FnDef>;

fn given(a: &[Value], i: usize) -> bool {
    i < a.len() && !matches!(a[i], Value::Missing)
}
fn no_err(v: &Value) -> R<&Value> {
    match v {
        Value::Err(e) => Err(*e),
        other => Ok(other),
    }
}
/// The rows of a value (errors stop it).
fn mat(c: &Ctx, v: &Value) -> R<Vec<Vec<Value>>> {
    no_err(v)?;
    let m = matrix(c, v);
    Ok((0..m.rows).map(|i| m.row(i).to_vec()).collect())
}
fn arr(rows: Vec<Vec<Value>>) -> R {
    Ok(Value::arr(Matrix::from_rows(rows)))
}
fn opt_int(c: &Ctx, a: &[Value], i: usize, dflt: f64) -> R<f64> {
    if given(a, i) {
        Ok(num(c, a.get(i), None)?.trunc())
    } else {
        Ok(dflt)
    }
}
fn non_empty(m: Vec<Vec<Value>>) -> R {
    if m.is_empty() || m[0].is_empty() {
        return Err(ErrCode::Calc);
    }
    arr(m)
}
fn transpose(m: &[Vec<Value>]) -> Vec<Vec<Value>> {
    (0..m[0].len()).map(|j| m.iter().map(|r| r[j].clone()).collect()).collect()
}
fn truthy(v: &Value) -> R<bool> {
    match v {
        Value::Err(e) => Err(*e),
        Value::Bool(b) => Ok(*b),
        Value::Num(x) => Ok(*x != 0.0),
        Value::Blank | Value::Missing => Ok(false),
        _ => Err(ErrCode::Value),
    }
}
fn to_int(c: &Ctx, v: &Value) -> R<f64> {
    Ok(c.num(v)?.trunc())
}

// ----- FILTER / SORT / SORTBY / UNIQUE -----

fn filter(a: &[Value], c: &Ctx) -> R {
    let m = mat(c, &a[0])?;
    let inc = mat(c, &a[1])?;
    let (rows, cols, ir, ic) = (m.len(), m[0].len(), inc.len(), inc[0].len());
    let out: Vec<Vec<Value>> = if ic == 1 && ir == rows {
        let mut out = Vec::new();
        for (i, row) in m.into_iter().enumerate() {
            if truthy(&inc[i][0])? {
                out.push(row);
            }
        }
        out
    } else if ir == 1 && ic == cols {
        let keep: Vec<bool> = inc[0].iter().map(truthy).collect::<R<_>>()?;
        let out: Vec<Vec<Value>> = m
            .into_iter()
            .map(|row| row.into_iter().enumerate().filter(|(j, _)| keep[*j]).map(|(_, x)| x).collect())
            .collect();
        if out[0].is_empty() {
            Vec::new()
        } else {
            out
        }
    } else {
        return Err(ErrCode::Value);
    };
    if out.is_empty() {
        if given(a, 2) {
            return Ok(a[2].clone());
        }
        return Err(ErrCode::Calc);
    }
    arr(out)
}

fn cmp_vals(x: &Value, y: &Value, order: f64) -> Ordering {
    let o = sort_compare(x, y);
    if order < 0.0 {
        o.reverse()
    } else {
        o
    }
}
fn vec_arg(c: &Ctx, v: &Value) -> R<Vec<Value>> {
    no_err(v)?;
    Ok(if matches!(v, Value::Ref(_) | Value::Arr(_)) { flatten(c, v) } else { vec![v.clone()] })
}
fn sort(a: &[Value], c: &Ctx) -> R {
    let mut m = mat(c, &a[0])?;
    let by_col = if given(a, 3) { boolean(c, a.get(3), None)? } else { false };
    if by_col {
        m = transpose(&m);
    }
    let cols = m[0].len() as f64;
    let idx: Vec<f64> =
        if given(a, 1) { vec_arg(c, &a[1])?.iter().map(|x| to_int(c, x)).collect::<R<_>>()? } else { vec![1.0] };
    let mut ord: Vec<f64> =
        if given(a, 2) { vec_arg(c, &a[2])?.iter().map(|x| to_int(c, x)).collect::<R<_>>()? } else { vec![1.0] };
    if idx.iter().any(|&i| i < 1.0 || i > cols) || ord.iter().any(|&o| o != 1.0 && o != -1.0) {
        return Err(ErrCode::Value);
    }
    if ord.len() == 1 && idx.len() > 1 {
        ord = vec![ord[0]; idx.len()];
    }
    if ord.len() != idx.len() {
        return Err(ErrCode::Value);
    }
    m.sort_by(|r1, r2| {
        for (k, &i) in idx.iter().enumerate() {
            let o = cmp_vals(&r1[i as usize - 1], &r2[i as usize - 1], ord[k]);
            if o != Ordering::Equal {
                return o;
            }
        }
        Ordering::Equal
    });
    arr(if by_col { transpose(&m) } else { m })
}

fn sortby(a: &[Value], c: &Ctx) -> R {
    let m = mat(c, &a[0])?;
    let (rows, cols) = (m.len(), m[0].len());
    let mut keys: Vec<(Vec<Value>, f64)> = Vec::new();
    let mut by_col: Option<bool> = None;
    let mut i = 1;
    while i < a.len() {
        let bm = mat(c, &a[i])?;
        let (dr, dc) = (bm.len(), bm[0].len());
        let col = if dc == 1 && dr == rows && rows > 1 {
            false
        } else if dr == 1 && dc == cols && cols > 1 {
            true
        } else if dr == 1 && dc == 1 && rows == 1 {
            false
        } else {
            return Err(ErrCode::Value);
        };
        if by_col.is_some_and(|b| b != col) {
            return Err(ErrCode::Value);
        }
        by_col = Some(col);
        let order = if i + 1 < a.len() && !matches!(a[i + 1], Value::Missing) {
            num(c, a.get(i + 1), None)?.trunc()
        } else {
            1.0
        };
        if order != 1.0 && order != -1.0 {
            return Err(ErrCode::Value);
        }
        keys.push((bm.into_iter().flatten().collect(), order));
        i += 2;
    }
    let by_col = by_col.unwrap_or(false);
    let mut perm: Vec<usize> = (0..if by_col { cols } else { rows }).collect();
    perm.sort_by(|&p, &q| {
        for (vals, order) in &keys {
            let blank = Value::Blank;
            let o = cmp_vals(vals.get(p).unwrap_or(&blank), vals.get(q).unwrap_or(&blank), *order);
            if o != Ordering::Equal {
                return o;
            }
        }
        Ordering::Equal
    });
    if by_col {
        return arr(m.iter().map(|row| perm.iter().map(|&j| row[j].clone()).collect()).collect());
    }
    arr(perm.iter().map(|&i| m[i].clone()).collect())
}

/// v0 `valueKey`: the text UNIQUE compares rows by.
fn value_key(v: &Value) -> String {
    match v {
        Value::Blank | Value::Missing => "e".into(),
        Value::Num(x) => format!("n{}", js_string(round15(*x))),
        Value::Text(s) => format!("s{}", js_lower(s)),
        Value::Bool(b) => format!("b{b}"),
        Value::Err(e) => format!("x{}", e.text()),
        _ => "o".into(),
    }
}
fn unique(a: &[Value], c: &Ctx) -> R {
    let mut m = mat(c, &a[0])?;
    let by_col = if given(a, 1) { boolean(c, a.get(1), None)? } else { false };
    let once = if given(a, 2) { boolean(c, a.get(2), None)? } else { false };
    if by_col {
        m = transpose(&m);
    }
    let mut counts: HashMap<String, usize> = HashMap::new();
    let mut first: Vec<(String, Vec<Value>)> = Vec::new();
    for row in m {
        let k = row.iter().map(value_key).collect::<Vec<_>>().join("\u{1}");
        let e = counts.entry(k.clone()).or_insert(0);
        if *e == 0 {
            first.push((k, row));
        }
        *e += 1;
    }
    let out: Vec<Vec<Value>> =
        first.into_iter().filter(|(k, _)| !once || counts.get(k) == Some(&1)).map(|(_, r)| r).collect();
    if out.is_empty() {
        return Err(ErrCode::Calc);
    }
    arr(if by_col { transpose(&out) } else { out })
}

// ----- generators -----

fn size_arg(c: &Ctx, a: &[Value], i: usize) -> R<f64> {
    let n = opt_int(c, a, i, 1.0)?;
    if n < 0.0 {
        return Err(ErrCode::Value);
    }
    if n == 0.0 {
        return Err(ErrCode::Calc);
    }
    Ok(n)
}
fn check_size(rows: f64, cols: f64) -> R<()> {
    if rows > f64::from(MAX_ROWS) || cols > f64::from(MAX_COLS) {
        return Err(ErrCode::Value);
    }
    if rows * cols > 5_000_000.0 {
        return Err(ErrCode::Num);
    }
    Ok(())
}
fn sequence(a: &[Value], c: &Ctx) -> R {
    let (rows, cols) = (size_arg(c, a, 0)?, size_arg(c, a, 1)?);
    let start = if given(a, 2) { num(c, a.get(2), None)? } else { 1.0 };
    let step = if given(a, 3) { num(c, a.get(3), None)? } else { 1.0 };
    check_size(rows, cols)?;
    let (rows, cols) = (rows as usize, cols as usize);
    let cells = (0..rows * cols).map(|k| Value::Num(start + k as f64 * step)).collect();
    Ok(Value::arr(Matrix { rows, cols, cells }))
}
fn randarray(a: &[Value], c: &Ctx) -> R {
    let (rows, cols) = (size_arg(c, a, 0)?, size_arg(c, a, 1)?);
    let lo = if given(a, 2) { num(c, a.get(2), None)? } else { 0.0 };
    let hi = if given(a, 3) { num(c, a.get(3), None)? } else { 1.0 };
    let integer = if given(a, 4) { boolean(c, a.get(4), None)? } else { false };
    if lo > hi {
        return Err(ErrCode::Value);
    }
    if integer && (lo != lo.trunc() || hi != hi.trunc()) {
        return Err(ErrCode::Value);
    }
    check_size(rows, cols)?;
    let (rows, cols) = (rows as usize, cols as usize);
    let cells = (0..rows * cols)
        .map(|_| {
            Value::Num(if integer { lo + (random() * (hi - lo + 1.0)).floor() } else { lo + random() * (hi - lo) })
        })
        .collect();
    Ok(Value::arr(Matrix { rows, cols, cells }))
}

// ----- reshaping -----

/// The [from, to) slice TAKE keeps of `len` items for a count `k` (negative counts from the end).
fn take_count(k: f64, len: usize) -> (usize, usize) {
    if k >= 0.0 {
        (0, k.min(len as f64) as usize)
    } else {
        ((len as f64 + k).max(0.0) as usize, len)
    }
}
fn take(a: &[Value], c: &Ctx) -> R {
    let mut m = mat(c, &a[0])?;
    if given(a, 1) {
        let k = num(c, a.get(1), None)?.trunc();
        if k == 0.0 {
            return Err(ErrCode::Calc);
        }
        let (from, to) = take_count(k, m.len());
        m = m[from..to].to_vec();
    }
    if given(a, 2) {
        let k = num(c, a.get(2), None)?.trunc();
        if k == 0.0 {
            return Err(ErrCode::Calc);
        }
        let (from, to) = take_count(k, m[0].len());
        m = m.into_iter().map(|row| row[from..to].to_vec()).collect();
    }
    non_empty(m)
}
fn drop_fn(a: &[Value], c: &Ctx) -> R {
    let mut m = mat(c, &a[0])?;
    if given(a, 1) {
        let k = num(c, a.get(1), None)?.trunc();
        let len = m.len() as f64;
        if k.abs() >= len && k != 0.0 {
            return Err(ErrCode::Calc);
        }
        m = if k >= 0.0 { m[k as usize..].to_vec() } else { m[..(len + k) as usize].to_vec() };
    }
    if given(a, 2) {
        let k = num(c, a.get(2), None)?.trunc();
        let cols = m[0].len() as f64;
        if k.abs() >= cols && k != 0.0 {
            return Err(ErrCode::Calc);
        }
        m = m
            .into_iter()
            .map(|row| if k >= 0.0 { row[k as usize..].to_vec() } else { row[..(cols + k) as usize].to_vec() })
            .collect();
    }
    non_empty(m)
}

fn pick_indexes(c: &Ctx, args: &[Value], len: usize) -> R<Vec<usize>> {
    let mut out = Vec::new();
    for v in args {
        let v = if matches!(v, Value::Missing) { Value::Blank } else { v.clone() };
        for x in vec_arg(c, &v)? {
            if let Value::Err(e) = x {
                return Err(e);
            }
            let i = to_int(c, &x)?;
            if i == 0.0 || i.abs() > len as f64 {
                return Err(ErrCode::Value);
            }
            out.push(if i > 0.0 { i as usize - 1 } else { (len as f64 + i) as usize });
        }
    }
    Ok(out)
}
fn chooserows(a: &[Value], c: &Ctx) -> R {
    let m = mat(c, &a[0])?;
    let idx = pick_indexes(c, &a[1..], m.len())?;
    arr(idx.iter().map(|&i| m[i].clone()).collect())
}
fn choosecols(a: &[Value], c: &Ctx) -> R {
    let m = mat(c, &a[0])?;
    let idx = pick_indexes(c, &a[1..], m[0].len())?;
    arr(m.iter().map(|row| idx.iter().map(|&j| row[j].clone()).collect()).collect())
}
fn vstack(a: &[Value], c: &Ctx) -> R {
    let ms: Vec<Vec<Vec<Value>>> = a.iter().map(|v| mat(c, v)).collect::<R<_>>()?;
    let w = ms.iter().map(|m| m[0].len()).max().unwrap_or(0);
    let mut out = Vec::new();
    for m in ms {
        for mut row in m {
            row.resize(w, Value::Err(ErrCode::NA));
            out.push(row);
        }
    }
    arr(out)
}
fn hstack(a: &[Value], c: &Ctx) -> R {
    let ms: Vec<Vec<Vec<Value>>> = a.iter().map(|v| mat(c, v)).collect::<R<_>>()?;
    let h = ms.iter().map(Vec::len).max().unwrap_or(0);
    let out = (0..h)
        .map(|i| {
            let mut row = Vec::new();
            for m in &ms {
                if i < m.len() {
                    row.extend(m[i].iter().cloned());
                } else {
                    row.extend(std::iter::repeat_n(Value::Err(ErrCode::NA), m[0].len()));
                }
            }
            row
        })
        .collect();
    arr(out)
}

fn flat_list(a: &[Value], c: &Ctx) -> R<Vec<Value>> {
    let m = mat(c, &a[0])?;
    let ignore = opt_int(c, a, 1, 0.0)?;
    let by_col = if given(a, 2) { boolean(c, a.get(2), None)? } else { false };
    if !(0.0..=3.0).contains(&ignore) {
        return Err(ErrCode::Value);
    }
    let ignore = ignore as u8;
    let src = if by_col { transpose(&m) } else { m };
    let out: Vec<Value> = src
        .into_iter()
        .flatten()
        .filter(|v| {
            !((ignore & 1 != 0 && matches!(v, Value::Blank | Value::Missing))
                || (ignore & 2 != 0 && matches!(v, Value::Err(_))))
        })
        .collect();
    if out.is_empty() {
        return Err(ErrCode::Calc);
    }
    Ok(out)
}
fn tocol(a: &[Value], c: &Ctx) -> R {
    arr(flat_list(a, c)?.into_iter().map(|v| vec![v]).collect())
}
fn torow(a: &[Value], c: &Ctx) -> R {
    arr(vec![flat_list(a, c)?])
}

fn wrap(a: &[Value], c: &Ctx, by_rows: bool) -> R {
    let v = no_err(&a[0])?;
    let (dr, dc) = dims(v);
    if dr > 1 && dc > 1 {
        return Err(ErrCode::Value);
    }
    let vec = flatten(c, v);
    let k = num(c, a.get(1), None)?.trunc();
    if k < 1.0 {
        return Err(ErrCode::Num);
    }
    // the result's size is checked like SEQUENCE's (a huge count would otherwise pad without end)
    let groups_n = (vec.len() as f64 / k).ceil();
    if by_rows {
        check_size(groups_n, k)?;
    } else {
        check_size(k, groups_n)?;
    }
    let pad = if given(a, 2) { scalar_or_value(c, &a[2]) } else { Value::Err(ErrCode::NA) };
    let k = k as usize;
    let groups: Vec<Vec<Value>> = vec
        .chunks(k)
        .map(|g| {
            let mut g = g.to_vec();
            g.resize(k, pad.clone());
            g
        })
        .collect();
    arr(if by_rows { groups } else { transpose(&groups) })
}
fn wraprows(a: &[Value], c: &Ctx) -> R {
    wrap(a, c, true)
}
fn wrapcols(a: &[Value], c: &Ctx) -> R {
    wrap(a, c, false)
}
fn expand(a: &[Value], c: &Ctx) -> R {
    let m = mat(c, &a[0])?;
    let (rows, cols) = (m.len() as f64, m[0].len() as f64);
    let r = if given(a, 1) { num(c, a.get(1), None)?.trunc() } else { rows };
    let cc = if given(a, 2) { num(c, a.get(2), None)?.trunc() } else { cols };
    if r < rows || cc < cols {
        return Err(ErrCode::Value);
    }
    check_size(r, cc)?;
    let pad = if given(a, 3) { scalar_or_value(c, &a[3]) } else { Value::Err(ErrCode::NA) };
    let mut out = vec![vec![pad; cc as usize]; r as usize];
    for (i, row) in m.into_iter().enumerate() {
        for (j, x) in row.into_iter().enumerate() {
            out[i][j] = x;
        }
    }
    arr(out)
}

// ----- LAMBDA and its helpers -----

fn lambda(nodes: &[Node], c: &Ctx) -> R {
    if nodes.is_empty() || nodes.len() > 254 {
        return Ok(Value::Err(ErrCode::Value));
    }
    let mut params: Vec<String> = Vec::new();
    for n in &nodes[..nodes.len() - 1] {
        let Node::Name(name, None) = n else { return Ok(Value::Err(ErrCode::Value)) };
        let up = name.to_uppercase();
        if params.contains(&up) {
            return Ok(Value::Err(ErrCode::Value));
        }
        params.push(up);
    }
    Ok(Value::Lambda(Arc::new(Lambda {
        params,
        body: Arc::new(nodes[nodes.len() - 1].clone()),
        vars: c.vars.clone(),
        sheet: c.sheet,
        row: c.row,
        col: c.col,
    })))
}
fn lambda_arg(v: &Value, n_params: usize) -> R<Arc<Lambda>> {
    match v {
        Value::Lambda(l) if l.params.len() == n_params => Ok(Arc::clone(l)),
        Value::Err(e) => Err(*e),
        _ => Err(ErrCode::Value),
    }
}
/// A lambda result as one element of MAP/SCAN/BYROW/... (nested arrays are `#CALC!`).
fn element_value(c: &Ctx, v: Value) -> Value {
    let v = match v {
        Value::Ref(r) if !r.is_cell() => return Value::Err(ErrCode::Calc),
        Value::Ref(r) => c.host.cell_value(r.sheet, r.r1, r.c1),
        Value::Arr(m) if !(m.rows == 1 && m.cols == 1) => return Value::Err(ErrCode::Calc),
        Value::Arr(m) => m.cells[0].clone(),
        other => other,
    };
    match v {
        Value::Missing => Value::Blank,
        Value::Lambda(_) => Value::Err(ErrCode::Calc),
        other => other,
    }
}
/// Element access for MAP/REDUCE/SCAN: references give one-cell references, arrays give values.
enum Source {
    Ref { r: RefV, rows: usize, cols: usize },
    Arr(Arc<Matrix>),
}
impl Source {
    fn new(c: &Ctx, v: &Value) -> R<Self> {
        no_err(v)?;
        if let Value::Ref(r) = v {
            // trimmed to the used area for whole-column references
            let m = matrix(c, v);
            return Ok(Self::Ref { r: *r, rows: m.rows, cols: m.cols });
        }
        Ok(Self::Arr(matrix(c, v)))
    }
    fn dims(&self) -> (usize, usize) {
        match self {
            Self::Ref { rows, cols, .. } => (*rows, *cols),
            Self::Arr(m) => (m.rows, m.cols),
        }
    }
    fn at(&self, i: usize, j: usize) -> Value {
        match self {
            Self::Ref { r, .. } => {
                let (row, col) = (r.r1 + i as u32, r.c1 + j as u32);
                Value::Ref(RefV { sheet: r.sheet, r1: row, c1: col, r2: row, c2: col })
            }
            Self::Arr(m) => m.get(i, j).clone(),
        }
    }
    fn row(&self, i: usize) -> Value {
        match self {
            Self::Ref { r, cols, .. } => {
                let row = r.r1 + i as u32;
                Value::Ref(RefV { sheet: r.sheet, r1: row, c1: r.c1, r2: row, c2: r.c1 + *cols as u32 - 1 })
            }
            Self::Arr(m) => Value::arr(Matrix { rows: 1, cols: m.cols, cells: m.row(i).to_vec() }),
        }
    }
    fn col(&self, j: usize) -> Value {
        match self {
            Self::Ref { r, rows, .. } => {
                let col = r.c1 + j as u32;
                Value::Ref(RefV { sheet: r.sheet, r1: r.r1, c1: col, r2: r.r1 + *rows as u32 - 1, c2: col })
            }
            Self::Arr(m) => {
                Value::arr(Matrix { rows: m.rows, cols: 1, cells: (0..m.rows).map(|i| m.get(i, j).clone()).collect() })
            }
        }
    }
}

fn map_fn(a: &[Value], c: &Ctx) -> R {
    if a.len() < 2 {
        return Err(ErrCode::Value);
    }
    let lam = lambda_arg(&a[a.len() - 1], a.len() - 1)?;
    let srcs: Vec<Source> = a[..a.len() - 1].iter().map(|v| Source::new(c, v)).collect::<R<_>>()?;
    let rows = srcs.iter().map(|s| s.dims().0).max().unwrap_or(0);
    let cols = srcs.iter().map(|s| s.dims().1).max().unwrap_or(0);
    let mut cells = Vec::with_capacity(rows * cols);
    for i in 0..rows {
        for j in 0..cols {
            let args: Vec<Value> = srcs
                .iter()
                .map(|s| {
                    let (sr, sc) = s.dims();
                    if sr == 1 && sc == 1 {
                        s.at(0, 0)
                    } else if i >= sr || j >= sc {
                        Value::Err(ErrCode::NA)
                    } else {
                        s.at(i, j)
                    }
                })
                .collect();
            cells.push(element_value(c, c.call_lambda(&lam, &args)));
        }
    }
    Ok(Value::arr(Matrix { rows, cols, cells }))
}
fn initial(v: &Value) -> Value {
    if matches!(v, Value::Missing) {
        Value::Blank
    } else {
        v.clone()
    }
}
fn reduce(a: &[Value], c: &Ctx) -> R {
    let lam = lambda_arg(&a[2], 2)?;
    let s = Source::new(c, &a[1])?;
    let mut acc = initial(&a[0]);
    let (rows, cols) = s.dims();
    for i in 0..rows {
        for j in 0..cols {
            acc = c.call_lambda(&lam, &[acc, s.at(i, j)]);
        }
    }
    Ok(if matches!(acc, Value::Missing) { Value::Blank } else { acc })
}
fn scan(a: &[Value], c: &Ctx) -> R {
    let lam = lambda_arg(&a[2], 2)?;
    let s = Source::new(c, &a[1])?;
    let mut acc = initial(&a[0]);
    let (rows, cols) = s.dims();
    let mut cells = Vec::with_capacity(rows * cols);
    for i in 0..rows {
        for j in 0..cols {
            acc = element_value(c, c.call_lambda(&lam, &[acc, s.at(i, j)]));
            cells.push(acc.clone());
        }
    }
    Ok(Value::arr(Matrix { rows, cols, cells }))
}
fn byrow(a: &[Value], c: &Ctx) -> R {
    let lam = lambda_arg(&a[1], 1)?;
    let s = Source::new(c, &a[0])?;
    let rows = s.dims().0;
    let cells = (0..rows).map(|i| element_value(c, c.call_lambda(&lam, &[s.row(i)]))).collect();
    Ok(Value::arr(Matrix { rows, cols: 1, cells }))
}
fn bycol(a: &[Value], c: &Ctx) -> R {
    let lam = lambda_arg(&a[1], 1)?;
    let s = Source::new(c, &a[0])?;
    let cols = s.dims().1;
    let cells = (0..cols).map(|j| element_value(c, c.call_lambda(&lam, &[s.col(j)]))).collect();
    Ok(Value::arr(Matrix { rows: 1, cols, cells }))
}
fn makearray(a: &[Value], c: &Ctx) -> R {
    let rows = num(c, a.first(), None)?.trunc();
    let cols = num(c, a.get(1), None)?.trunc();
    let lam = lambda_arg(&a[2], 2)?;
    if rows < 1.0 || cols < 1.0 {
        return Err(ErrCode::Value);
    }
    check_size(rows, cols)?;
    let (rows, cols) = (rows as usize, cols as usize);
    let mut cells = Vec::with_capacity(rows * cols);
    for i in 0..rows {
        for j in 0..cols {
            let args = [Value::Num(i as f64 + 1.0), Value::Num(j as f64 + 1.0)];
            cells.push(element_value(c, c.call_lambda(&lam, &args)));
        }
    }
    Ok(Value::arr(Matrix { rows, cols, cells }))
}
fn isomitted(a: &[Value], _: &Ctx) -> R {
    Ok(Value::Bool(matches!(a[0], Value::Missing)))
}

pub(super) fn register(m: &mut Reg) {
    use FnKind::{Lazy, Plain};
    for (name, min, max, kind) in [
        ("FILTER", 2, Some(3), Plain(filter)),
        ("SORT", 1, Some(4), Plain(sort)),
        ("SORTBY", 2, None, Plain(sortby)),
        ("UNIQUE", 1, Some(3), Plain(unique)),
        ("SEQUENCE", 1, Some(4), Plain(sequence)),
        ("RANDARRAY", 0, Some(5), Plain(randarray)),
        ("TAKE", 2, Some(3), Plain(take)),
        ("DROP", 2, Some(3), Plain(drop_fn)),
        ("CHOOSEROWS", 2, None, Plain(chooserows)),
        ("CHOOSECOLS", 2, None, Plain(choosecols)),
        ("VSTACK", 1, None, Plain(vstack)),
        ("HSTACK", 1, None, Plain(hstack)),
        ("TOCOL", 1, Some(3), Plain(tocol)),
        ("TOROW", 1, Some(3), Plain(torow)),
        ("WRAPROWS", 2, Some(3), Plain(wraprows)),
        ("WRAPCOLS", 2, Some(3), Plain(wrapcols)),
        ("EXPAND", 2, Some(4), Plain(expand)),
        ("LAMBDA", 0, None, Lazy(lambda)),
        ("MAP", 2, None, Plain(map_fn)),
        ("REDUCE", 3, Some(3), Plain(reduce)),
        ("SCAN", 3, Some(3), Plain(scan)),
        ("BYROW", 2, Some(2), Plain(byrow)),
        ("BYCOL", 2, Some(2), Plain(bycol)),
        ("MAKEARRAY", 3, Some(3), Plain(makearray)),
        ("ISOMITTED", 1, Some(1), Plain(isomitted)),
    ] {
        super::def(m, name, min, max, kind);
    }
}
