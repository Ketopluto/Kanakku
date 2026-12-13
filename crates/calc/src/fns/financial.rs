// SPDX-License-Identifier: WTFPL
//! Financial functions (v0 `functions/financial.js`): time value of money, cash-flow analysis,
//! depreciation, fractional prices and securities (bonds and T-bills).
//!
//! Like v0, functions not wrapped in a finiteness check return their raw result; the evaluator turns a
//! non-finite cell result into `#NUM!`.

#![allow(
    clippy::unnecessary_wraps,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_precision_loss,
    clippy::float_cmp,
    clippy::many_single_char_names,
    clippy::too_many_arguments,
    clippy::similar_names,
    // v0's (l + r) / 2 rounds differently from midpoint; NaN-aware comparisons mirror the JavaScript
    clippy::manual_midpoint,
    clippy::neg_cmp_op_on_partial_ord
)]

use numfmt::dates::days_in_month;
use numfmt::format::serial_to_date;
use numfmt::jsnum::{js_round, round15};

use super::date::ymd as date_to_serial;
use super::{boolean, flatten, is_missing, num, numbers, FnKind, NumOpts};
use crate::eval::{js_pow, Ctx};
use crate::value::{ErrCode, Value, R};

type Reg = super::Registry;

/// Period-by-period loops (CUMIPMT, CUMPRINC, DB, VDB) stop at a million periods with `#NUM!` instead of
/// running for hours (`=VDB(1,0,1E14,0,1E14)`); both engines.
const MAX_PERIODS: f64 = 1_000_000.0;

fn n(v: f64) -> R {
    Ok(Value::Num(v))
}
fn arg(c: &Ctx, a: &[Value], i: usize) -> R<f64> {
    num(c, a.get(i), None)
}
fn arg_or(c: &Ctx, a: &[Value], i: usize, d: f64) -> R<f64> {
    num(c, a.get(i), Some(d))
}
fn chk(x: f64) -> R {
    if x.is_finite() {
        n(x)
    } else {
        Err(ErrCode::Num)
    }
}
fn type_arg(c: &Ctx, a: &[Value], i: usize) -> R<f64> {
    if is_missing(a.get(i)) {
        return Ok(0.0);
    }
    Ok(if arg(c, a, i)? == 0.0 { 0.0 } else { 1.0 })
}

// ----- time value of money -----

fn pmt(r: f64, k: f64, pv: f64, fv: f64, t: f64) -> R<f64> {
    if k == 0.0 {
        return Err(ErrCode::Num);
    }
    if r == 0.0 {
        return Ok(-(pv + fv) / k);
    }
    let g = js_pow(1.0 + r, k);
    Ok(-(r * (fv + pv * g)) / ((1.0 + r * t) * (g - 1.0)))
}
fn fv(r: f64, k: f64, p: f64, pv: f64, t: f64) -> f64 {
    if r == 0.0 {
        return -(pv + p * k);
    }
    let g = js_pow(1.0 + r, k);
    -(pv * g + p * (1.0 + r * t) * (g - 1.0) / r)
}
fn pv(r: f64, k: f64, p: f64, f: f64, t: f64) -> f64 {
    if r == 0.0 {
        return -(f + p * k);
    }
    let g = js_pow(1.0 + r, k);
    -(f + p * (1.0 + r * t) * (g - 1.0) / r) / g
}
fn ipmt(r: f64, per: f64, k: f64, pv0: f64, f: f64, t: f64) -> R<f64> {
    let p = pmt(r, k, pv0, f, t)?;
    let i = if per == 1.0 {
        if t == 1.0 {
            0.0
        } else {
            -pv0
        }
    } else if t == 1.0 {
        fv(r, per - 2.0, p, pv0, 1.0) - p
    } else {
        fv(r, per - 1.0, p, pv0, 0.0)
    };
    Ok(i * r)
}

