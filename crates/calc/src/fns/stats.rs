// SPDX-License-Identifier: MIT OR Apache-2.0
//! Statistical functions (v0 `functions/stats.js`, function by function), plus SUBTOTAL and AGGREGATE (from
//! v0 `functions/math.js`), which use the same kernels.

// A line-by-line port of v0: registry signatures fix the Result return; short names, exact float tests,
// integer casts, `(a + b) / 2` (not `midpoint`, which rounds differently), and the published constants' digits mirror the JavaScript.
#![allow(
    clippy::manual_midpoint,
    clippy::neg_cmp_op_on_partial_ord,
    clippy::if_not_else,
    clippy::unnecessary_wraps,
    clippy::many_single_char_names,
    clippy::float_cmp,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_precision_loss,
    clippy::excessive_precision,
    clippy::unreadable_literal,
    clippy::similar_names,
    clippy::too_many_lines,
    clippy::needless_range_loop
)]

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::f64::consts::{PI, SQRT_2};

use super::{boolean, dims, each_value_at, flatten, is_missing, matrix, num, numbers, CellAt, FnDef, FnKind, NumOpts};
use crate::eval::{js_pow, Ctx};
use crate::value::{ErrCode, Matrix, Value, R};

type Reg = HashMap<&'static str, FnDef>;

fn r15(x: f64) -> f64 {
    numfmt::jsnum::round15(x)
}
fn n(v: f64) -> R {
    Ok(Value::Num(v))
}
fn arg(c: &Ctx, a: &[Value], i: usize) -> R<f64> {
    num(c, a.get(i), None)
}
fn int_arg(c: &Ctx, a: &[Value], i: usize) -> R<f64> {
    Ok(arg(c, a, i)?.trunc())
}
fn cum(c: &Ctx, a: &[Value], i: usize) -> R<bool> {
    boolean(c, a.get(i), None)
}
/// JavaScript `Math.max` of two numbers (NaN wins; +0 beats -0).
fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a > b || (a == b && b.is_sign_negative()) {
        a
    } else {
        b
    }
}
/// JavaScript `Math.min` of two numbers (NaN wins; -0 beats +0).
fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a < b || (a == b && a.is_sign_negative()) {
        a
    } else {
        b
    }
}
fn check_num(x: f64) -> R<f64> {
    if x.is_finite() {
        Ok(x)
    } else {
        Err(ErrCode::Num)
    }
}
/// The most steps a counting loop may take (more is #NUM!; v0 used to hang).
const MAX_STEPS: f64 = 1e7;

// =====================================================================
// Special functions
// =====================================================================

const LANCZOS: [f64; 9] = [
    0.99999999999980993,
    676.5203681218851,
    -1259.1392167224028,
    771.32342877765313,
    -176.61502916214059,
    12.507343278686905,
    -0.13857109526572012,
    9.9843695780195716e-6,
    1.5056327351493116e-7,
];
const LN_SQRT_2PI: f64 = 0.9189385332046727;

/// ln|Gamma(x)|
pub(crate) fn gammaln(x: f64) -> f64 {
    if x < 0.5 {
        return (PI / (PI * x).sin().abs()).ln() - gammaln(1.0 - x);
    }
    if x == 1.0 || x == 2.0 {
        return 0.0;
    }
    if x > 1e7 {
        return (x - 0.5) * x.ln() - x + LN_SQRT_2PI + 1.0 / (12.0 * x);
    }
    let x = x - 1.0;
    let mut a = LANCZOS[0];
    let t = x + 7.5;
    for i in 1..9 {
        a += LANCZOS[i] / (x + i as f64);
    }
    LN_SQRT_2PI + (x + 0.5) * t.ln() - t + a.ln()
}
pub(crate) fn gamma(x: f64) -> f64 {
    if x == x.floor() {
        if x <= 0.0 {
            return f64::NAN;
        }
        if x <= 171.0 {
            let mut f = 1.0;
            let mut i = 2.0;
            while i < x {
                f *= i;
                i += 1.0;
            }
            return f;
        }
        return f64::INFINITY;
    }
    if x < 0.5 {
        return PI / ((PI * x).sin() * gamma(1.0 - x));
    }
    if x > 171.7 {
        return f64::INFINITY;
    }
    let x = x - 1.0;
    let mut a = LANCZOS[0];
    let t = x + 7.5;
    for i in 1..9 {
        a += LANCZOS[i] / (x + i as f64);
    }
    let p = js_pow(t, (x + 0.5) / 2.0);
    (2.0 * PI).sqrt() * p * ((-t).exp() * p) * a
}

fn gamma_prefix(a: f64, x: f64) -> f64 {
    (-x + a * x.ln() - gammaln(a)).exp()
}
fn gser(a: f64, x: f64) -> f64 {
    let (mut ap, mut sum) = (a, 1.0 / a);
    let mut del = sum;
    for _ in 0..100_000 {
        ap += 1.0;
        del *= x / ap;
        sum += del;
        if del.abs() < sum.abs() * 1e-17 {
            break;
        }
    }
    sum * gamma_prefix(a, x)
}
fn gcf(a: f64, x: f64) -> f64 {
    const FPMIN: f64 = 1e-300;
    let mut b = x + 1.0 - a;
    let mut c = 1.0 / FPMIN;
    let mut d = 1.0 / b;
    let mut h = d;
    for i in 1..100_000 {
        let i = f64::from(i);
        let an = -i * (i - a);
        b += 2.0;
        d = an * d + b;
        if d.abs() < FPMIN {
            d = FPMIN;
        }
        c = b + an / c;
        if c.abs() < FPMIN {
            c = FPMIN;
        }
        d = 1.0 / d;
        let del = d * c;
        h *= del;
        if (del - 1.0).abs() < 1e-16 {
            break;
        }
    }
    gamma_prefix(a, x) * h
}
/// Regularized lower incomplete gamma P(a, x).
pub(crate) fn gamma_p(a: f64, x: f64) -> f64 {
    if x <= 0.0 {
        return 0.0;
    }
    if x < a + 1.0 {
        gser(a, x)
    } else {
        1.0 - gcf(a, x)
    }
}
/// Q(a, x) = 1 - P(a, x).
pub(crate) fn gamma_q(a: f64, x: f64) -> f64 {
    if x <= 0.0 {
        return 1.0;
    }
    if x < a + 1.0 {
        1.0 - gser(a, x)
    } else {
        gcf(a, x)
    }
}

fn betacf(x: f64, a: f64, b: f64) -> f64 {
    const FPMIN: f64 = 1e-300;
    let (qab, qap, qam) = (a + b, a + 1.0, a - 1.0);
    let mut c = 1.0;
    let mut d = 1.0 - qab * x / qap;
    if d.abs() < FPMIN {
        d = FPMIN;
    }
    d = 1.0 / d;
    let mut h = d;
    for m in 1..100_000 {
        let m = f64::from(m);
        let m2 = 2.0 * m;
        let mut aa = m * (b - m) * x / ((qam + m2) * (a + m2));
        d = 1.0 + aa * d;
        if d.abs() < FPMIN {
            d = FPMIN;
        }
        c = 1.0 + aa / c;
        if c.abs() < FPMIN {
            c = FPMIN;
        }
        d = 1.0 / d;
        h *= d * c;
        aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2));
        d = 1.0 + aa * d;
        if d.abs() < FPMIN {
            d = FPMIN;
        }
        c = 1.0 + aa / c;
        if c.abs() < FPMIN {
            c = FPMIN;
        }
        d = 1.0 / d;
        let del = d * c;
        h *= del;
        if (del - 1.0).abs() < 1e-16 {
            break;
        }
    }
    h
}
/// Regularized incomplete beta I_x(a, b), with y = 1 - x supplied for precision.
pub(crate) fn ibeta(x: f64, a: f64, b: f64, y: f64) -> f64 {
    if x <= 0.0 {
        return 0.0;
    }
    if y <= 0.0 {
        return 1.0;
    }
    let lbt = gammaln(a + b) - gammaln(a) - gammaln(b) + a * x.ln() + b * y.ln();
    if x < (a + 1.0) / (a + b + 2.0) {
        return lbt.exp() * betacf(x, a, b) / a;
    }
    1.0 - lbt.exp() * betacf(y, b, a) / b
}
/// Upper tail 1 - I_x(a, b) without cancellation.
fn ibetac(x: f64, a: f64, b: f64, y: f64) -> f64 {
    ibeta(y, b, a, x)
}

/// erf through the incomplete gamma function.
#[allow(dead_code)] // for ERF, with the engineering functions
pub(crate) fn erf(x: f64) -> f64 {
    if x == 0.0 {
        return 0.0;
    }
    let p = gamma_p(0.5, x * x);
    if x < 0.0 {
        -p
    } else {
        p
    }
}
/// erfc through the incomplete gamma function (accurate in both tails).
pub(crate) fn erfc(x: f64) -> f64 {
    if x == 0.0 {
        return 1.0;
    }
    if x < 0.0 {
        1.0 + gamma_p(0.5, x * x)
    } else {
        gamma_q(0.5, x * x)
    }
}

pub(crate) fn norm_pdf(z: f64) -> f64 {
    (-0.5 * z * z).exp() / (2.0 * PI).sqrt()
}
pub(crate) fn norm_cdf(z: f64) -> f64 {
    0.5 * erfc(-z / SQRT_2)
}
pub(crate) fn norm_inv(p: f64) -> f64 {
    const A: [f64; 6] = [
        -3.969683028665376e+01,
        2.209460984245205e+02,
        -2.759285104469687e+02,
        1.383577518672690e+02,
        -3.066479806614716e+01,
        2.506628277459239e+00,
    ];
    const B: [f64; 5] = [
        -5.447609879822406e+01,
        1.615858368580409e+02,
        -1.556989798598866e+02,
        6.680131188771972e+01,
        -1.328068155288572e+01,
    ];
    const C: [f64; 6] = [
        -7.784894002430293e-03,
        -3.223964580411365e-01,
        -2.400758277161838e+00,
        -2.549732539343734e+00,
        4.374664141464968e+00,
        2.938163982698783e+00,
    ];
    const D: [f64; 4] = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00, 3.754408661907416e+00];
    const PLOW: f64 = 0.02425;
    if p <= 0.0 || p >= 1.0 {
        return f64::NAN;
    }
    if p == 0.5 {
        return 0.0;
    }
    // Acklam's rational approximation, refined with Halley steps on erfc
    let tail = |q: f64| {
        (((((C[0] * q + C[1]) * q + C[2]) * q + C[3]) * q + C[4]) * q + C[5])
            / ((((D[0] * q + D[1]) * q + D[2]) * q + D[3]) * q + 1.0)
    };
    let mut x = if p < PLOW {
        tail((-2.0 * p.ln()).sqrt())
    } else if p <= 1.0 - PLOW {
        let q = p - 0.5;
        let r = q * q;
        (((((A[0] * r + A[1]) * r + A[2]) * r + A[3]) * r + A[4]) * r + A[5]) * q
            / (((((B[0] * r + B[1]) * r + B[2]) * r + B[3]) * r + B[4]) * r + 1.0)
    } else {
        -tail((-2.0 * (1.0 - p).ln()).sqrt())
    };
    for _ in 0..3 {
        // work in the smaller tail for precision
        let e = if p < 0.5 { norm_cdf(x) - p } else { (1.0 - p) - norm_cdf(-x) };
        let u = e * (2.0 * PI).sqrt() * (x * x / 2.0).exp();
        let nx = x - u / (1.0 + x * u / 2.0);
        if !nx.is_finite() {
            break;
        }
        x = nx;
    }
    x
}