fn pmt_fn(a: &[Value], c: &Ctx) -> R {
    let (r, k, p) = (arg(c, a, 0)?, arg(c, a, 1)?, arg(c, a, 2)?);
    let f = arg_or(c, a, 3, 0.0)?;
    chk(pmt(r, k, p, f, type_arg(c, a, 4)?)?)
}
fn fv_fn(a: &[Value], c: &Ctx) -> R {
    let (r, k, p) = (arg(c, a, 0)?, arg(c, a, 1)?, arg(c, a, 2)?);
    let pv0 = arg_or(c, a, 3, 0.0)?;
    chk(fv(r, k, p, pv0, type_arg(c, a, 4)?))
}
fn pv_fn(a: &[Value], c: &Ctx) -> R {
    let (r, k, p) = (arg(c, a, 0)?, arg(c, a, 1)?, arg(c, a, 2)?);
    let f = arg_or(c, a, 3, 0.0)?;
    chk(pv(r, k, p, f, type_arg(c, a, 4)?))
}
fn nper(a: &[Value], c: &Ctx) -> R {
    let (r, p, pv0) = (arg(c, a, 0)?, arg(c, a, 1)?, arg(c, a, 2)?);
    let f = arg_or(c, a, 3, 0.0)?;
    let t = type_arg(c, a, 4)?;
    if r == 0.0 {
        if p == 0.0 {
            return Err(ErrCode::Num);
        }
        return n(-(pv0 + f) / p);
    }
    let num1 = p * (1.0 + r * t) - f * r;
    let den = p * (1.0 + r * t) + pv0 * r;
    if den == 0.0 {
        return Err(ErrCode::Num);
    }
    let q = num1 / den;
    if q <= 0.0 {
        return Err(ErrCode::Num);
    }
    chk(q.ln() / (1.0 + r).ln())
}
struct PerArgs {
    r: f64,
    per: f64,
    k: f64,
    pv: f64,
    f: f64,
    t: f64,
}
fn per_args(c: &Ctx, a: &[Value]) -> R<PerArgs> {
    let (r, per, k, pv0) = (arg(c, a, 0)?, arg(c, a, 1)?, arg(c, a, 2)?, arg(c, a, 3)?);
    let f = arg_or(c, a, 4, 0.0)?;
    let t = type_arg(c, a, 5)?;
    if per < 1.0 || per > k {
        return Err(ErrCode::Num);
    }
    Ok(PerArgs { r, per, k, pv: pv0, f, t })
}
fn ipmt_fn(a: &[Value], c: &Ctx) -> R {
    let p = per_args(c, a)?;
    chk(ipmt(p.r, p.per, p.k, p.pv, p.f, p.t)?)
}
fn ppmt(a: &[Value], c: &Ctx) -> R {
    let p = per_args(c, a)?;
    chk(pmt(p.r, p.k, p.pv, p.f, p.t)? - ipmt(p.r, p.per, p.k, p.pv, p.f, p.t)?)
}
fn ispmt(a: &[Value], c: &Ctx) -> R {
    let (r, per, k, pv0) = (arg(c, a, 0)?, arg(c, a, 1)?, arg(c, a, 2)?, arg(c, a, 3)?);
    if k == 0.0 {
        return Err(ErrCode::Div0);
    }
    n(pv0 * r * (per / k - 1.0))
}
struct Cum {
    r: f64,
    k: f64,
    pv: f64,
    s: f64,
    e: f64,
    t: f64,
}
fn cum_args(c: &Ctx, a: &[Value]) -> R<Cum> {
    let (r, k, pv0) = (arg(c, a, 0)?, arg(c, a, 1)?, arg(c, a, 2)?);
    let (s, e, t) = (arg(c, a, 3)?.trunc(), arg(c, a, 4)?.trunc(), arg(c, a, 5)?);
    if r <= 0.0 || k <= 0.0 || pv0 <= 0.0 || s < 1.0 || e < 1.0 || s > e || e > k || (t != 0.0 && t != 1.0) {
        return Err(ErrCode::Num);
    }
    if e - s >= MAX_PERIODS {
        return Err(ErrCode::Num);
    }
    Ok(Cum { r, k, pv: pv0, s, e, t })
}
fn cumipmt(a: &[Value], c: &Ctx) -> R {
    let q = cum_args(c, a)?;
    let mut s = 0.0;
    let mut i = q.s;
    while i <= q.e {
        s += ipmt(q.r, i, q.k, q.pv, 0.0, q.t)?;
        i += 1.0;
    }
    n(s)
}
fn cumprinc(a: &[Value], c: &Ctx) -> R {
    let q = cum_args(c, a)?;
    let p = pmt(q.r, q.k, q.pv, 0.0, q.t)?;
    let mut s = 0.0;
    let mut i = q.s;
    while i <= q.e {
        s += p - ipmt(q.r, i, q.k, q.pv, 0.0, q.t)?;
        i += 1.0;
    }
    n(s)
}

/// Root finder: Newton from the guess, falling back to a bracketing scan and bisection (v0 `findRoot`).
fn find_root(f: &dyn Fn(f64) -> f64, guess: f64, lo: f64, hi: f64) -> R {
    let mut x = guess;
    for _ in 0..100 {
        let y = f(x);
        if !y.is_finite() {
            break;
        }
        if y.abs() < 1e-12 {
            return n(x);
        }
        let h = super::stats::js_max(1e-7, x.abs() * 1e-7);
        let d = (f(x + h) - f(x - h)) / (2.0 * h);
        if !d.is_finite() || d == 0.0 {
            break;
        }
        let nx = x - y / d;
        if !nx.is_finite() || nx <= lo {
            break;
        }
        if (nx - x).abs() < 1e-13 * super::stats::js_max(1.0, x.abs()) {
            return n(nx);
        }
        x = nx;
    }
    // bracketing fallback: scan outward from the guess
    let mut pts = Vec::new();
    let mut v = lo + 1e-6;
    while v < hi {
        pts.push(v);
        v = if v < 0.0 || v < 1.0 { v + 0.01 } else { v * 1.1 };
    }
    let pick = |cur: Option<f64>, v: f64| match cur {
        Some(b) if !((v - guess).abs() < (b - guess).abs()) => Some(b),
        _ => Some(v),
    };
    let mut best: Option<f64> = None;
    for w in pts.windows(2) {
        let (a, b) = (w[0], w[1]);
        let (fa, fb) = (f(a), f(b));
        if !fa.is_finite() || !fb.is_finite() {
            continue;
        }
        if fa == 0.0 {
            best = pick(best, a);
            continue;
        }
        if fa * fb < 0.0 {
            let (mut l, mut r, mut fl) = (a, b, fa);
            for _ in 0..200 {
                let m = (l + r) / 2.0;
                let fm = f(m);
                if m <= l || m >= r || fm == 0.0 {
                    l = m;
                    r = m;
                    break;
                }
                if (fm < 0.0) == (fl < 0.0) {
                    l = m;
                    fl = fm;
                } else {
                    r = m;
                }
            }
            best = pick(best, (l + r) / 2.0);
        }
    }
    best.map_or(Err(ErrCode::Num), n)
}

fn rate(a: &[Value], c: &Ctx) -> R {
    let (k, p, pv0) = (arg(c, a, 0)?, arg(c, a, 1)?, arg(c, a, 2)?);
    let f = arg_or(c, a, 3, 0.0)?;
    let t = type_arg(c, a, 4)?;
    let guess = if is_missing(a.get(5)) { 0.1 } else { arg(c, a, 5)? };
    if k <= 0.0 {
        return Err(ErrCode::Num);
    }
    let func = |r: f64| {
        if r.abs() < 1e-12 {
            return pv0 + p * k + f;
        }
        // (1+r)^k - 1 without subtracting two nearly equal numbers, so rates near 0 come out exact
        let gm1 = if r > -1.0 { (k * r.ln_1p()).exp_m1() } else { js_pow(1.0 + r, k) - 1.0 };
        pv0 * (1.0 + gm1) + p * (1.0 + r * t) * gm1 / r + f
    };
    find_root(&func, guess, -1.0, 1000.0)
}

// ----- cash flows -----

fn npv(a: &[Value], c: &Ctx) -> R {
    let r = arg(c, a, 0)?;
    if r == -1.0 {
        return Err(ErrCode::Div0);
    }
    let xs = numbers(c, &a[1..], NumOpts::default())?;
    let mut s = 0.0;
    for (i, x) in xs.iter().enumerate() {
        s += x / js_pow(1.0 + r, i as f64 + 1.0);
    }
    chk(s)
}
fn flow_nums(c: &Ctx, v: &Value) -> R<Vec<f64>> {
    if let Value::Err(e) = v {
        return Err(*e);
    }
    numbers(c, std::slice::from_ref(v), NumOpts::default())
}
fn irr(a: &[Value], c: &Ctx) -> R {
    let xs = flow_nums(c, &a[0])?;
    let guess = if is_missing(a.get(1)) { 0.1 } else { arg(c, a, 1)? };
    if !xs.iter().any(|&x| x > 0.0) || !xs.iter().any(|&x| x < 0.0) {
        return Err(ErrCode::Num);
    }
    let f = |r: f64| {
        let mut s = 0.0;
        for (i, x) in xs.iter().enumerate() {
            s += x / js_pow(1.0 + r, i as f64);
        }
        s
    };
    find_root(&f, guess, -1.0, 1000.0)
}
fn mirr(a: &[Value], c: &Ctx) -> R {
    let xs = flow_nums(c, &a[0])?;
    let (fr, rr) = (arg(c, a, 1)?, arg(c, a, 2)?);
    let k = xs.len() as f64;
    if fr == -1.0 || rr == -1.0 {
        return Err(ErrCode::Div0);
    }
    let (mut pos, mut neg) = (0.0, 0.0);
    for (i, &x) in xs.iter().enumerate() {
        if x > 0.0 {
            pos += x * js_pow(1.0 + rr, k - 1.0 - i as f64);
        } else {
            neg += x / js_pow(1.0 + fr, i as f64);
        }
    }
    if pos == 0.0 || neg == 0.0 {
        return Err(ErrCode::Div0);
    }
    chk(js_pow(-pos / neg, 1.0 / (k - 1.0)) - 1.0)
}
struct Flows {
    v: Vec<f64>,
    d: Vec<f64>,
}
fn xflows(c: &Ctx, va: &Value, da: &Value) -> R<Flows> {
    if let Value::Err(e) = va {
        return Err(*e);
    }
    if let Value::Err(e) = da {
        return Err(*e);
    }
    let (vs, ds) = (flatten(c, va), flatten(c, da));
    if vs.len() != ds.len() {
        return Err(ErrCode::Num);
    }
    let mut f = Flows { v: Vec::new(), d: Vec::new() };
    for (x, d) in vs.iter().zip(&ds) {
        if let Value::Err(e) = x {
            return Err(*e);
        }
        if let Value::Err(e) = d {
            return Err(*e);
        }
        let Value::Num(x) = x else { return Err(ErrCode::Value) };
        let dd = match d {
            Value::Num(d) => *d,
            other => c.num(other)?,
        };
        f.v.push(*x);
        f.d.push(dd.trunc());
    }
    if f.v.is_empty() {
        return Err(ErrCode::Num);
    }
    if f.d.iter().any(|&d| d < 0.0 || d < f.d[0]) {
        return Err(ErrCode::Num);
    }
    Ok(f)
}
fn xnpv_of(r: f64, f: &Flows) -> f64 {
    let mut s = 0.0;
    for (v, d) in f.v.iter().zip(&f.d) {
        s += v / js_pow(1.0 + r, (d - f.d[0]) / 365.0);
    }
    s
}
fn xnpv(a: &[Value], c: &Ctx) -> R {
    let r = arg(c, a, 0)?;
    let f = xflows(c, &a[1], &a[2])?;
    if r <= -1.0 {
        return Err(ErrCode::Num);
    }
    chk(xnpv_of(r, &f))
}
fn xirr(a: &[Value], c: &Ctx) -> R {
    let f = xflows(c, &a[0], &a[1])?;
    let guess = if is_missing(a.get(2)) { 0.1 } else { arg(c, a, 2)? };
    if !f.v.iter().any(|&x| x > 0.0) || !f.v.iter().any(|&x| x < 0.0) {
        return Err(ErrCode::Num);
    }
    find_root(&|r| xnpv_of(r, &f), guess, -1.0, 1000.0)
}
fn fvschedule(a: &[Value], c: &Ctx) -> R {
    let mut p = arg(c, a, 0)?;
    for x in flatten(c, &a[1]) {
        match x {
            Value::Err(e) => return Err(e),
            Value::Blank | Value::Missing => {}
            Value::Num(x) => p *= 1.0 + x,
            _ => return Err(ErrCode::Value),
        }
    }
    chk(p)
}

// ----- interest rates -----

fn effect(a: &[Value], c: &Ctx) -> R {
    let (r, k) = (arg(c, a, 0)?, arg(c, a, 1)?.trunc());
    if r <= 0.0 || k < 1.0 {
        return Err(ErrCode::Num);
    }
    n(js_pow(1.0 + r / k, k) - 1.0)
}
fn nominal(a: &[Value], c: &Ctx) -> R {
    let (r, k) = (arg(c, a, 0)?, arg(c, a, 1)?.trunc());
    if r <= 0.0 || k < 1.0 {
        return Err(ErrCode::Num);
    }
    n((js_pow(1.0 + r, 1.0 / k) - 1.0) * k)
}
fn pduration(a: &[Value], c: &Ctx) -> R {
    let (r, p, f) = (arg(c, a, 0)?, arg(c, a, 1)?, arg(c, a, 2)?);
    if r <= 0.0 || p <= 0.0 || f <= 0.0 {
        return Err(ErrCode::Num);
    }
    n((f.ln() - p.ln()) / (1.0 + r).ln())
}
fn rri(a: &[Value], c: &Ctx) -> R {
    let (k, p, f) = (arg(c, a, 0)?, arg(c, a, 1)?, arg(c, a, 2)?);
    if k <= 0.0 || p == 0.0 {
        return Err(ErrCode::Num);
    }
    chk(js_pow(f / p, 1.0 / k) - 1.0)
}