/// Solves f(x) = target for monotone f on [lo, hi] (hi doubled until it brackets with `expand`).
fn solve(f: &dyn Fn(f64) -> f64, target: f64, mut lo: f64, mut hi: f64, inc: bool, expand: bool) -> f64 {
    if expand {
        let mut k = 0;
        while k < 2000 {
            k += 1;
            let v = f(hi);
            if if inc { v >= target } else { v <= target } {
                break;
            }
            lo = hi;
            hi *= 2.0;
            if !hi.is_finite() {
                return f64::NAN;
            }
        }
    }
    for _ in 0..3000 {
        let mid = lo + (hi - lo) / 2.0;
        if mid <= lo || mid >= hi {
            break;
        }
        let v = f(mid);
        if v == target {
            return mid;
        }
        if (v < target) == inc {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    lo + (hi - lo) / 2.0
}

// ---- distribution kernels ----
fn t_cdf(t: f64, v: f64) -> f64 {
    let x = v / (v + t * t);
    let y = t * t / (v + t * t);
    let tail = 0.5 * ibeta(x, v / 2.0, 0.5, y); // P(T > |t|)
    if t > 0.0 {
        1.0 - tail
    } else {
        tail
    }
}
fn t2_tail(t: f64, v: f64) -> f64 {
    let t = t.abs();
    ibeta(v / (v + t * t), v / 2.0, 0.5, t * t / (v + t * t))
}
fn t_pdf(t: f64, v: f64) -> f64 {
    (gammaln((v + 1.0) / 2.0) - gammaln(v / 2.0) - 0.5 * (v * PI).ln() - (v + 1.0) / 2.0 * (t * t / v).ln_1p()).exp()
}
fn t_inv_2t(p: f64, v: f64) -> f64 {
    if p >= 1.0 {
        return 0.0;
    }
    solve(&|t| t2_tail(t, v), p, 0.0, 1.0, false, true)
}
fn f_cdf(x: f64, d1: f64, d2: f64) -> f64 {
    if x <= 0.0 {
        return 0.0;
    }
    let den = d1 * x + d2;
    ibeta(d1 * x / den, d1 / 2.0, d2 / 2.0, d2 / den)
}
fn f_upper(x: f64, d1: f64, d2: f64) -> f64 {
    if x <= 0.0 {
        return 1.0;
    }
    let den = d1 * x + d2;
    ibetac(d1 * x / den, d1 / 2.0, d2 / 2.0, d2 / den)
}
fn f_pdf(x: f64, d1: f64, d2: f64) -> f64 {
    if x == 0.0 {
        return if d1 < 2.0 {
            f64::INFINITY
        } else if d1 == 2.0 {
            1.0
        } else {
            0.0
        };
    }
    (0.5 * d1 * (d1 * x).ln() + 0.5 * d2 * d2.ln()
        - 0.5 * (d1 + d2) * (d1 * x + d2).ln()
        - x.ln()
        - (gammaln(d1 / 2.0) + gammaln(d2 / 2.0) - gammaln((d1 + d2) / 2.0)))
    .exp()
}
fn gamma_pdf(x: f64, a: f64, b: f64) -> f64 {
    if x == 0.0 {
        return if a < 1.0 {
            f64::INFINITY
        } else if a == 1.0 {
            1.0 / b
        } else {
            0.0
        };
    }
    ((a - 1.0) * x.ln() - x / b - gammaln(a) - a * b.ln()).exp()
}
fn beta_pdf(x: f64, a: f64, b: f64) -> f64 {
    if x == 0.0 {
        return if a < 1.0 {
            f64::INFINITY
        } else if a == 1.0 {
            b
        } else {
            0.0
        };
    }
    if x == 1.0 {
        return if b < 1.0 {
            f64::INFINITY
        } else if b == 1.0 {
            a
        } else {
            0.0
        };
    }
    ((a - 1.0) * x.ln() + (b - 1.0) * (-x).ln_1p() - (gammaln(a) + gammaln(b) - gammaln(a + b))).exp()
}
fn ln_comb(n: f64, k: f64) -> f64 {
    gammaln(n + 1.0) - gammaln(k + 1.0) - gammaln(n - k + 1.0)
}
fn binom_pmf(k: f64, n: f64, p: f64) -> f64 {
    if k < 0.0 || k > n {
        return 0.0;
    }
    if p == 0.0 {
        return if k == 0.0 { 1.0 } else { 0.0 };
    }
    if p == 1.0 {
        return if k == n { 1.0 } else { 0.0 };
    }
    (ln_comb(n, k) + k * p.ln() + (n - k) * (-p).ln_1p()).exp()
}
fn binom_cdf(k: f64, n: f64, p: f64) -> f64 {
    if k < 0.0 {
        return 0.0;
    }
    if k >= n || p == 0.0 {
        return 1.0;
    }
    if p == 1.0 {
        return 0.0;
    }
    ibeta(1.0 - p, n - k, k + 1.0, p)
}
fn poisson_pmf(k: f64, m: f64) -> f64 {
    if m == 0.0 {
        return if k == 0.0 { 1.0 } else { 0.0 };
    }
    (k * m.ln() - m - gammaln(k + 1.0)).exp()
}

// =====================================================================
// Value collection & descriptive kernels
// =====================================================================

fn nums(c: &Ctx, a: &[Value]) -> R<Vec<f64>> {
    numbers(c, a, NumOpts::default())
}
fn nums_a(c: &Ctx, a: &[Value]) -> R<Vec<f64>> {
    numbers(c, a, NumOpts { text_as_zero: true, ..NumOpts::default() })
}

pub(crate) fn sum(xs: &[f64]) -> f64 {
    let mut s = 0.0;
    for x in xs {
        s += x;
    }
    s
}
pub(crate) fn mean(xs: &[f64]) -> R<f64> {
    if xs.is_empty() {
        return Err(ErrCode::Div0);
    }
    Ok(sum(xs) / xs.len() as f64)
}
fn devsq(xs: &[f64]) -> R<f64> {
    let m = mean(xs)?;
    let mut s = 0.0;
    for x in xs {
        let d = x - m;
        s += d * d;
    }
    Ok(s)
}
pub(crate) fn variance(xs: &[f64], sample: bool) -> R<f64> {
    let len = xs.len();
    if len < if sample { 2 } else { 1 } {
        return Err(ErrCode::Div0);
    }
    Ok(devsq(xs)? / (if sample { len - 1 } else { len }) as f64)
}
/// Ascending, stable, -0 and 0 equal (JavaScript `sort((a, b) => a - b)`).
fn sorted(xs: &[f64]) -> Vec<f64> {
    let mut s = xs.to_vec();
    s.sort_by(|a, b| a.partial_cmp(b).unwrap_or(Ordering::Equal));
    s
}
pub(crate) fn median(xs: &[f64]) -> R<f64> {
    if xs.is_empty() {
        return Err(ErrCode::Num);
    }
    let s = sorted(xs);
    let (len, h) = (s.len(), s.len() >> 1);
    Ok(if len % 2 == 1 { s[h] } else { (s[h - 1] + s[h]) / 2.0 })
}
/// The key a JavaScript Map gives a number (-0 and 0 are one key).
fn key(x: f64) -> u64 {
    (x + 0.0).to_bits()
}
fn modes(xs: &[f64]) -> R<Vec<f64>> {
    let mut counts: HashMap<u64, usize> = HashMap::new();
    let mut best = 1;
    for &x in xs {
        let c = counts.entry(key(x)).or_insert(0);
        *c += 1;
        best = best.max(*c);
    }
    if best < 2 {
        return Err(ErrCode::NA);
    }
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for &x in xs {
        if counts[&key(x)] == best && seen.insert(key(x)) {
            out.push(x);
        }
    }
    Ok(out)
}
pub(crate) fn mode_sngl(xs: &[f64]) -> R<f64> {
    Ok(modes(xs)?[0])
}
fn kth(xs: &[f64], k: f64, largest: bool) -> R<f64> {
    let k = r15(k).ceil();
    if xs.is_empty() || k < 1.0 || k > xs.len() as f64 {
        return Err(ErrCode::Num);
    }
    let s = sorted(xs);
    let k = k as usize;
    Ok(if largest { s[s.len() - k] } else { s[k - 1] })
}
pub(crate) fn large(xs: &[f64], k: f64) -> R<f64> {
    kth(xs, k, true)
}
pub(crate) fn small(xs: &[f64], k: f64) -> R<f64> {
    kth(xs, k, false)
}
pub(crate) fn pct_inc(xs: &[f64], k: f64) -> R<f64> {
    if xs.is_empty() || !(0.0..=1.0).contains(&k) {
        return Err(ErrCode::Num);
    }
    let s = sorted(xs);
    let pos = k * (s.len() - 1) as f64;
    let lo = pos.floor();
    let f = pos - lo;
    let lo = lo as usize;
    Ok(if lo + 1 < s.len() { s[lo] + f * (s[lo + 1] - s[lo]) } else { s[lo] })
}
pub(crate) fn pct_exc(xs: &[f64], k: f64) -> R<f64> {
    let len = xs.len();
    if len == 0 || k <= 0.0 || k >= 1.0 {
        return Err(ErrCode::Num);
    }
    let pos = k * (len + 1) as f64;
    if pos < 1.0 || pos > len as f64 {
        return Err(ErrCode::Num);
    }
    let s = sorted(xs);
    let lo = pos.floor();
    let f = pos - lo;
    let lo = lo as usize;
    Ok(if lo < len { s[lo - 1] + f * (s[lo] - s[lo - 1]) } else { s[lo - 1] })
}
pub(crate) fn quart_inc(xs: &[f64], q: f64) -> R<f64> {
    let q = q.trunc();
    if !(0.0..=4.0).contains(&q) {
        return Err(ErrCode::Num);
    }
    pct_inc(xs, q / 4.0)
}
pub(crate) fn quart_exc(xs: &[f64], q: f64) -> R<f64> {
    let q = q.trunc();
    if q <= 0.0 || q >= 4.0 {
        return Err(ErrCode::Num);
    }
    pct_exc(xs, q / 4.0)
}
pub(crate) fn product(xs: &[f64]) -> f64 {
    if xs.is_empty() {
        return 0.0;
    }
    let mut p = 1.0;
    for x in xs {
        p *= x;
    }
    p
}
pub(crate) fn max_of(xs: &[f64]) -> f64 {
    let mut m = f64::NEG_INFINITY;
    for &x in xs {
        if x > m {
            m = x;
        }
    }
    if xs.is_empty() {
        0.0
    } else {
        m
    }
}
pub(crate) fn min_of(xs: &[f64]) -> f64 {
    let mut m = f64::INFINITY;
    for &x in xs {
        if x < m {
            m = x;
        }
    }
    if xs.is_empty() {
        0.0
    } else {
        m
    }
}
pub(crate) fn stdev(xs: &[f64], sample: bool) -> R<f64> {
    Ok(variance(xs, sample)?.sqrt())
}

// ---- descriptive functions ----

fn median_fn(a: &[Value], c: &Ctx) -> R {
    n(median(&nums(c, a)?)?)
}
fn mode_sngl_fn(a: &[Value], c: &Ctx) -> R {
    n(mode_sngl(&nums(c, a)?)?)
}
fn mode_mult(a: &[Value], c: &Ctx) -> R {
    let m = modes(&nums(c, a)?)?;
    Ok(Value::arr(Matrix { rows: m.len(), cols: 1, cells: m.into_iter().map(Value::Num).collect() }))
}
fn averagea(a: &[Value], c: &Ctx) -> R {
    n(mean(&nums_a(c, a)?)?)
}
fn maxa(a: &[Value], c: &Ctx) -> R {
    n(max_of(&nums_a(c, a)?))
}
fn mina(a: &[Value], c: &Ctx) -> R {
    n(min_of(&nums_a(c, a)?))
}
fn stdev_s(a: &[Value], c: &Ctx) -> R {
    n(variance(&nums(c, a)?, true)?.sqrt())
}
fn stdev_p(a: &[Value], c: &Ctx) -> R {
    n(variance(&nums(c, a)?, false)?.sqrt())
}
fn var_s(a: &[Value], c: &Ctx) -> R {
    n(variance(&nums(c, a)?, true)?)
}
fn var_p(a: &[Value], c: &Ctx) -> R {
    n(variance(&nums(c, a)?, false)?)
}
fn stdeva(a: &[Value], c: &Ctx) -> R {
    n(variance(&nums_a(c, a)?, true)?.sqrt())
}
fn stdevpa(a: &[Value], c: &Ctx) -> R {
    n(variance(&nums_a(c, a)?, false)?.sqrt())
}
fn vara(a: &[Value], c: &Ctx) -> R {
    n(variance(&nums_a(c, a)?, true)?)
}
fn varpa(a: &[Value], c: &Ctx) -> R {
    n(variance(&nums_a(c, a)?, false)?)
}
fn devsq_fn(a: &[Value], c: &Ctx) -> R {
    let xs = nums(c, a)?;
    if xs.is_empty() {
        return Err(ErrCode::Num);
    }
    n(devsq(&xs)?)
}
fn avedev(a: &[Value], c: &Ctx) -> R {
    let xs = nums(c, a)?;
    if xs.is_empty() {
        return Err(ErrCode::Num);
    }
    let m = mean(&xs)?;
    let mut s = 0.0;
    for x in &xs {
        s += (x - m).abs();
    }
    n(s / xs.len() as f64)
}
fn geomean(a: &[Value], c: &Ctx) -> R {
    let xs = nums(c, a)?;
    if xs.is_empty() {
        return Err(ErrCode::Num);
    }
    let mut s = 0.0;
    for &x in &xs {
        if x <= 0.0 {
            return Err(ErrCode::Num);
        }
        s += x.ln();
    }
    n((s / xs.len() as f64).exp())
}
fn harmean(a: &[Value], c: &Ctx) -> R {
    let xs = nums(c, a)?;
    if xs.is_empty() {
        return Err(ErrCode::Num);
    }
    let mut s = 0.0;
    for &x in &xs {
        if x <= 0.0 {
            return Err(ErrCode::Num);
        }
        s += 1.0 / x;
    }
    n(xs.len() as f64 / s)
}
fn kurt(a: &[Value], c: &Ctx) -> R {
    let xs = nums(c, a)?;
    let len = xs.len() as f64;
    if len < 4.0 {
        return Err(ErrCode::Div0);
    }
    let (m, sd) = (mean(&xs)?, variance(&xs, true)?.sqrt());
    if sd == 0.0 {
        return Err(ErrCode::Div0);
    }
    let mut s = 0.0;
    for x in &xs {
        s += js_pow((x - m) / sd, 4.0);
    }
    n(len * (len + 1.0) / ((len - 1.0) * (len - 2.0) * (len - 3.0)) * s
        - 3.0 * (len - 1.0) * (len - 1.0) / ((len - 2.0) * (len - 3.0)))
}
fn skew(a: &[Value], c: &Ctx) -> R {
    let xs = nums(c, a)?;
    let len = xs.len() as f64;
    if len < 3.0 {
        return Err(ErrCode::Div0);
    }
    let (m, sd) = (mean(&xs)?, variance(&xs, true)?.sqrt());
    if sd == 0.0 {
        return Err(ErrCode::Div0);
    }
    let mut s = 0.0;
    for x in &xs {
        s += js_pow((x - m) / sd, 3.0);
    }
    n(len / ((len - 1.0) * (len - 2.0)) * s)
}
fn skew_p(a: &[Value], c: &Ctx) -> R {
    let xs = nums(c, a)?;
    let len = xs.len() as f64;
    if len < 1.0 {
        return Err(ErrCode::Div0);
    }
    let (m, sd) = (mean(&xs)?, variance(&xs, false)?.sqrt());
    if sd == 0.0 {
        return Err(ErrCode::Div0);
    }
    let mut s = 0.0;
    for x in &xs {
        s += js_pow((x - m) / sd, 3.0);
    }
    n(s / len)
}
fn standardize(a: &[Value], c: &Ctx) -> R {
    let (x, m, sd) = (arg(c, a, 0)?, arg(c, a, 1)?, arg(c, a, 2)?);
    if sd <= 0.0 {
        return Err(ErrCode::Num);
    }
    n((x - m) / sd)
}
fn trimmean(a: &[Value], c: &Ctx) -> R {
    let xs = nums(c, &a[..1])?;
    let p = arg(c, a, 1)?;
    if !(0.0..1.0).contains(&p) || xs.is_empty() {
        return Err(ErrCode::Num);
    }
    let k = (r15(xs.len() as f64 * p) / 2.0).floor() as usize;
    let s = sorted(&xs);
    n(mean(&s[k..xs.len() - k])?)
}

// ---- order statistics ----

fn first_nums(c: &Ctx, a: &[Value]) -> R<Vec<f64>> {
    nums(c, &a[..1])
}
fn large_fn(a: &[Value], c: &Ctx) -> R {
    n(kth(&first_nums(c, a)?, arg(c, a, 1)?, true)?)
}
fn small_fn(a: &[Value], c: &Ctx) -> R {
    n(kth(&first_nums(c, a)?, arg(c, a, 1)?, false)?)
}
fn percentile_inc(a: &[Value], c: &Ctx) -> R {
    n(pct_inc(&first_nums(c, a)?, arg(c, a, 1)?)?)
}
fn percentile_exc(a: &[Value], c: &Ctx) -> R {
    n(pct_exc(&first_nums(c, a)?, arg(c, a, 1)?)?)
}
fn quartile_inc(a: &[Value], c: &Ctx) -> R {
    n(quart_inc(&first_nums(c, a)?, arg(c, a, 1)?)?)
}
fn quartile_exc(a: &[Value], c: &Ctx) -> R {
    n(quart_exc(&first_nums(c, a)?, arg(c, a, 1)?)?)
}

fn rank_args(a: &[Value], c: &Ctx) -> R<(f64, f64)> {
    let x = arg(c, a, 0)?;
    if let Value::Err(e) = &a[1] {
        return Err(*e);
    }
    let xs = nums(c, &a[1..2])?;
    let asc = if is_missing(a.get(2)) { false } else { arg(c, a, 2)? != 0.0 };
    let (mut less, mut greater, mut eq) = (0.0, 0.0, 0.0);
    for v in xs {
        if v == x {
            eq += 1.0;
        } else if v < x {
            less += 1.0;
        } else {
            greater += 1.0;
        }
    }
    if eq == 0.0 {
        return Err(ErrCode::NA);
    }
    Ok(((if asc { less } else { greater }) + 1.0, eq))
}
fn rank_eq(a: &[Value], c: &Ctx) -> R {
    n(rank_args(a, c)?.0)
}
fn rank_avg(a: &[Value], c: &Ctx) -> R {
    let (first, eq) = rank_args(a, c)?;
    n(first + (eq - 1.0) / 2.0)
}

fn percent_rank(a: &[Value], c: &Ctx, inclusive: bool) -> R {
    let xs = sorted(&first_nums(c, a)?);
    let x = arg(c, a, 1)?;
    let sig = if is_missing(a.get(2)) { 3.0 } else { int_arg(c, a, 2)? };
    if sig < 1.0 {
        return Err(ErrCode::Num);
    }
    let len = xs.len();
    if len == 0 {
        return Err(ErrCode::Num);
    }
    if x < xs[0] || x > xs[len - 1] {
        return Err(ErrCode::NA);
    }
    let res = if len == 1 {
        1.0
    } else {
        let mut i = 0;
        while i < len && xs[i] < x {
            i += 1;
        }
        let (fi, fl) = (i as f64, len as f64);
        if xs[i] == x {
            if inclusive {
                fi / (fl - 1.0)
            } else {
                (fi + 1.0) / (fl + 1.0)
            }
        } else {
            // xs[i-1] < x < xs[i]
            let f = (x - xs[i - 1]) / (xs[i] - xs[i - 1]);
            if inclusive {
                (fi - 1.0 + f) / (fl - 1.0)
            } else {
                (fi + f) / (fl + 1.0)
            }
        }
    };
    let p = js_pow(10.0, sig);
    n(r15(res * p).floor() / p)
}
fn percentrank_inc(a: &[Value], c: &Ctx) -> R {
    percent_rank(a, c, true)
}
fn percentrank_exc(a: &[Value], c: &Ctx) -> R {
    percent_rank(a, c, false)
}

fn frequency(a: &[Value], c: &Ctx) -> R {
    let data = nums(c, &a[..1])?;
    let bins = nums(c, &a[1..2])?;
    let mut order: Vec<usize> = (0..bins.len()).collect();
    order.sort_by(|&i, &j| bins[i].partial_cmp(&bins[j]).unwrap_or(Ordering::Equal).then(i.cmp(&j)));
    let mut counts = vec![0.0; bins.len() + 1];
    let sb: Vec<f64> = order.iter().map(|&i| bins[i]).collect();
    for x in data {
        // first sorted bin >= x
        let (mut lo, mut hi) = (0, sb.len());
        while lo < hi {
            let m = (lo + hi) >> 1;
            if sb[m] < x {
                lo = m + 1;
            } else {
                hi = m;
            }
        }
        if lo == sb.len() {
            counts[bins.len()] += 1.0;
        } else {
            counts[order[lo]] += 1.0;
        }
    }
    Ok(Value::arr(Matrix { rows: counts.len(), cols: 1, cells: counts.into_iter().map(Value::Num).collect() }))
}

fn prob(a: &[Value], c: &Ctx) -> R {
    let (xm, pm) = (flatten(c, &a[0]), flatten(c, &a[1]));
    if xm.len() != pm.len() {
        return Err(ErrCode::NA);
    }
    let lo = arg(c, a, 2)?;
    let hi = if is_missing(a.get(3)) { lo } else { arg(c, a, 3)? };
    let (mut total, mut s) = (0.0, 0.0);
    for (x, p) in xm.iter().zip(&pm) {
        if let Value::Err(e) = x {
            return Err(*e);
        }
        if let Value::Err(e) = p {
            return Err(*e);
        }
        let (Value::Num(x), Value::Num(p)) = (x, p) else { continue };
        if *p < 0.0 || *p > 1.0 {
            return Err(ErrCode::Num);
        }
        total += p;
        if x >= &lo && x <= &hi {
            s += p;
        }
    }
    if (total - 1.0).abs() > 1e-7 {
        return Err(ErrCode::Num);
    }
    n(s)
}

// ---- paired data ----

fn pair_data(c: &Ctx, a1: &Value, a2: &Value) -> R<(Vec<f64>, Vec<f64>)> {
    if let Value::Err(e) = a1 {
        return Err(*e);
    }
    if let Value::Err(e) = a2 {
        return Err(*e);
    }
    let (x, y) = (flatten(c, a1), flatten(c, a2));
    if x.len() != y.len() {
        return Err(ErrCode::NA);
    }
    let (mut xs, mut ys) = (Vec::new(), Vec::new());
    for (p, q) in x.iter().zip(&y) {
        if let Value::Err(e) = p {
            return Err(*e);
        }
        if let Value::Err(e) = q {
            return Err(*e);
        }
        if let (Value::Num(p), Value::Num(q)) = (p, q) {
            xs.push(*p);
            ys.push(*q);
        }
    }
    Ok((xs, ys))
}
struct Moments {
    n: f64,
    mx: f64,
    my: f64,
    sxx: f64,
    syy: f64,
    sxy: f64,
}
fn moments((x, y): &(Vec<f64>, Vec<f64>)) -> R<Moments> {
    if x.is_empty() {
        return Err(ErrCode::Div0);
    }
    let len = x.len() as f64;
    let (mx, my) = (sum(x) / len, sum(y) / len);
    let (mut sxx, mut syy, mut sxy) = (0.0, 0.0, 0.0);
    for (p, q) in x.iter().zip(y) {
        let (dx, dy) = (p - mx, q - my);
        sxx += dx * dx;
        syy += dy * dy;
        sxy += dx * dy;
    }
    Ok(Moments { n: len, mx, my, sxx, syy, sxy })
}
fn correl_of(a: &[Value], c: &Ctx) -> R<f64> {
    let m = moments(&pair_data(c, &a[0], &a[1])?)?;
    if m.sxx == 0.0 || m.syy == 0.0 {
        return Err(ErrCode::Div0);
    }
    Ok(m.sxy / (m.sxx * m.syy).sqrt())
}
fn correl(a: &[Value], c: &Ctx) -> R {
    n(correl_of(a, c)?)
}
fn rsq(a: &[Value], c: &Ctx) -> R {
    let r = correl_of(a, c)?;
    n(r * r)
}
fn covariance_p(a: &[Value], c: &Ctx) -> R {
    let m = moments(&pair_data(c, &a[0], &a[1])?)?;
    n(m.sxy / m.n)
}
fn covariance_s(a: &[Value], c: &Ctx) -> R {
    let m = moments(&pair_data(c, &a[0], &a[1])?)?;
    if m.n < 2.0 {
        return Err(ErrCode::Div0);
    }
    n(m.sxy / (m.n - 1.0))
}
/// (moments, slope) of known_y's `ys` against known_x's `xs`.
fn slope_of(c: &Ctx, ys: &Value, xs: &Value) -> R<(Moments, f64)> {
    let m = moments(&pair_data(c, xs, ys)?)?;
    if m.sxx == 0.0 {
        return Err(ErrCode::Div0);
    }
    let slope = m.sxy / m.sxx;
    Ok((m, slope))
}
fn slope(a: &[Value], c: &Ctx) -> R {
    n(slope_of(c, &a[0], &a[1])?.1)
}
fn intercept(a: &[Value], c: &Ctx) -> R {
    let (m, s) = slope_of(c, &a[0], &a[1])?;
    n(m.my - s * m.mx)
}
fn steyx(a: &[Value], c: &Ctx) -> R {
    let m = moments(&pair_data(c, &a[1], &a[0])?)?;
    if m.n < 3.0 || m.sxx == 0.0 {
        return Err(ErrCode::Div0);
    }
    n(((m.syy - m.sxy * m.sxy / m.sxx) / (m.n - 2.0)).sqrt())
}
fn forecast(a: &[Value], c: &Ctx) -> R {
    let x = arg(c, a, 0)?;
    let (m, s) = slope_of(c, &a[1], &a[2])?;
    n(m.my - s * m.mx + s * x)
}

// ---- linear regression (LINEST/LOGEST/TREND/GROWTH) ----

fn num_matrix(c: &Ctx, v: &Value) -> R<Vec<Vec<f64>>> {
    if let Value::Err(e) = v {
        return Err(*e);
    }
    let m = matrix(c, v);
    (0..m.rows)
        .map(|i| {
            m.row(i)
                .iter()
                .map(|x| match x {
                    Value::Err(e) => Err(*e),
                    Value::Num(n) => Ok(*n),
                    _ => Err(ErrCode::Value),
                })
                .collect()
        })
        .collect()
}
#[derive(PartialEq, Eq, Clone, Copy)]
enum Orient {
    Row,
    Col,
    Mat,
}
struct RegData {
    y: Vec<f64>,
    x: Vec<Vec<f64>>,
    k: usize,
    n: usize,
    orient: Orient,
}
/// known_y / known_x as y (n) and X (n x k) plus orientation.
fn reg_data(c: &Ctx, y_arg: &Value, x_arg: Option<&Value>, log_y: bool) -> R<RegData> {
    let ym = num_matrix(c, y_arg)?;
    let (rr, cc) = (ym.len(), ym[0].len());
    let orient = if rr == 1 && cc > 1 {
        Orient::Row
    } else if cc == 1 {
        Orient::Col
    } else {
        Orient::Mat
    };
    let mut y: Vec<f64> = ym.iter().flatten().copied().collect();
    let len = y.len();
    if log_y {
        for v in &mut y {
            if *v <= 0.0 {
                return Err(ErrCode::Num);
            }
            *v = v.ln();
        }
    }
    let Some(x_arg) = x_arg.filter(|v| !matches!(v, Value::Missing)) else {
        let x = (0..len).map(|i| vec![(i + 1) as f64]).collect();
        return Ok(RegData { y, x, k: 1, n: len, orient });
    };
    let xm = num_matrix(c, x_arg)?;
    let (xr, xc) = (xm.len(), xm[0].len());
    let (k, x) = if orient == Orient::Col && xr == len {
        (xc, xm.clone())
    } else if orient == Orient::Row && xc == len {
        (xr, (0..len).map(|i| (0..xr).map(|j| xm[j][i]).collect()).collect())
    } else if xr * xc == len && (xr == 1 || xc == 1 || (xr == rr && xc == cc)) {
        (1, xm.iter().flatten().map(|v| vec![*v]).collect())
    } else {
        return Err(ErrCode::Ref);
    };
    Ok(RegData { y, x, k, n: len, orient })
}
struct Reg_ {
    coef: Vec<f64>,
    b: f64,
    a: Vec<Vec<f64>>,
    dropped: Vec<bool>,
    ssresid: f64,
    sst: f64,
    k_eff: usize,
    mx: Vec<f64>,
    n: f64,
}
/// Least squares via the sweep operator on (centred) normal equations.
fn regress(d: &RegData, use_const: bool) -> Reg_ {
    let (len, k) = (d.n, d.k);
    let mut mx = vec![0.0; k];
    let mut my = 0.0;
    if use_const {
        for i in 0..len {
            my += d.y[i];
            for j in 0..k {
                mx[j] += d.x[i][j];
            }
        }
        my /= len as f64;
        for v in &mut mx {
            *v /= len as f64;
        }
    }
    // augmented cross-product matrix (k+1)x(k+1)
    let mut a = vec![vec![0.0; k + 1]; k + 1];
    for r in 0..len {
        let mut v: Vec<f64> = (0..k).map(|j| d.x[r][j] - mx[j]).collect();
        v.push(d.y[r] - my);
        for i in 0..=k {
            for j in 0..=k {
                a[i][j] += v[i] * v[j];
            }
        }
    }
    let diag: Vec<f64> = (0..=k).map(|i| a[i][i]).collect();
    let sst = a[k][k];
    let mut dropped = vec![false; k];
    for p in 0..k {
        let dd = a[p][p];
        if !(dd.abs() > 1e-13 * js_max(diag[p], 1e-300)) || diag[p] == 0.0 {
            dropped[p] = true;
            continue;
        }
        for i in 0..=k {
            if i == p {
                continue;
            }
            for j in 0..=k {
                if j != p {
                    let t = a[i][p] * a[p][j] / dd;
                    a[i][j] -= t;
                }
            }
        }
        for i in 0..=k {
            if i != p {
                a[i][p] /= dd;
                a[p][i] /= dd;
            }
        }
        a[p][p] = -1.0 / dd;
    }
    let coef: Vec<f64> = (0..k).map(|j| if dropped[j] { 0.0 } else { a[j][k] }).collect();
    let mut b = 0.0;
    if use_const {
        b = my;
        for j in 0..k {
            b -= coef[j] * mx[j];
        }
    }
    let ssresid = js_max(0.0, a[k][k]);
    let k_eff = dropped.iter().filter(|x| !**x).count();
    Reg_ { coef, b, a, dropped, ssresid, sst, k_eff, mx, n: len as f64 }
}
fn linest_result(d: &RegData, use_const: bool, stats: bool, log_mode: bool) -> R {
    let r = regress(d, use_const);
    let k = d.k;
    let mut row1: Vec<Value> =
        (0..k).rev().map(|j| Value::Num(if log_mode { r.coef[j].exp() } else { r.coef[j] })).collect();
    row1.push(Value::Num(if log_mode { r.b.exp() } else { r.b }));
    if !stats {
        return Ok(Value::arr(Matrix::from_rows(vec![row1])));
    }
    let df = r.n - r.k_eff as f64 - if use_const { 1.0 } else { 0.0 };
    let ssreg = r.sst - r.ssresid;
    let na = Value::Err(ErrCode::NA);
    let num_err = Value::Err(ErrCode::Num);
    let fill = |p: Value, q: Value| {
        let mut row = vec![p, q];
        while row.len() < k + 1 {
            row.push(na.clone());
        }
        row.truncate(k + 1);
        row
    };
    if df < 0.0 {
        return Err(ErrCode::Num);
    }
    let sey2 = if df > 0.0 { r.ssresid / df } else { f64::NAN };
    let sey = sey2.sqrt();
    let mut row2: Vec<Value> = (0..k)
        .rev()
        .map(|j| {
            if r.dropped[j] {
                Value::Num(0.0)
            } else if df > 0.0 {
                Value::Num((-r.a[j][j] * sey2).sqrt())
            } else {
                num_err.clone()
            }
        })
        .collect();
    if use_const {
        // var(b) = sey2 * (1/n + mx' (Xc'Xc)^-1 mx)
        let mut q = 1.0 / r.n;
        for i in 0..k {
            for j in 0..k {
                if !r.dropped[i] && !r.dropped[j] {
                    q += r.mx[i] * -r.a[i][j] * r.mx[j];
                }
            }
        }
        row2.push(if df > 0.0 { Value::Num((q * sey2).sqrt()) } else { num_err.clone() });
    } else {
        row2.push(na.clone());
    }
    let r2 = if r.sst == 0.0 { num_err.clone() } else { Value::Num(ssreg / r.sst) };
    let f = if df > 0.0 && r.k_eff > 0 {
        if r.ssresid == 0.0 {
            num_err.clone()
        } else {
            Value::Num((ssreg / r.k_eff as f64) / (r.ssresid / df))
        }
    } else {
        num_err.clone()
    };
    let out = vec![
        row1,
        row2,
        fill(r2, if df > 0.0 { Value::Num(sey) } else { num_err }),
        fill(f, Value::Num(df)),
        fill(Value::Num(ssreg), Value::Num(r.ssresid)),
    ];
    Ok(Value::arr(Matrix::from_rows(out)))
}
fn opt_bool(c: &Ctx, a: &[Value], i: usize, dflt: bool) -> R<bool> {
    if is_missing(a.get(i)) {
        Ok(dflt)
    } else {
        boolean(c, a.get(i), None)
    }
}
fn linest(a: &[Value], c: &Ctx) -> R {
    let d = reg_data(c, &a[0], a.get(1), false)?;
    linest_result(&d, opt_bool(c, a, 2, true)?, opt_bool(c, a, 3, false)?, false)
}
fn logest(a: &[Value], c: &Ctx) -> R {
    let d = reg_data(c, &a[0], a.get(1), true)?;
    linest_result(&d, opt_bool(c, a, 2, true)?, opt_bool(c, a, 3, false)?, true)
}
fn trend_of(a: &[Value], c: &Ctx, log_mode: bool) -> R {
    let d = reg_data(c, &a[0], a.get(1), log_mode)?;
    let use_const = opt_bool(c, a, 3, true)?;
    let r = regress(&d, use_const);
    let pred = |xs: &[f64]| {
        let mut v = r.b;
        for j in 0..d.k {
            v += r.coef[j] * xs[j];
        }
        Value::Num(if log_mode { v.exp() } else { v })
    };
    let nx = if is_missing(a.get(2)) {
        if is_missing(a.get(1)) {
            let (rows, cols) = dims(&a[0]);
            let mut k = 0.0;
            (0..rows)
                .map(|_| {
                    (0..cols)
                        .map(|_| {
                            k += 1.0;
                            k
                        })
                        .collect()
                })
                .collect()
        } else {
            num_matrix(c, &a[1])?
        }
    } else {
        num_matrix(c, &a[2])?
    };
    if d.k == 1 {
        return Ok(Value::arr(Matrix::from_rows(
            nx.iter().map(|row| row.iter().map(|x| pred(&[*x])).collect()).collect(),
        )));
    }
    if d.orient == Orient::Col {
        if nx[0].len() != d.k {
            return Err(ErrCode::Ref);
        }
        return Ok(Value::arr(Matrix::from_rows(nx.iter().map(|row| vec![pred(row)]).collect())));
    }
    if nx.len() != d.k {
        return Err(ErrCode::Ref);
    }
    let out = (0..nx[0].len()).map(|j| pred(&(0..d.k).map(|i| nx[i][j]).collect::<Vec<_>>())).collect();
    Ok(Value::arr(Matrix::from_rows(vec![out])))
}
fn trend(a: &[Value], c: &Ctx) -> R {
    trend_of(a, c, false)
}
fn growth(a: &[Value], c: &Ctx) -> R {
    trend_of(a, c, true)
}

// =====================================================================
// Distributions
// =====================================================================

// ---- normal ----
fn norm_dist(a: &[Value], c: &Ctx) -> R {
    let (x, m, sd, cu) = (arg(c, a, 0)?, arg(c, a, 1)?, arg(c, a, 2)?, cum(c, a, 3)?);
    if sd <= 0.0 {
        return Err(ErrCode::Num);
    }
    let z = (x - m) / sd;
    n(if cu { norm_cdf(z) } else { norm_pdf(z) / sd })
}
fn norm_inv_fn(a: &[Value], c: &Ctx) -> R {
    let (p, m, sd) = (arg(c, a, 0)?, arg(c, a, 1)?, arg(c, a, 2)?);
    if p <= 0.0 || p >= 1.0 || sd <= 0.0 {
        return Err(ErrCode::Num);
    }
    n(m + sd * norm_inv(p))
}
fn norm_s_dist(a: &[Value], c: &Ctx) -> R {
    let z = arg(c, a, 0)?;
    n(if cum(c, a, 1)? { norm_cdf(z) } else { norm_pdf(z) })
}
fn normsdist(a: &[Value], c: &Ctx) -> R {
    n(norm_cdf(arg(c, a, 0)?))
}
fn norm_s_inv(a: &[Value], c: &Ctx) -> R {
    let p = arg(c, a, 0)?;
    if p <= 0.0 || p >= 1.0 {
        return Err(ErrCode::Num);
    }
    n(norm_inv(p))
}
fn phi(a: &[Value], c: &Ctx) -> R {
    n(norm_pdf(arg(c, a, 0)?))
}
fn gauss(a: &[Value], c: &Ctx) -> R {
    let z = arg(c, a, 0)?;
    n(if z < 0.0 { -(0.5 - norm_cdf(z)) } else { 0.5 - norm_cdf(-z) })
}
fn fisher(a: &[Value], c: &Ctx) -> R {
    let x = arg(c, a, 0)?;
    if x <= -1.0 || x >= 1.0 {
        return Err(ErrCode::Num);
    }
    n(0.5 * ((1.0 + x) / (1.0 - x)).ln())
}
fn fisherinv(a: &[Value], c: &Ctx) -> R {
    let e = (2.0 * arg(c, a, 0)?).exp();
    n((e - 1.0) / (e + 1.0))
}

// ---- lognormal ----
fn lognorm_dist(a: &[Value], c: &Ctx) -> R {
    let (x, m, sd, cu) = (arg(c, a, 0)?, arg(c, a, 1)?, arg(c, a, 2)?, cum(c, a, 3)?);
    if x <= 0.0 || sd <= 0.0 {
        return Err(ErrCode::Num);
    }
    let z = (x.ln() - m) / sd;
    n(if cu { norm_cdf(z) } else { norm_pdf(z) / (x * sd) })
}
fn lognormdist(a: &[Value], c: &Ctx) -> R {
    let (x, m, sd) = (arg(c, a, 0)?, arg(c, a, 1)?, arg(c, a, 2)?);
    if x <= 0.0 || sd <= 0.0 {
        return Err(ErrCode::Num);
    }
    n(norm_cdf((x.ln() - m) / sd))
}
fn log_inv(a: &[Value], c: &Ctx) -> R {
    let (p, m, sd) = (arg(c, a, 0)?, arg(c, a, 1)?, arg(c, a, 2)?);
    if p <= 0.0 || p >= 1.0 || sd <= 0.0 {
        return Err(ErrCode::Num);
    }
    n((m + sd * norm_inv(p)).exp())
}

// ---- binomial family ----
fn binom_dist(a: &[Value], c: &Ctx) -> R {
    let (k, nn, p, cu) = (int_arg(c, a, 0)?, int_arg(c, a, 1)?, arg(c, a, 2)?, cum(c, a, 3)?);
    if k < 0.0 || k > nn || !(0.0..=1.0).contains(&p) {
        return Err(ErrCode::Num);
    }
    n(if cu { binom_cdf(k, nn, p) } else { binom_pmf(k, nn, p) })
}
fn binom_dist_range(a: &[Value], c: &Ctx) -> R {
    let (nn, p, s) = (int_arg(c, a, 0)?, arg(c, a, 1)?, int_arg(c, a, 2)?);
    let s2 = if is_missing(a.get(3)) { s } else { int_arg(c, a, 3)? };
    if nn < 0.0 || !(0.0..=1.0).contains(&p) || s < 0.0 || s > nn || s2 < s || s2 > nn {
        return Err(ErrCode::Num);
    }
    if s2 - s >= MAX_STEPS {
        return Err(ErrCode::Num);
    }
    let mut t = 0.0;
    let mut k = s;
    while k <= s2 {
        t += binom_pmf(k, nn, p);
        k += 1.0;
    }
    n(t)
}
fn binom_inv(a: &[Value], c: &Ctx) -> R {
    let (nn, p, alpha) = (int_arg(c, a, 0)?, arg(c, a, 1)?, arg(c, a, 2)?);
    if nn < 0.0 || !(0.0..=1.0).contains(&p) || !(0.0..=1.0).contains(&alpha) {
        return Err(ErrCode::Num);
    }
    let mut cu = 0.0;
    let mut k = 0.0;
    while k <= nn {
        if k >= MAX_STEPS {
            return Err(ErrCode::Num);
        }
        cu += binom_pmf(k, nn, p);
        if cu >= alpha * (1.0 - 1e-15) {
            return n(k);
        }
        k += 1.0;
    }
    n(nn)
}
fn neg_binom(a: &[Value], c: &Ctx, cumulative: bool) -> R {
    let (f, s, p) = (int_arg(c, a, 0)?, int_arg(c, a, 1)?, arg(c, a, 2)?);
    if !(0.0..=1.0).contains(&p) || f < 0.0 || s < 1.0 {
        return Err(ErrCode::Num);
    }
    if cumulative {
        return n(ibeta(p, s, f + 1.0, 1.0 - p));
    }
    if p == 0.0 {
        return n(0.0);
    }
    if p == 1.0 {
        return n(if f == 0.0 { 1.0 } else { 0.0 });
    }
    n((ln_comb(f + s - 1.0, s - 1.0) + s * p.ln() + f * (-p).ln_1p()).exp())
}
fn negbinom_dist(a: &[Value], c: &Ctx) -> R {
    let cu = cum(c, a, 3)?;
    neg_binom(a, c, cu)
}
fn negbinomdist(a: &[Value], c: &Ctx) -> R {
    neg_binom(a, c, false)
}
fn hypgeom(a: &[Value], c: &Ctx, cumulative: bool) -> R {
    let (k, nn, m, big) = (int_arg(c, a, 0)?, int_arg(c, a, 1)?, int_arg(c, a, 2)?, int_arg(c, a, 3)?);
    if k < 0.0 || k > nn || k > m || nn <= 0.0 || nn > big || m <= 0.0 || m > big || big <= 0.0 || k < nn - big + m {
        return Err(ErrCode::Num);
    }
    let pmf = |x: f64| (ln_comb(m, x) + ln_comb(big - m, nn - x) - ln_comb(big, nn)).exp();
    if !cumulative {
        return n(pmf(k));
    }
    let start = js_max(0.0, nn - big + m);
    if k - start >= MAX_STEPS {
        return Err(ErrCode::Num);
    }
    let mut s = 0.0;
    let mut x = start;
    while x <= k {
        s += pmf(x);
        x += 1.0;
    }
    n(js_min(1.0, s))
}
fn hypgeom_dist(a: &[Value], c: &Ctx) -> R {
    let cu = cum(c, a, 4)?;
    hypgeom(a, c, cu)
}
fn hypgeomdist(a: &[Value], c: &Ctx) -> R {
    hypgeom(a, c, false)
}

// ---- Poisson / exponential / Weibull ----
fn poisson(a: &[Value], c: &Ctx) -> R {
    let (k, m, cu) = (int_arg(c, a, 0)?, arg(c, a, 1)?, cum(c, a, 2)?);
    if k < 0.0 || m < 0.0 {
        return Err(ErrCode::Num);
    }
    if !cu {
        return n(poisson_pmf(k, m));
    }
    if m == 0.0 {
        return n(1.0);
    }
    n(gamma_q(k + 1.0, m))
}
fn expon(a: &[Value], c: &Ctx) -> R {
    let (x, l, cu) = (arg(c, a, 0)?, arg(c, a, 1)?, cum(c, a, 2)?);
    if x < 0.0 || l <= 0.0 {
        return Err(ErrCode::Num);
    }
    n(if cu { -(-l * x).exp_m1() } else { l * (-l * x).exp() })
}
fn weibull(a: &[Value], c: &Ctx) -> R {
    let (x, al, be, cu) = (arg(c, a, 0)?, arg(c, a, 1)?, arg(c, a, 2)?, cum(c, a, 3)?);
    if x < 0.0 || al <= 0.0 || be <= 0.0 {
        return Err(ErrCode::Num);
    }
    let t = js_pow(x / be, al);
    n(if cu { -(-t).exp_m1() } else { al / js_pow(be, al) * js_pow(x, al - 1.0) * (-t).exp() })
}

// ---- gamma ----
fn gamma_fn(a: &[Value], c: &Ctx) -> R {
    let x = arg(c, a, 0)?;
    if x == x.floor() && x <= 0.0 {
        return Err(ErrCode::Num);
    }
    n(check_num(gamma(x))?)
}
fn gammaln_fn(a: &[Value], c: &Ctx) -> R {
    let x = arg(c, a, 0)?;
    if x <= 0.0 {
        return Err(ErrCode::Num);
    }
    n(gammaln(x))
}
fn gamma_dist(a: &[Value], c: &Ctx) -> R {
    let (x, al, be, cu) = (arg(c, a, 0)?, arg(c, a, 1)?, arg(c, a, 2)?, cum(c, a, 3)?);
    if x < 0.0 || al <= 0.0 || be <= 0.0 {
        return Err(ErrCode::Num);
    }
    n(if cu { gamma_p(al, x / be) } else { gamma_pdf(x, al, be) })
}
fn gamma_inv(a: &[Value], c: &Ctx) -> R {
    let (p, al, be) = (arg(c, a, 0)?, arg(c, a, 1)?, arg(c, a, 2)?);
    if !(0.0..1.0).contains(&p) || al <= 0.0 || be <= 0.0 {
        return Err(ErrCode::Num);
    }
    if p == 0.0 {
        return n(0.0);
    }
    n(be * solve(&|x| gamma_p(al, x), p, 0.0, js_max(1.0, al), true, true))
}

// ---- chi-squared ----
fn chi_df(c: &Ctx, a: &[Value], i: usize) -> R<f64> {
    let df = int_arg(c, a, i)?;
    if !(1.0..=1e10).contains(&df) {
        return Err(ErrCode::Num);
    }
    Ok(df)
}
fn chisq_dist(a: &[Value], c: &Ctx) -> R {
    let (x, df, cu) = (arg(c, a, 0)?, chi_df(c, a, 1)?, cum(c, a, 2)?);
    if x < 0.0 {
        return Err(ErrCode::Num);
    }
    n(if cu { gamma_p(df / 2.0, x / 2.0) } else { gamma_pdf(x, df / 2.0, 2.0) })
}
fn chi_rt(a: &[Value], c: &Ctx) -> R {
    let (x, df) = (arg(c, a, 0)?, chi_df(c, a, 1)?);
    if x < 0.0 {
        return Err(ErrCode::Num);
    }
    n(gamma_q(df / 2.0, x / 2.0))
}
fn chisq_inv(a: &[Value], c: &Ctx) -> R {
    let (p, df) = (arg(c, a, 0)?, chi_df(c, a, 1)?);
    if !(0.0..1.0).contains(&p) {
        return Err(ErrCode::Num);
    }
    if p == 0.0 {
        return n(0.0);
    }
    n(2.0 * solve(&|x| gamma_p(df / 2.0, x), p, 0.0, df, true, true))
}
fn chi_inv_rt(a: &[Value], c: &Ctx) -> R {
    let (p, df) = (arg(c, a, 0)?, chi_df(c, a, 1)?);
    if p <= 0.0 || p > 1.0 {
        return Err(ErrCode::Num);
    }
    if p == 1.0 {
        return n(0.0);
    }
    n(2.0 * solve(&|x| gamma_q(df / 2.0, x), p, 0.0, df, false, true))
}
fn chi_test(a: &[Value], c: &Ctx) -> R {
    let (am, em) = (matrix(c, &a[0]), matrix(c, &a[1]));
    let (rr, cc) = (am.rows, am.cols);
    if em.rows != rr || em.cols != cc {
        return Err(ErrCode::NA);
    }
    let mut chi = 0.0;
    for (x, e) in am.cells.iter().zip(&em.cells) {
        if let Value::Err(e) = x {
            return Err(*e);
        }
        if let Value::Err(e) = e {
            return Err(*e);
        }
        let (Value::Num(x), Value::Num(e)) = (x, e) else { continue };
        if *e == 0.0 {
            return Err(ErrCode::Div0);
        }
        chi += (x - e) * (x - e) / e;
    }
    let df = if rr > 1 && cc > 1 { (rr - 1) * (cc - 1) } else { rr * cc - 1 };
    if df < 1 {
        return Err(ErrCode::NA);
    }
    if chi < 0.0 {
        return Err(ErrCode::Num);
    }
    n(gamma_q(df as f64 / 2.0, chi / 2.0))
}

// ---- Student t ----
fn t_df(c: &Ctx, a: &[Value], i: usize) -> R<f64> {
    let df = int_arg(c, a, i)?;
    if df < 1.0 {
        return Err(ErrCode::Num);
    }
    Ok(df)
}
fn t_dist(a: &[Value], c: &Ctx) -> R {
    let (x, df, cu) = (arg(c, a, 0)?, t_df(c, a, 1)?, cum(c, a, 2)?);
    n(if cu { t_cdf(x, df) } else { t_pdf(x, df) })
}
fn t_dist_2t(a: &[Value], c: &Ctx) -> R {
    let (x, df) = (arg(c, a, 0)?, t_df(c, a, 1)?);
    if x < 0.0 {
        return Err(ErrCode::Num);
    }
    n(t2_tail(x, df))
}
fn t_dist_rt(a: &[Value], c: &Ctx) -> R {
    let (x, df) = (arg(c, a, 0)?, t_df(c, a, 1)?);
    n(if x >= 0.0 { 0.5 * t2_tail(x, df) } else { 1.0 - 0.5 * t2_tail(x, df) })
}
fn tdist(a: &[Value], c: &Ctx) -> R {
    let (x, df, tails) = (arg(c, a, 0)?, t_df(c, a, 1)?, int_arg(c, a, 2)?);
    if x < 0.0 || (tails != 1.0 && tails != 2.0) {
        return Err(ErrCode::Num);
    }
    n(if tails == 2.0 { t2_tail(x, df) } else { 0.5 * t2_tail(x, df) })
}
fn t_inv(a: &[Value], c: &Ctx) -> R {
    let (p, df) = (arg(c, a, 0)?, t_df(c, a, 1)?);
    if p <= 0.0 || p >= 1.0 {
        return Err(ErrCode::Num);
    }
    if p == 0.5 {
        return n(0.0);
    }
    let t = t_inv_2t(2.0 * js_min(p, 1.0 - p), df);
    n(if p < 0.5 { -t } else { t })
}
fn t_inv_2(a: &[Value], c: &Ctx) -> R {
    let (p, df) = (arg(c, a, 0)?, t_df(c, a, 1)?);
    if p <= 0.0 || p > 1.0 {
        return Err(ErrCode::Num);
    }
    n(t_inv_2t(p, df))
}
fn t_test(a: &[Value], c: &Ctx) -> R {
    let (tails, kind) = (int_arg(c, a, 2)?, int_arg(c, a, 3)?);
    if (tails != 1.0 && tails != 2.0) || !(1.0..=3.0).contains(&kind) {
        return Err(ErrCode::Num);
    }
    let (t, df);
    if kind == 1.0 {
        let (x, y) = pair_data(c, &a[0], &a[1])?;
        let diffs: Vec<f64> = x.iter().zip(&y).map(|(p, q)| p - q).collect();
        let len = diffs.len() as f64;
        if len < 2.0 {
            return Err(ErrCode::Div0);
        }
        let sd = variance(&diffs, true)?.sqrt();
        if sd == 0.0 {
            return Err(ErrCode::Div0);
        }
        t = mean(&diffs)? / (sd / len.sqrt());
        df = len - 1.0;
    } else {
        let (x, y) = (nums(c, &a[..1])?, nums(c, &a[1..2])?);
        let (n1, n2) = (x.len() as f64, y.len() as f64);
        if n1 < 2.0 || n2 < 2.0 {
            return Err(ErrCode::Div0);
        }
        let (v1, v2) = (variance(&x, true)?, variance(&y, true)?);
        let d = mean(&x)? - mean(&y)?;
        if kind == 2.0 {
            df = n1 + n2 - 2.0;
            let sp = ((n1 - 1.0) * v1 + (n2 - 1.0) * v2) / df;
            if sp == 0.0 {
                return Err(ErrCode::Div0);
            }
            t = d / (sp * (1.0 / n1 + 1.0 / n2)).sqrt();
        } else {
            let (s1, s2) = (v1 / n1, v2 / n2);
            if s1 + s2 == 0.0 {
                return Err(ErrCode::Div0);
            }
            t = d / (s1 + s2).sqrt();
            df = (s1 + s2) * (s1 + s2) / (s1 * s1 / (n1 - 1.0) + s2 * s2 / (n2 - 1.0));
        }
    }
    n(tails * 0.5 * t2_tail(t, df))
}

// ---- F ----
fn f_dfs(c: &Ctx, a: &[Value], i: usize) -> R<(f64, f64)> {
    let (d1, d2) = (int_arg(c, a, i)?, int_arg(c, a, i + 1)?);
    if d1 < 1.0 || d2 < 1.0 || d1 >= 1e10 || d2 >= 1e10 {
        return Err(ErrCode::Num);
    }
    Ok((d1, d2))
}
fn f_dist(a: &[Value], c: &Ctx) -> R {
    let x = arg(c, a, 0)?;
    let (d1, d2) = f_dfs(c, a, 1)?;
    let cu = cum(c, a, 3)?;
    if x < 0.0 {
        return Err(ErrCode::Num);
    }
    n(if cu { f_cdf(x, d1, d2) } else { f_pdf(x, d1, d2) })
}
fn f_rt(a: &[Value], c: &Ctx) -> R {
    let x = arg(c, a, 0)?;
    let (d1, d2) = f_dfs(c, a, 1)?;
    if x < 0.0 {
        return Err(ErrCode::Num);
    }
    n(f_upper(x, d1, d2))
}
fn f_inv(a: &[Value], c: &Ctx) -> R {
    let p = arg(c, a, 0)?;
    let (d1, d2) = f_dfs(c, a, 1)?;
    if !(0.0..1.0).contains(&p) {
        return Err(ErrCode::Num);
    }
    if p == 0.0 {
        return n(0.0);
    }
    n(solve(&|x| f_cdf(x, d1, d2), p, 0.0, 1.0, true, true))
}
fn f_inv_rt(a: &[Value], c: &Ctx) -> R {
    let p = arg(c, a, 0)?;
    let (d1, d2) = f_dfs(c, a, 1)?;
    if p <= 0.0 || p > 1.0 {
        return Err(ErrCode::Num);
    }
    if p == 1.0 {
        return n(0.0);
    }
    n(solve(&|x| f_upper(x, d1, d2), p, 0.0, 1.0, false, true))
}
fn f_test(a: &[Value], c: &Ctx) -> R {
    let (x, y) = (nums(c, &a[..1])?, nums(c, &a[1..2])?);
    if x.len() < 2 || y.len() < 2 {
        return Err(ErrCode::Div0);
    }
    let (v1, v2) = (variance(&x, true)?, variance(&y, true)?);
    if v1 == 0.0 || v2 == 0.0 {
        return Err(ErrCode::Div0);
    }
    let (f, d1, d2) = (v1 / v2, (x.len() - 1) as f64, (y.len() - 1) as f64);
    n(js_min(1.0, 2.0 * js_min(f_cdf(f, d1, d2), f_upper(f, d1, d2))))
}

// ---- beta ----
fn beta_bounds(c: &Ctx, a: &[Value], i: usize) -> R<(f64, f64)> {
    let lo = if is_missing(a.get(i)) { 0.0 } else { arg(c, a, i)? };
    let hi = if is_missing(a.get(i + 1)) { 1.0 } else { arg(c, a, i + 1)? };
    if lo >= hi {
        return Err(ErrCode::Num);
    }
    Ok((lo, hi))
}
fn beta_dist(a: &[Value], c: &Ctx) -> R {
    let (x, al, be, cu) = (arg(c, a, 0)?, arg(c, a, 1)?, arg(c, a, 2)?, cum(c, a, 3)?);
    let (lo, hi) = beta_bounds(c, a, 4)?;
    if al <= 0.0 || be <= 0.0 || x < lo || x > hi {
        return Err(ErrCode::Num);
    }
    let w = hi - lo;
    let t = (x - lo) / w;
    n(if cu { ibeta(t, al, be, (hi - x) / w) } else { beta_pdf(t, al, be) / w })
}
fn betadist(a: &[Value], c: &Ctx) -> R {
    let (x, al, be) = (arg(c, a, 0)?, arg(c, a, 1)?, arg(c, a, 2)?);
    let (lo, hi) = beta_bounds(c, a, 3)?;
    if al <= 0.0 || be <= 0.0 || x < lo || x > hi {
        return Err(ErrCode::Num);
    }
    let w = hi - lo;
    n(ibeta((x - lo) / w, al, be, (hi - x) / w))
}
fn beta_inv(a: &[Value], c: &Ctx) -> R {
    let (p, al, be) = (arg(c, a, 0)?, arg(c, a, 1)?, arg(c, a, 2)?);
    let (lo, hi) = beta_bounds(c, a, 3)?;
    if p <= 0.0 || p > 1.0 || al <= 0.0 || be <= 0.0 {
        return Err(ErrCode::Num);
    }
    let t = if p == 1.0 { 1.0 } else { solve(&|x| ibeta(x, al, be, 1.0 - x), p, 0.0, 1.0, true, false) };
    n(lo + t * (hi - lo))
}

// ---- confidence & z-test ----
fn conf_norm(a: &[Value], c: &Ctx) -> R {
    let (al, sd, nn) = (arg(c, a, 0)?, arg(c, a, 1)?, int_arg(c, a, 2)?);
    if al <= 0.0 || al >= 1.0 || sd <= 0.0 || nn < 1.0 {
        return Err(ErrCode::Num);
    }
    n(norm_inv(1.0 - al / 2.0) * sd / nn.sqrt())
}
fn conf_t(a: &[Value], c: &Ctx) -> R {
    let (al, sd, nn) = (arg(c, a, 0)?, arg(c, a, 1)?, int_arg(c, a, 2)?);
    if al <= 0.0 || al >= 1.0 || sd <= 0.0 || nn < 1.0 {
        return Err(ErrCode::Num);
    }
    if nn == 1.0 {
        return Err(ErrCode::Div0);
    }
    n(t_inv_2t(al, nn - 1.0) * sd / nn.sqrt())
}
fn z_test(a: &[Value], c: &Ctx) -> R {
    let xs = first_nums(c, a)?;
    let x = arg(c, a, 1)?;
    let len = xs.len() as f64;
    if xs.is_empty() {
        return Err(ErrCode::NA);
    }
    let sigma = if is_missing(a.get(2)) { variance(&xs, true)?.sqrt() } else { arg(c, a, 2)? };
    if sigma <= 0.0 {
        return Err(if sigma == 0.0 { ErrCode::Div0 } else { ErrCode::Num });
    }
    n(1.0 - norm_cdf((mean(&xs)? - x) / (sigma / len.sqrt())))
}

// =====================================================================
// SUBTOTAL / AGGREGATE (v0 math.js)
// =====================================================================

/// What SUBTOTAL/AGGREGATE skip (v0's options object).
#[allow(clippy::struct_excessive_bools)]
#[derive(Clone, Copy, Default)]
struct Skip {
    hidden: bool,
    filtered: bool,
    nested: bool,
    ignore_errors: bool,
}
fn skipped(c: &Ctx, o: Skip, at: CellAt) -> bool {
    let Some((sheet, r, col)) = at else { return false };
    (o.hidden && c.host.row_hidden(sheet, r))
        || (o.filtered && c.host.row_filtered(sheet, r))
        || (o.nested && c.host.has_subtotal(sheet, r, col))
}
/// The numbers of SUBTOTAL/AGGREGATE arguments (direct non-numbers coerced).
fn collect(c: &Ctx, args: &[Value], o: Skip) -> R<Vec<f64>> {
    let mut out = Vec::new();
    each_value_at(c, args, false, &mut |v, direct, at| {
        if skipped(c, o, at) {
            return Ok(());
        }
        match v {
            Value::Err(e) => {
                if o.ignore_errors {
                    return Ok(());
                }
                Err(*e)
            }
            Value::Num(x) => {
                out.push(*x);
                Ok(())
            }
            Value::Blank => Ok(()),
            other => {
                if direct {
                    out.push(c.num(other)?);
                }
                Ok(())
            }
        }
    })?;
    Ok(out)
}
/// How many non-blank values (COUNTA).
fn collect_all(c: &Ctx, args: &[Value], o: Skip) -> R<usize> {
    let mut k = 0;
    each_value_at(c, args, false, &mut |v, _, at| {
        if skipped(c, o, at) {
            return Ok(());
        }
        match v {
            Value::Err(_) if o.ignore_errors => {}
            Value::Blank => {}
            _ => k += 1,
        }
        Ok(())
    })?;
    Ok(k)
}
fn count_nums(c: &Ctx, args: &[Value], o: Skip) -> R<usize> {
    let mut k = 0;
    each_value_at(c, args, false, &mut |v, _, at| {
        if !skipped(c, o, at) && matches!(v, Value::Num(_)) {
            k += 1;
        }
        Ok(())
    })?;
    Ok(k)
}
fn basic_agg(c: &Ctx, f: f64, args: &[Value], o: Skip) -> R<f64> {
    Ok(match f as i64 {
        1 => mean(&collect(c, args, o)?)?,
        2 => count_nums(c, args, o)? as f64,
        3 => collect_all(c, args, o)? as f64,
        4 => max_of(&collect(c, args, o)?),
        5 => min_of(&collect(c, args, o)?),
        6 => product(&collect(c, args, o)?),
        7 => stdev(&collect(c, args, o)?, true)?,
        8 => stdev(&collect(c, args, o)?, false)?,
        9 => sum(&collect(c, args, o)?),
        10 => variance(&collect(c, args, o)?, true)?,
        11 => variance(&collect(c, args, o)?, false)?,
        12 => median(&collect(c, args, o)?)?,
        13 => mode_sngl(&collect(c, args, o)?)?,
        _ => return Err(ErrCode::Value),
    })
}
fn subtotal(a: &[Value], c: &Ctx) -> R {
    let f = int_arg(c, a, 0)?;
    let base = if f > 100.0 { f - 100.0 } else { f };
    if !(1.0..=11.0).contains(&base) {
        return Err(ErrCode::Value);
    }
    let refs = &a[1..];
    for r in refs {
        if let Value::Err(e) = r {
            return Err(*e);
        }
    }
    n(basic_agg(c, base, refs, Skip { hidden: f > 100.0, filtered: true, nested: true, ignore_errors: false })?)
}
fn aggregate(a: &[Value], c: &Ctx) -> R {
    let f = int_arg(c, a, 0)?;
    let opt = if is_missing(a.get(1)) { 0.0 } else { int_arg(c, a, 1)? };
    if !(1.0..=19.0).contains(&f) || !(0.0..=7.0).contains(&opt) {
        return Err(ErrCode::Value);
    }
    let o = Skip {
        nested: opt <= 3.0,
        hidden: opt == 1.0 || opt == 3.0 || opt == 5.0 || opt == 7.0,
        ignore_errors: opt == 2.0 || opt == 3.0 || opt == 6.0 || opt == 7.0,
        filtered: false,
    };
    if f <= 13.0 {
        let refs = &a[2..];
        if refs.is_empty() {
            return Err(ErrCode::Value);
        }
        for r in refs {
            if let Value::Err(e) = r {
                return Err(*e);
            }
        }
        return n(basic_agg(c, f, refs, o)?);
    }
    if a.len() < 4 || is_missing(a.get(3)) {
        return Err(ErrCode::Value);
    }
    if let Value::Err(e) = &a[2] {
        return Err(*e);
    }
    let xs = collect(c, &a[2..3], o)?;
    let k = arg(c, a, 3)?;
    n(match f as i64 {
        14 => large(&xs, k)?,
        15 => small(&xs, k)?,
        16 => pct_inc(&xs, k)?,
        17 => quart_inc(&xs, k)?,
        18 => pct_exc(&xs, k)?,
        19 => quart_exc(&xs, k)?,
        _ => return Err(ErrCode::Value),
    })
}

pub(super) fn register(m: &mut Reg) {
    use FnKind::{Plain, Scalar};
    let s = |f| Scalar(f, &[]);
    let s0 = |f| Scalar(f, &[0]);
    let p = Plain;
    for (name, min, max, kind) in [
        ("MEDIAN", 1, None, p(median_fn)),
        ("MODE.SNGL", 1, None, p(mode_sngl_fn)),
        ("MODE", 1, None, p(mode_sngl_fn)),
        ("MODE.MULT", 1, None, p(mode_mult)),
        ("AVERAGEA", 1, None, p(averagea)),
        ("MAXA", 1, None, p(maxa)),
        ("MINA", 1, None, p(mina)),
        ("STDEV.S", 1, None, p(stdev_s)),
        ("STDEV.P", 1, None, p(stdev_p)),
        ("VAR.S", 1, None, p(var_s)),
        ("VAR.P", 1, None, p(var_p)),
        ("STDEV", 1, None, p(stdev_s)),
        ("STDEVP", 1, None, p(stdev_p)),
        ("VAR", 1, None, p(var_s)),
        ("VARP", 1, None, p(var_p)),
        ("STDEVA", 1, None, p(stdeva)),
        ("STDEVPA", 1, None, p(stdevpa)),
        ("VARA", 1, None, p(vara)),
        ("VARPA", 1, None, p(varpa)),
        ("DEVSQ", 1, None, p(devsq_fn)),
        ("AVEDEV", 1, None, p(avedev)),
        ("GEOMEAN", 1, None, p(geomean)),
        ("HARMEAN", 1, None, p(harmean)),
        ("KURT", 1, None, p(kurt)),
        ("SKEW", 1, None, p(skew)),
        ("SKEW.P", 1, None, p(skew_p)),
        ("STANDARDIZE", 3, Some(3), s(standardize)),
        ("TRIMMEAN", 2, Some(2), p(trimmean)),
        ("LARGE", 2, Some(2), s0(large_fn)),
        ("SMALL", 2, Some(2), s0(small_fn)),
        ("PERCENTILE.INC", 2, Some(2), s0(percentile_inc)),
        ("PERCENTILE.EXC", 2, Some(2), s0(percentile_exc)),
        ("QUARTILE.INC", 2, Some(2), s0(quartile_inc)),
        ("QUARTILE.EXC", 2, Some(2), s0(quartile_exc)),
        ("PERCENTILE", 2, Some(2), s0(percentile_inc)),
        ("QUARTILE", 2, Some(2), s0(quartile_inc)),
        ("RANK.EQ", 2, Some(3), Scalar(rank_eq, &[1])),
        ("RANK", 2, Some(3), Scalar(rank_eq, &[1])),
        ("RANK.AVG", 2, Some(3), Scalar(rank_avg, &[1])),
        ("PERCENTRANK.INC", 2, Some(3), s0(percentrank_inc)),
        ("PERCENTRANK.EXC", 2, Some(3), s0(percentrank_exc)),
        ("PERCENTRANK", 2, Some(3), s0(percentrank_inc)),
        ("FREQUENCY", 2, Some(2), p(frequency)),
        ("PROB", 3, Some(4), p(prob)),
        ("CORREL", 2, Some(2), p(correl)),
        ("PEARSON", 2, Some(2), p(correl)),
        ("RSQ", 2, Some(2), p(rsq)),
        ("COVARIANCE.P", 2, Some(2), p(covariance_p)),
        ("COVAR", 2, Some(2), p(covariance_p)),
        ("COVARIANCE.S", 2, Some(2), p(covariance_s)),
        ("SLOPE", 2, Some(2), p(slope)),
        ("INTERCEPT", 2, Some(2), p(intercept)),
        ("STEYX", 2, Some(2), p(steyx)),
        ("FORECAST.LINEAR", 3, Some(3), Scalar(forecast, &[1, 2])),
        ("FORECAST", 3, Some(3), Scalar(forecast, &[1, 2])),
        ("LINEST", 1, Some(4), p(linest)),
        ("LOGEST", 1, Some(4), p(logest)),
        ("TREND", 1, Some(4), p(trend)),
        ("GROWTH", 1, Some(4), p(growth)),
        ("NORM.DIST", 4, Some(4), s(norm_dist)),
        ("NORMDIST", 4, Some(4), s(norm_dist)),
        ("NORM.INV", 3, Some(3), s(norm_inv_fn)),
        ("NORMINV", 3, Some(3), s(norm_inv_fn)),
        ("NORM.S.DIST", 2, Some(2), s(norm_s_dist)),
        ("NORMSDIST", 1, Some(1), s(normsdist)),
        ("NORM.S.INV", 1, Some(1), s(norm_s_inv)),
        ("NORMSINV", 1, Some(1), s(norm_s_inv)),
        ("PHI", 1, Some(1), s(phi)),
        ("GAUSS", 1, Some(1), s(gauss)),
        ("FISHER", 1, Some(1), s(fisher)),
        ("FISHERINV", 1, Some(1), s(fisherinv)),
        ("LOGNORM.DIST", 4, Some(4), s(lognorm_dist)),
        ("LOGNORMDIST", 3, Some(3), s(lognormdist)),
        ("LOGNORM.INV", 3, Some(3), s(log_inv)),
        ("LOGINV", 3, Some(3), s(log_inv)),
        ("BINOM.DIST", 4, Some(4), s(binom_dist)),
        ("BINOMDIST", 4, Some(4), s(binom_dist)),
        ("BINOM.DIST.RANGE", 3, Some(4), s(binom_dist_range)),
        ("BINOM.INV", 3, Some(3), s(binom_inv)),
        ("CRITBINOM", 3, Some(3), s(binom_inv)),
        ("NEGBINOM.DIST", 4, Some(4), s(negbinom_dist)),
        ("NEGBINOMDIST", 3, Some(3), s(negbinomdist)),
        ("HYPGEOM.DIST", 5, Some(5), s(hypgeom_dist)),
        ("HYPGEOMDIST", 4, Some(4), s(hypgeomdist)),
        ("POISSON.DIST", 3, Some(3), s(poisson)),
        ("POISSON", 3, Some(3), s(poisson)),
        ("EXPON.DIST", 3, Some(3), s(expon)),
        ("EXPONDIST", 3, Some(3), s(expon)),
        ("WEIBULL.DIST", 4, Some(4), s(weibull)),
        ("WEIBULL", 4, Some(4), s(weibull)),
        ("GAMMA", 1, Some(1), s(gamma_fn)),
        ("GAMMALN", 1, Some(1), s(gammaln_fn)),
        ("GAMMALN.PRECISE", 1, Some(1), s(gammaln_fn)),
        ("GAMMA.DIST", 4, Some(4), s(gamma_dist)),
        ("GAMMADIST", 4, Some(4), s(gamma_dist)),
        ("GAMMA.INV", 3, Some(3), s(gamma_inv)),
        ("GAMMAINV", 3, Some(3), s(gamma_inv)),
        ("CHISQ.DIST", 3, Some(3), s(chisq_dist)),
        ("CHISQ.DIST.RT", 2, Some(2), s(chi_rt)),
        ("CHIDIST", 2, Some(2), s(chi_rt)),
        ("CHISQ.INV", 2, Some(2), s(chisq_inv)),
        ("CHISQ.INV.RT", 2, Some(2), s(chi_inv_rt)),
        ("CHIINV", 2, Some(2), s(chi_inv_rt)),
        ("CHISQ.TEST", 2, Some(2), p(chi_test)),
        ("CHITEST", 2, Some(2), p(chi_test)),
        ("T.DIST", 3, Some(3), s(t_dist)),
        ("T.DIST.2T", 2, Some(2), s(t_dist_2t)),
        ("T.DIST.RT", 2, Some(2), s(t_dist_rt)),
        ("TDIST", 3, Some(3), s(tdist)),
        ("T.INV", 2, Some(2), s(t_inv)),
        ("T.INV.2T", 2, Some(2), s(t_inv_2)),
        ("TINV", 2, Some(2), s(t_inv_2)),
        ("T.TEST", 4, Some(4), p(t_test)),
        ("TTEST", 4, Some(4), p(t_test)),
        ("F.DIST", 4, Some(4), s(f_dist)),
        ("F.DIST.RT", 3, Some(3), s(f_rt)),
        ("FDIST", 3, Some(3), s(f_rt)),
        ("F.INV", 3, Some(3), s(f_inv)),
        ("F.INV.RT", 3, Some(3), s(f_inv_rt)),
        ("FINV", 3, Some(3), s(f_inv_rt)),
        ("F.TEST", 2, Some(2), p(f_test)),
        ("FTEST", 2, Some(2), p(f_test)),
        ("BETA.DIST", 4, Some(6), s(beta_dist)),
        ("BETADIST", 3, Some(5), s(betadist)),
        ("BETA.INV", 3, Some(5), s(beta_inv)),
        ("BETAINV", 3, Some(5), s(beta_inv)),
        ("CONFIDENCE.NORM", 3, Some(3), s(conf_norm)),
        ("CONFIDENCE", 3, Some(3), s(conf_norm)),
        ("CONFIDENCE.T", 3, Some(3), s(conf_t)),
        ("Z.TEST", 2, Some(3), s0(z_test)),
        ("ZTEST", 2, Some(3), s0(z_test)),
        ("SUBTOTAL", 2, None, p(subtotal)),
        ("AGGREGATE", 3, None, p(aggregate)),
    ] {
        super::def(m, name, min, max, kind);
    }
}