// ----- depreciation -----

fn sln(a: &[Value], c: &Ctx) -> R {
    let (cost, s, l) = (arg(c, a, 0)?, arg(c, a, 1)?, arg(c, a, 2)?);
    if l == 0.0 {
        return Err(ErrCode::Div0);
    }
    n((cost - s) / l)
}
fn syd(a: &[Value], c: &Ctx) -> R {
    let (cost, s, l, p) = (arg(c, a, 0)?, arg(c, a, 1)?, arg(c, a, 2)?, arg(c, a, 3)?);
    if l <= 0.0 || p <= 0.0 || p > l {
        return Err(ErrCode::Num);
    }
    n((cost - s) * (l - p + 1.0) * 2.0 / (l * (l + 1.0)))
}
fn db(a: &[Value], c: &Ctx) -> R {
    let (cost, s, l, p) = (arg(c, a, 0)?, arg(c, a, 1)?, arg(c, a, 2)?, arg(c, a, 3)?.trunc());
    let m = if is_missing(a.get(4)) { 12.0 } else { arg(c, a, 4)?.trunc() };
    if cost < 0.0 || s < 0.0 || l <= 0.0 || p <= 0.0 || m < 1.0 || m > 12.0 || p > l + if m < 12.0 { 1.0 } else { 0.0 }
    {
        return Err(ErrCode::Num);
    }
    if cost == 0.0 {
        return n(0.0);
    }
    let rate = js_round((1.0 - js_pow(s / cost, 1.0 / l)) * 1000.0) / 1000.0;
    let mut total = cost * rate * m / 12.0;
    if p == 1.0 {
        return n(total);
    }
    if p.min(l) > MAX_PERIODS {
        return Err(ErrCode::Num);
    }
    let mut dep = 0.0;
    let mut i = 2.0;
    while i <= p.min(l) {
        dep = (cost - total) * rate;
        total += dep;
        i += 1.0;
    }
    if p > l {
        dep = (cost - total) * rate * (12.0 - m) / 12.0;
    }
    n(dep)
}
fn ddb_at(cost: f64, s: f64, l: f64, p: f64, f: f64) -> f64 {
    let mut rate = f / l;
    let old_v;
    if rate >= 1.0 {
        rate = 1.0;
        old_v = if p == 1.0 { cost } else { 0.0 };
    } else {
        old_v = cost * js_pow(1.0 - rate, p - 1.0);
    }
    let new_v = cost * js_pow(1.0 - rate, p);
    let d = if new_v < s { old_v - s } else { old_v - new_v };
    if d < 0.0 {
        0.0
    } else {
        d
    }
}
fn ddb(a: &[Value], c: &Ctx) -> R {
    let (cost, s, l, p) = (arg(c, a, 0)?, arg(c, a, 1)?, arg(c, a, 2)?, arg(c, a, 3)?);
    let f = if is_missing(a.get(4)) { 2.0 } else { arg(c, a, 4)? };
    if cost < 0.0 || s < 0.0 || l <= 0.0 || p <= 0.0 || f <= 0.0 || p > l {
        return Err(ErrCode::Num);
    }
    n(ddb_at(cost, s, l, p, f))
}
fn inter_vdb(cost: f64, s: f64, life: f64, life1: f64, period: f64, f: f64) -> f64 {
    let (mut vdb, mut sln, mut now_sln, mut salvage_value) = (0.0, 0.0, false, cost - s);
    let int_end = period.ceil();
    let mut i = 1.0;
    while i <= int_end {
        let mut term;
        if now_sln {
            term = sln;
        } else {
            let ddb = ddb_at(cost, s, life, i, f);
            sln = salvage_value / (life1 - (i - 1.0));
            if sln > ddb {
                term = sln;
                now_sln = true;
            } else {
                term = ddb;
                salvage_value -= ddb;
            }
        }
        if i == int_end {
            term *= period + 1.0 - int_end;
        }
        vdb += term;
        i += 1.0;
    }
    vdb
}
fn vdb(a: &[Value], c: &Ctx) -> R {
    let mut cost = arg(c, a, 0)?;
    let (s, l, st, en) = (arg(c, a, 1)?, arg(c, a, 2)?, arg(c, a, 3)?, arg(c, a, 4)?);
    let f = if is_missing(a.get(5)) { 2.0 } else { arg(c, a, 5)? };
    let no_switch = if is_missing(a.get(6)) { false } else { boolean(c, a.get(6), None)? };
    if st < 0.0 || en < st || en > l || cost < 0.0 || s < 0.0 || f <= 0.0 || l <= 0.0 {
        return Err(ErrCode::Num);
    }
    if en.ceil() > MAX_PERIODS {
        return Err(ErrCode::Num);
    }
    let (i_s, i_e) = (st.floor(), en.ceil());
    if no_switch {
        let mut vdb = 0.0;
        let mut i = i_s + 1.0;
        while i <= i_e {
            let mut term = ddb_at(cost, s, l, i, f);
            if i == i_s + 1.0 {
                term *= en.min(i_s + 1.0) - st;
            } else if i == i_e {
                term *= en + 1.0 - i_e;
            }
            vdb += term;
            i += 1.0;
        }
        return n(vdb);
    }
    let mut part = 0.0;
    if st != i_s {
        let tv = cost - inter_vdb(cost, s, l, l, i_s, f);
        part += (st - i_s) * inter_vdb(tv, s, l, l - i_s, 1.0, f);
    }
    if en != i_e {
        let tv = cost - inter_vdb(cost, s, l, l, i_e - 1.0, f);
        part += (i_e - en) * inter_vdb(tv, s, l, l - (i_e - 1.0), 1.0, f);
    }
    cost -= inter_vdb(cost, s, l, l, i_s, f);
    n(inter_vdb(cost, s, l, l - i_s, i_e - i_s, f) - part)
}

// ----- fractional dollar prices -----

fn frac_digits(f: f64) -> f64 {
    js_pow(10.0, (f.log10() - 1e-12).ceil())
}
fn dollar_args(c: &Ctx, a: &[Value]) -> R<(f64, f64, f64)> {
    let (x, f) = (arg(c, a, 0)?, arg(c, a, 1)?.trunc());
    if f < 0.0 {
        return Err(ErrCode::Num);
    }
    if f == 0.0 {
        return Err(ErrCode::Div0);
    }
    let ip = x.trunc();
    Ok((ip, round15(x - ip), f))
}
fn dollarde(a: &[Value], c: &Ctx) -> R {
    let (ip, fp, f) = dollar_args(c, a)?;
    n(round15(ip + fp * frac_digits(f) / f))
}
fn dollarfr(a: &[Value], c: &Ctx) -> R {
    let (ip, fp, f) = dollar_args(c, a)?;
    n(round15(ip + fp * f / frac_digits(f)))
}

// ----- securities -----

fn date_arg(c: &Ctx, a: &[Value], i: usize) -> R<f64> {
    let d = arg(c, a, i)?.trunc();
    if d < 0.0 || d >= 2_958_466.0 {
        return Err(ErrCode::Num);
    }
    Ok(d)
}
fn basis_arg(c: &Ctx, a: &[Value], i: usize) -> R<f64> {
    let b = if is_missing(a.get(i)) { 0.0 } else { arg(c, a, i)?.trunc() };
    if !(0.0..=4.0).contains(&b) {
        return Err(ErrCode::Num);
    }
    Ok(b)
}
fn freq_arg(c: &Ctx, a: &[Value], i: usize) -> R<f64> {
    let f = arg(c, a, i)?.trunc();
    if f != 1.0 && f != 2.0 && f != 4.0 {
        return Err(ErrCode::Num);
    }
    Ok(f)
}
#[derive(Clone, Copy)]
struct Ymd {
    y: f64,
    m: f64,
    d: f64,
}
/// A serial's date; a coupon date shifted outside the calendar is `#NUM!`.
fn ymd(s: f64) -> R<Ymd> {
    let p = serial_to_date(s).ok_or(ErrCode::Num)?;
    Ok(Ymd { y: p.y as f64, m: f64::from(p.m), d: f64::from(p.d) })
}
fn dim(y: f64, m: f64) -> f64 {
    f64::from(days_in_month(y as i32, m as u32))
}
fn d360(s1: f64, s2: f64, european: bool) -> R<f64> {
    let (a, b) = (ymd(s1)?, ymd(s2)?);
    let (mut d1, mut d2) = (a.d, b.d);
    if european {
        if d1 == 31.0 {
            d1 = 30.0;
        }
        if d2 == 31.0 {
            d2 = 30.0;
        }
    } else {
        let lf1 = a.m == 2.0 && d1 == dim(a.y, 2.0);
        let lf2 = b.m == 2.0 && d2 == dim(b.y, 2.0);
        if lf1 && lf2 {
            d2 = 30.0;
        }
        if lf1 {
            d1 = 30.0;
        }
        if d2 == 31.0 && d1 >= 30.0 {
            d2 = 30.0;
        }
        if d1 == 31.0 {
            d1 = 30.0;
        }
    }
    Ok((b.y - a.y) * 360.0 + (b.m - a.m) * 30.0 + (d2 - d1))
}
fn day_count(s1: f64, s2: f64, basis: f64) -> R<f64> {
    if basis == 0.0 {
        return d360(s1, s2, false);
    }
    if basis == 4.0 {
        return d360(s1, s2, true);
    }
    Ok(s2 - s1)
}
/// Gregorian leap year (without the 1900 compatibility day; v0's securities helper).
fn is_leap(y: f64) -> bool {
    (y % 4.0 == 0.0 && y % 100.0 != 0.0) || y % 400.0 == 0.0
}
/// YEARFRAC as the securities functions compute it (start <= end).
fn year_frac(mut s1: f64, mut s2: f64, basis: f64) -> R<f64> {
    if s1 > s2 {
        std::mem::swap(&mut s1, &mut s2);
    }
    match basis as i64 {
        0 => return Ok(d360(s1, s2, false)? / 360.0),
        2 => return Ok((s2 - s1) / 360.0),
        3 => return Ok((s2 - s1) / 365.0),
        4 => return Ok(d360(s1, s2, true)? / 360.0),
        _ => {}
    }
    let (a, b) = (ymd(s1)?, ymd(s2)?);
    let one_year_later = date_to_serial(a.y + 1.0, a.m, a.d);
    if a.y == b.y || s2 <= one_year_later {
        let denom = if a.y == b.y {
            if is_leap(a.y) {
                366.0
            } else {
                365.0
            }
        } else {
            let feb29a = is_leap(a.y) && (a.m < 2.0 || (a.m == 2.0 && a.d <= 29.0));
            let feb29b = is_leap(b.y) && (b.m > 2.0 || (b.m == 2.0 && b.d == 29.0));
            if feb29a || feb29b {
                366.0
            } else {
                365.0
            }
        };
        return Ok((s2 - s1) / denom);
    }
    let years = b.y - a.y + 1.0;
    let total = date_to_serial(b.y + 1.0, 1.0, 1.0) - date_to_serial(a.y, 1.0, 1.0);
    Ok((s2 - s1) / (total / years))
}
fn year_days(basis: f64) -> f64 {
    if basis == 3.0 {
        365.0
    } else {
        360.0
    }
}
/// `anchor` shifted by `months` (may be negative); end-of-month anchors stay at month end.
fn shift_months(anchor: f64, months: f64) -> R<f64> {
    let m = ymd(anchor)?;
    let eom = m.d == dim(m.y, m.m);
    let t = m.y * 12.0 + (m.m - 1.0) + months;
    let yy = (t / 12.0).floor();
    let mm = t - yy * 12.0 + 1.0;
    let last = dim(yy, mm);
    Ok(date_to_serial(yy, mm, if eom { last } else { m.d.min(last) }))
}
struct Coupons {
    pcd: f64,
    ncd: f64,
    num: f64,
}
fn coupons(settle: f64, mat: f64, freq: f64) -> R<Coupons> {
    if settle >= mat {
        return Err(ErrCode::Num);
    }
    let step = 12.0 / freq;
    let mut k = 1.0;
    let mut pcd = shift_months(mat, -step)?;
    // NaN (a date JavaScript cannot represent) ends the loop, as in v0
    while pcd > settle {
        k += 1.0;
        pcd = shift_months(mat, -(step * k))?;
    }
    Ok(Coupons { pcd, ncd: shift_months(mat, -(step * (k - 1.0)))?, num: k })
}
fn coup_days(c: &Coupons, freq: f64, basis: f64) -> f64 {
    if basis == 1.0 {
        return c.ncd - c.pcd;
    }
    year_days(basis) / freq
}
fn coup_day_bs(c: &Coupons, settle: f64, basis: f64) -> R<f64> {
    day_count(c.pcd, settle, basis)
}
fn coup_days_nc(c: &Coupons, settle: f64, freq: f64, basis: f64) -> R<f64> {
    if basis == 0.0 {
        return Ok(coup_days(c, freq, basis) - coup_day_bs(c, settle, basis)?);
    }
    day_count(settle, c.ncd, basis)
}
struct CoupArgs {
    settle: f64,
    freq: f64,
    basis: f64,
    c: Coupons,
}
fn coup_args(c: &Ctx, a: &[Value]) -> R<CoupArgs> {
    let (settle, mat) = (date_arg(c, a, 0)?, date_arg(c, a, 1)?);
    let (freq, basis) = (freq_arg(c, a, 2)?, basis_arg(c, a, 3)?);
    Ok(CoupArgs { settle, freq, basis, c: coupons(settle, mat, freq)? })
}
fn couppcd(a: &[Value], c: &Ctx) -> R {
    n(coup_args(c, a)?.c.pcd)
}
fn coupncd(a: &[Value], c: &Ctx) -> R {
    n(coup_args(c, a)?.c.ncd)
}
fn coupnum(a: &[Value], c: &Ctx) -> R {
    n(coup_args(c, a)?.c.num)
}
fn coupdays(a: &[Value], c: &Ctx) -> R {
    let x = coup_args(c, a)?;
    n(coup_days(&x.c, x.freq, x.basis))
}
fn coupdaybs(a: &[Value], c: &Ctx) -> R {
    let x = coup_args(c, a)?;
    n(coup_day_bs(&x.c, x.settle, x.basis)?)
}
fn coupdaysnc(a: &[Value], c: &Ctx) -> R {
    let x = coup_args(c, a)?;
    n(coup_days_nc(&x.c, x.settle, x.freq, x.basis)?)
}

fn bond_price(settle: f64, mat: f64, rate: f64, yld: f64, red: f64, freq: f64, basis: f64) -> R<f64> {
    let c = coupons(settle, mat, freq)?;
    let e = coup_days(&c, freq, basis);
    let a = coup_day_bs(&c, settle, basis)?;
    let dsc = coup_days_nc(&c, settle, freq, basis)?;
    let (k, cpn, yf) = (c.num, 100.0 * rate / freq, yld / freq);
    if k == 1.0 {
        return Ok((red + cpn) / (1.0 + dsc / e * yf) - cpn * a / e);
    }
    let mut p = red / js_pow(1.0 + yf, k - 1.0 + dsc / e);
    let mut i = 1.0;
    while i <= k {
        p += cpn / js_pow(1.0 + yf, i - 1.0 + dsc / e);
        i += 1.0;
    }
    Ok(p - cpn * a / e)
}
struct Bond {
    settle: f64,
    mat: f64,
    rate: f64,
    x: f64,
    red: f64,
    freq: f64,
    basis: f64,
}
fn bond_args(c: &Ctx, a: &[Value], yield_given: bool) -> R<Bond> {
    let (settle, mat) = (date_arg(c, a, 0)?, date_arg(c, a, 1)?);
    let (rate, x, red) = (arg(c, a, 2)?, arg(c, a, 3)?, arg(c, a, 4)?);
    let (freq, basis) = (freq_arg(c, a, 5)?, basis_arg(c, a, 6)?);
    if settle >= mat || rate < 0.0 || red <= 0.0 || (if yield_given { x < 0.0 } else { x <= 0.0 }) {
        return Err(ErrCode::Num);
    }
    Ok(Bond { settle, mat, rate, x, red, freq, basis })
}
fn price(a: &[Value], c: &Ctx) -> R {
    let b = bond_args(c, a, true)?;
    chk(bond_price(b.settle, b.mat, b.rate, b.x, b.red, b.freq, b.basis)?)
}
fn yield_fn(a: &[Value], c: &Ctx) -> R {
    let b = bond_args(c, a, false)?;
    let cp = coupons(b.settle, b.mat, b.freq)?;
    if cp.num == 1.0 {
        let e = coup_days(&cp, b.freq, b.basis);
        let a_ = coup_day_bs(&cp, b.settle, b.basis)?;
        let dsr = coup_days_nc(&cp, b.settle, b.freq, b.basis)?;
        let cf = b.rate / b.freq;
        let t1 = b.red / 100.0 + cf;
        let t2 = b.x / 100.0 + a_ / e * cf;
        return n((t1 - t2) / t2 * b.freq * e / dsr);
    }
    // the bond price of a yield; an error inside (it cannot happen once the coupons exist) is NaN
    let f = |y: f64| bond_price(b.settle, b.mat, b.rate, y, b.red, b.freq, b.basis).map_or(f64::NAN, |p| p - b.x);
    find_root(&f, 0.1, -b.freq, 1000.0)
}
struct Dur {
    d: f64,
    yf: f64,
}
fn duration_of(c: &Ctx, a: &[Value]) -> R<Dur> {
    let (settle, mat) = (date_arg(c, a, 0)?, date_arg(c, a, 1)?);
    let (cpn_rate, yld) = (arg(c, a, 2)?, arg(c, a, 3)?);
    let (freq, basis) = (freq_arg(c, a, 4)?, basis_arg(c, a, 5)?);
    if settle >= mat || cpn_rate < 0.0 || yld < 0.0 {
        return Err(ErrCode::Num);
    }
    let cp = coupons(settle, mat, freq)?;
    let e = coup_days(&cp, freq, basis);
    let dsc = coup_days_nc(&cp, settle, freq, basis)?;
    let (x, k, cpn, yf) = (dsc / e, cp.num, 100.0 * cpn_rate / freq, 1.0 + yld / freq);
    let (mut pv_sum, mut t_sum) = (0.0, 0.0);
    let mut i = 1.0;
    while i <= k {
        let cf = cpn + if i == k { 100.0 } else { 0.0 };
        let t = i - 1.0 + x;
        let v = cf / js_pow(yf, t);
        pv_sum += v;
        t_sum += t * v;
        i += 1.0;
    }
    Ok(Dur { d: t_sum / pv_sum / freq, yf })
}
fn duration(a: &[Value], c: &Ctx) -> R {
    n(duration_of(c, a)?.d)
}
fn mduration(a: &[Value], c: &Ctx) -> R {
    let r = duration_of(c, a)?;
    n(r.d / r.yf)
}

fn accrint(a: &[Value], c: &Ctx) -> R {
    let (issue, first, settle) = (date_arg(c, a, 0)?, date_arg(c, a, 1)?, date_arg(c, a, 2)?);
    let rate = arg(c, a, 3)?;
    let par = if is_missing(a.get(4)) { 1000.0 } else { arg(c, a, 4)? };
    let (freq, basis) = (freq_arg(c, a, 5)?, basis_arg(c, a, 6)?);
    let calc_method = if is_missing(a.get(7)) { true } else { boolean(c, a.get(7), None)? };
    if rate <= 0.0 || par <= 0.0 || issue >= settle {
        return Err(ErrCode::Num);
    }
    let start = if !calc_method && settle > first { first } else { issue };
    let step = 12.0 / freq;
    // quasi-coupon periods anchored on the first interest date
    let mut j = 0.0;
    while shift_months(first, j * step)? > start {
        j -= 1.0;
    }
    let mut total = 0.0;
    for _ in 0..100_000 {
        let ps = shift_months(first, j * step)?;
        let pe = shift_months(first, (j + 1.0) * step)?;
        let from = super::stats::js_max(start, ps);
        let to = super::stats::js_min(settle, pe);
        if to > from {
            let e = if basis == 1.0 { pe - ps } else { year_days(basis) / freq };
            total += day_count(from, to, basis)? / e;
        }
        if pe >= settle {
            break;
        }
        j += 1.0;
    }
    n(par * rate / freq * total)
}
fn accrintm(a: &[Value], c: &Ctx) -> R {
    let (issue, settle) = (date_arg(c, a, 0)?, date_arg(c, a, 1)?);
    let rate = arg(c, a, 2)?;
    let par = if is_missing(a.get(3)) { 1000.0 } else { arg(c, a, 3)? };
    let basis = basis_arg(c, a, 4)?;
    if rate <= 0.0 || par <= 0.0 || issue >= settle {
        return Err(ErrCode::Num);
    }
    n(par * rate * year_frac(issue, settle, basis)?)
}

struct Disc {
    x: f64,
    y: f64,
    yf: f64,
}
fn disc_args(c: &Ctx, a: &[Value]) -> R<Disc> {
    let (settle, mat) = (date_arg(c, a, 0)?, date_arg(c, a, 1)?);
    let (x, y) = (arg(c, a, 2)?, arg(c, a, 3)?);
    let basis = basis_arg(c, a, 4)?;
    if settle >= mat || x <= 0.0 || y <= 0.0 {
        return Err(ErrCode::Num);
    }
    Ok(Disc { x, y, yf: year_frac(settle, mat, basis)? })
}
fn disc(a: &[Value], c: &Ctx) -> R {
    let d = disc_args(c, a)?;
    n((d.y - d.x) / d.y / d.yf)
}
fn intrate(a: &[Value], c: &Ctx) -> R {
    let d = disc_args(c, a)?;
    n((d.y - d.x) / d.x / d.yf)
}
fn received(a: &[Value], c: &Ctx) -> R {
    let d = disc_args(c, a)?;
    let den = 1.0 - d.y * d.yf;
    if den <= 0.0 {
        return Err(ErrCode::Num);
    }
    n(d.x / den)
}
fn pricedisc(a: &[Value], c: &Ctx) -> R {
    let d = disc_args(c, a)?;
    n(d.y - d.x * d.y * d.yf)
}
fn yielddisc(a: &[Value], c: &Ctx) -> R {
    let d = disc_args(c, a)?;
    n((d.y - d.x) / d.x / d.yf)
}
struct MatArgs {
    rate: f64,
    x: f64,
    dim: f64,
    a: f64,
    dsm: f64,
}
fn mat_args(c: &Ctx, a: &[Value]) -> R<MatArgs> {
    let (settle, mat, issue) = (date_arg(c, a, 0)?, date_arg(c, a, 1)?, date_arg(c, a, 2)?);
    let (rate, x) = (arg(c, a, 3)?, arg(c, a, 4)?);
    let basis = basis_arg(c, a, 5)?;
    if settle >= mat || rate < 0.0 || x < 0.0 || issue > settle {
        return Err(ErrCode::Num);
    }
    let b = year_days(basis);
    let frac = |s: f64, e: f64| -> R<f64> {
        if basis == 1.0 {
            year_frac(s, e, 1.0)
        } else {
            Ok(day_count(s, e, basis)? / b)
        }
    };
    Ok(MatArgs { rate, x, dim: frac(issue, mat)?, a: frac(issue, settle)?, dsm: frac(settle, mat)? })
}
fn pricemat(a: &[Value], c: &Ctx) -> R {
    let m = mat_args(c, a)?;
    n((100.0 + m.dim * m.rate * 100.0) / (1.0 + m.dsm * m.x) - m.a * m.rate * 100.0)
}
fn yieldmat(a: &[Value], c: &Ctx) -> R {
    let m = mat_args(c, a)?;
    if m.x == 0.0 {
        return Err(ErrCode::Num);
    }
    n(((1.0 + m.dim * m.rate) / (m.x / 100.0 + m.a * m.rate) - 1.0) / m.dsm)
}
fn tbill_args(c: &Ctx, a: &[Value]) -> R<(f64, f64)> {
    let (settle, mat, x) = (date_arg(c, a, 0)?, date_arg(c, a, 1)?, arg(c, a, 2)?);
    let dsm = mat - settle;
    if dsm <= 0.0 || dsm > 366.0 || x <= 0.0 {
        return Err(ErrCode::Num);
    }
    Ok((dsm, x))
}
fn tbillprice(a: &[Value], c: &Ctx) -> R {
    let (dsm, x) = tbill_args(c, a)?;
    let p = 100.0 * (1.0 - x * dsm / 360.0);
    if p <= 0.0 {
        return Err(ErrCode::Num);
    }
    n(p)
}
fn tbillyield(a: &[Value], c: &Ctx) -> R {
    let (dsm, x) = tbill_args(c, a)?;
    n((100.0 - x) / x * 360.0 / dsm)
}
fn tbilleq(a: &[Value], c: &Ctx) -> R {
    let (dsm, x) = tbill_args(c, a)?;
    if dsm <= 182.0 {
        return n(365.0 * x / (360.0 - x * dsm));
    }
    let price = 100.0 * (1.0 - x * dsm / 360.0);
    if price <= 0.0 {
        return Err(ErrCode::Num);
    }
    let y = dsm / 365.0;
    n((-y + (y * y - (2.0 * y - 1.0) * (1.0 - 100.0 / price)).sqrt()) / (y - 0.5))
}

pub(super) fn register(m: &mut Reg) {
    use FnKind::{Plain, Scalar};
    let s = |f| Scalar(f, &[]);
    for (name, min, max, kind) in [
        ("PMT", 3, Some(5), s(pmt_fn)),
        ("FV", 3, Some(5), s(fv_fn)),
        ("PV", 3, Some(5), s(pv_fn)),
        ("NPER", 3, Some(5), s(nper)),
        ("IPMT", 4, Some(6), s(ipmt_fn)),
        ("PPMT", 4, Some(6), s(ppmt)),
        ("ISPMT", 4, Some(4), s(ispmt)),
        ("CUMIPMT", 6, Some(6), s(cumipmt)),
        ("CUMPRINC", 6, Some(6), s(cumprinc)),
        ("RATE", 3, Some(6), s(rate)),
        ("NPV", 2, None, Plain(npv)),
        ("IRR", 1, Some(2), Plain(irr)),
        ("MIRR", 3, Some(3), Plain(mirr)),
        ("XNPV", 3, Some(3), Plain(xnpv)),
        ("XIRR", 2, Some(3), Plain(xirr)),
        ("FVSCHEDULE", 2, Some(2), Scalar(fvschedule, &[1])),
        ("EFFECT", 2, Some(2), s(effect)),
        ("NOMINAL", 2, Some(2), s(nominal)),
        ("PDURATION", 3, Some(3), s(pduration)),
        ("RRI", 3, Some(3), s(rri)),
        ("SLN", 3, Some(3), s(sln)),
        ("SYD", 4, Some(4), s(syd)),
        ("DB", 4, Some(5), s(db)),
        ("DDB", 4, Some(5), s(ddb)),
        ("VDB", 5, Some(7), s(vdb)),
        ("DOLLARDE", 2, Some(2), s(dollarde)),
        ("DOLLARFR", 2, Some(2), s(dollarfr)),
        ("COUPPCD", 3, Some(4), s(couppcd)),
        ("COUPNCD", 3, Some(4), s(coupncd)),
        ("COUPNUM", 3, Some(4), s(coupnum)),
        ("COUPDAYS", 3, Some(4), s(coupdays)),
        ("COUPDAYBS", 3, Some(4), s(coupdaybs)),
        ("COUPDAYSNC", 3, Some(4), s(coupdaysnc)),
        ("PRICE", 6, Some(7), s(price)),
        ("YIELD", 6, Some(7), s(yield_fn)),
        ("DURATION", 5, Some(6), s(duration)),
        ("MDURATION", 5, Some(6), s(mduration)),
        ("ACCRINT", 6, Some(8), s(accrint)),
        ("ACCRINTM", 3, Some(5), s(accrintm)),
        ("DISC", 4, Some(5), s(disc)),
        ("INTRATE", 4, Some(5), s(intrate)),
        ("RECEIVED", 4, Some(5), s(received)),
        ("PRICEDISC", 4, Some(5), s(pricedisc)),
        ("YIELDDISC", 4, Some(5), s(yielddisc)),
        ("PRICEMAT", 5, Some(6), s(pricemat)),
        ("YIELDMAT", 5, Some(6), s(yieldmat)),
        ("TBILLPRICE", 3, Some(3), s(tbillprice)),
        ("TBILLYIELD", 3, Some(3), s(tbillyield)),
        ("TBILLEQ", 3, Some(3), s(tbilleq)),
    ] {
        super::def(m, name, min, max, kind);
    }
}
