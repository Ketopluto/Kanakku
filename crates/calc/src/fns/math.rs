// SPDX-License-Identifier: MIT OR Apache-2.0
//! Math and trigonometry functions (v0 `functions/math.js`, function by function). SUBTOTAL and AGGREGATE
//! are with the statistics functions.

// A line-by-line port of v0: registry signatures fix the Result return; short names, exact float tests and
// integer casts, `(a + b) / 2` (not `midpoint`, which rounds differently), mirror the JavaScript.
#![allow(
    clippy::if_not_else,
    clippy::needless_range_loop,
    clippy::manual_midpoint,
    clippy::unnecessary_wraps,
    clippy::many_single_char_names,
    clippy::float_cmp,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_precision_loss,
    clippy::cast_possible_wrap
)]

use std::collections::HashMap;

use super::base::round_half_away;
use super::{def, dims, flatten, is_missing, matrix, num, numbers, scalar, text, FnDef, FnKind, NumOpts};
use crate::eval::{js_pow, Ctx};
use crate::value::{ErrCode, Matrix, Value, R};
use numfmt::jsnum::js_round;

type Reg = HashMap<&'static str, FnDef>;

const MAX_SAFE: f64 = 9_007_199_254_740_992.0;

fn r15(x: f64) -> f64 {
    numfmt::jsnum::round15(x)
}

fn check_num(x: f64) -> R<f64> {
    if x.is_finite() {
        Ok(x)
    } else {
        Err(ErrCode::Num)
    }
}

fn n(v: f64) -> R {
    Ok(Value::Num(v))
}

fn arg(ctx: &Ctx, a: &[Value], i: usize) -> R<f64> {
    num(ctx, a.get(i), None)
}

// ---------- sums of squares ----------

fn sumsq(a: &[Value], ctx: &Ctx) -> R {
    let mut s = 0.0;
    for x in numbers(ctx, a, NumOpts::default())? {
        s += x * x;
    }
    n(s)
}

fn pair_sum(a: &[Value], ctx: &Ctx, f: fn(f64, f64) -> f64) -> R {
    let x = flatten(ctx, &a[0]);
    let y = flatten(ctx, &a[1]);
    let (dx, dy) = (dims(&a[0]), dims(&a[1]));
    if dx.0 * dx.1 != dy.0 * dy.1 || x.len() != y.len() {
        return Err(ErrCode::NA);
    }
    let mut s = 0.0;
    for (p, q) in x.iter().zip(&y) {
        if let Value::Err(e) = p {
            return Err(*e);
        }
        if let Value::Err(e) = q {
            return Err(*e);
        }
        if let (Value::Num(p), Value::Num(q)) = (p, q) {
            s += f(*p, *q);
        }
    }
    n(s)
}
fn sumx2my2(a: &[Value], c: &Ctx) -> R {
    pair_sum(a, c, |x, y| x * x - y * y)
}
fn sumx2py2(a: &[Value], c: &Ctx) -> R {
    pair_sum(a, c, |x, y| x * x + y * y)
}
fn sumxmy2(a: &[Value], c: &Ctx) -> R {
    pair_sum(a, c, |x, y| (x - y) * (x - y))
}

// ---------- integer functions ----------

fn quotient(a: &[Value], c: &Ctx) -> R {
    let (x, d) = (arg(c, a, 0)?, arg(c, a, 1)?);
    if d == 0.0 {
        return Err(ErrCode::Div0);
    }
    n(r15(x / d).trunc())
}

fn int_args(a: &[Value], c: &Ctx) -> R<Vec<f64>> {
    numbers(c, a, NumOpts::default())?
        .into_iter()
        .map(|x| if !(0.0..MAX_SAFE).contains(&x) { Err(ErrCode::Num) } else { Ok(x.floor()) })
        .collect()
}
fn gcd2(mut x: f64, mut y: f64) -> f64 {
    while y != 0.0 {
        let t = x % y;
        x = y;
        y = t;
    }
    x
}
fn gcd(a: &[Value], c: &Ctx) -> R {
    n(int_args(a, c)?.into_iter().fold(0.0, gcd2))
}
fn lcm(a: &[Value], c: &Ctx) -> R {
    let mut l = 1.0;
    for x in int_args(a, c)? {
        if x == 0.0 {
            return n(0.0);
        }
        l = l / gcd2(l, x) * x;
        if l >= MAX_SAFE {
            return Err(ErrCode::Num);
        }
    }
    n(l)
}
fn fact_of(k: f64) -> f64 {
    let mut f = 1.0;
    let mut i = 2.0;
    while i <= k {
        f *= i;
        i += 1.0;
    }
    f
}
fn fact(a: &[Value], c: &Ctx) -> R {
    let k = arg(c, a, 0)?.trunc();
    if !(0.0..=170.0).contains(&k) {
        return Err(ErrCode::Num);
    }
    n(fact_of(k))
}
fn factdouble(a: &[Value], c: &Ctx) -> R {
    let k = arg(c, a, 0)?.trunc();
    if !(-1.0..=300.0).contains(&k) {
        return Err(ErrCode::Num);
    }
    let mut f = 1.0;
    let mut i = k;
    while i > 1.0 {
        f *= i;
        i -= 2.0;
    }
    n(check_num(f)?)
}
fn combin_of(nn: f64, k: f64) -> f64 {
    let k = k.min(nn - k);
    let mut c = 1.0;
    let mut i = 1.0;
    // non-decreasing: stop once infinite
    while i <= k && c != f64::INFINITY {
        c = c * (nn - k + i) / i;
        i += 1.0;
    }
    if c < MAX_SAFE {
        js_round(c)
    } else {
        c
    }
}
fn combin(a: &[Value], c: &Ctx) -> R {
    let (nn, k) = (arg(c, a, 0)?.trunc(), arg(c, a, 1)?.trunc());
    if nn < 0.0 || k < 0.0 || nn < k {
        return Err(ErrCode::Num);
    }
    n(check_num(combin_of(nn, k))?)
}
fn combina(a: &[Value], c: &Ctx) -> R {
    let (nn, k) = (arg(c, a, 0)?.trunc(), arg(c, a, 1)?.trunc());
    if nn < 0.0 || k < 0.0 || (nn == 0.0 && k > 0.0) {
        return Err(ErrCode::Num);
    }
    if k == 0.0 {
        return n(1.0);
    }
    n(check_num(combin_of(nn + k - 1.0, k))?)
}
fn permut(a: &[Value], c: &Ctx) -> R {
    let (nn, k) = (arg(c, a, 0)?.trunc(), arg(c, a, 1)?.trunc());
    if nn <= 0.0 || k < 0.0 || nn < k {
        return Err(ErrCode::Num);
    }
    let mut p = 1.0;
    let mut i = 0.0;
    // non-decreasing: stop once infinite
    while i < k && p != f64::INFINITY {
        p *= nn - i;
        i += 1.0;
    }
    n(check_num(p)?)
}
fn permutationa(a: &[Value], c: &Ctx) -> R {
    let (nn, k) = (arg(c, a, 0)?.trunc(), arg(c, a, 1)?.trunc());
    if nn < 0.0 || k < 0.0 {
        return Err(ErrCode::Num);
    }
    n(check_num(js_pow(nn, k))?)
}
fn multinomial(a: &[Value], c: &Ctx) -> R {
    let mut xs = Vec::new();
    for x in numbers(c, a, NumOpts::default())? {
        if x < 0.0 {
            return Err(ErrCode::Num);
        }
        xs.push(x.trunc());
    }
    // While nothing has been counted, a run of steps leaves r exactly 1 (r * j / j), so it is skipped. Other
    // runs are stepped through, up to 10 million steps (a bigger count is #NUM!, not a frozen sheet).
    let (mut total, mut r, mut steps) = (0.0, 1.0, 0.0);
    for x in xs {
        if r == f64::INFINITY {
            break;
        }
        if total == 0.0 {
            total = x;
            continue;
        }
        steps += x;
        if steps > 1e7 {
            return Err(ErrCode::Num);
        }
        let mut j = 1.0;
        while j <= x && r != f64::INFINITY {
            total += 1.0;
            r = r * total / j;
            j += 1.0;
        }
    }
    n(check_num(if r < MAX_SAFE { js_round(r) } else { r })?)
}

// ---------- exponentials & logs ----------

fn exp(a: &[Value], c: &Ctx) -> R {
    n(check_num(arg(c, a, 0)?.exp())?)
}
fn ln(a: &[Value], c: &Ctx) -> R {
    let x = arg(c, a, 0)?;
    if x <= 0.0 {
        return Err(ErrCode::Num);
    }
    n(x.ln())
}
fn log10(a: &[Value], c: &Ctx) -> R {
    let x = arg(c, a, 0)?;
    if x <= 0.0 {
        return Err(ErrCode::Num);
    }
    n(x.log10())
}
fn log(a: &[Value], c: &Ctx) -> R {
    let x = arg(c, a, 0)?;
    let b = if is_missing(a.get(1)) { 10.0 } else { arg(c, a, 1)? };
    if x <= 0.0 || b <= 0.0 {
        return Err(ErrCode::Num);
    }
    if b == 1.0 {
        return Err(ErrCode::Div0);
    }
    if b == 10.0 {
        return n(x.log10());
    }
    if b == 2.0 {
        return n(x.log2());
    }
    let r = x.ln() / b.ln();
    let rr = js_round(r);
    n(if (r - rr).abs() < 1e-14 * r.abs().max(1.0) && js_pow(b, rr) == x { rr } else { r })
}

// ---------- rounding to multiples ----------

fn snap_mul(q: f64, s: f64) -> f64 {
    r15(q * s)
}
fn ceiling(a: &[Value], c: &Ctx) -> R {
    let (x, s) = (arg(c, a, 0)?, arg(c, a, 1)?);
    if x > 0.0 && s < 0.0 {
        return Err(ErrCode::Num);
    }
    if s == 0.0 || x == 0.0 {
        return n(0.0);
    }
    n(snap_mul(r15(x / s).ceil(), s))
}
fn floor(a: &[Value], c: &Ctx) -> R {
    let (x, s) = (arg(c, a, 0)?, arg(c, a, 1)?);
    if x > 0.0 && s < 0.0 {
        return Err(ErrCode::Num);
    }
    if x == 0.0 {
        return n(0.0);
    }
    if s == 0.0 {
        return Err(ErrCode::Div0);
    }
    n(snap_mul(r15(x / s).floor(), s))
}
fn precise(a: &[Value], c: &Ctx, up: bool) -> R {
    let x = arg(c, a, 0)?;
    let s = (if is_missing(a.get(1)) { 1.0 } else { arg(c, a, 1)? }).abs();
    if s == 0.0 || x == 0.0 {
        return n(0.0);
    }
    let q = r15(x / s);
    n(snap_mul(if up { q.ceil() } else { q.floor() }, s))
}
fn ceiling_precise(a: &[Value], c: &Ctx) -> R {
    precise(a, c, true)
}
fn floor_precise(a: &[Value], c: &Ctx) -> R {
    precise(a, c, false)
}
fn math_mode(a: &[Value], c: &Ctx, ceil: bool) -> R {
    let x = arg(c, a, 0)?;
    let s = (if is_missing(a.get(1)) { 1.0 } else { arg(c, a, 1)? }).abs();
    let mode = if is_missing(a.get(2)) { 0.0 } else { arg(c, a, 2)? };
    if s == 0.0 || x == 0.0 {
        return n(0.0);
    }
    let q = r15(x / s);
    let away = x < 0.0 && mode != 0.0;
    let up = if ceil { !away } else { away };
    n(snap_mul(if up { q.ceil() } else { q.floor() }, s))
}
fn ceiling_math(a: &[Value], c: &Ctx) -> R {
    math_mode(a, c, true)
}
fn floor_math(a: &[Value], c: &Ctx) -> R {
    math_mode(a, c, false)
}
fn mround(a: &[Value], c: &Ctx) -> R {
    let (x, m) = (arg(c, a, 0)?, arg(c, a, 1)?);
    if m == 0.0 || x == 0.0 {
        return n(0.0);
    }
    if (x > 0.0 && m < 0.0) || (x < 0.0 && m > 0.0) {
        return Err(ErrCode::Num);
    }
    n(snap_mul(round_half_away(r15(x / m), 0.0), m))
}
fn even(a: &[Value], c: &Ctx) -> R {
    let x = arg(c, a, 0)?;
    let v = r15(x.abs() / 2.0).ceil() * 2.0;
    n(if x < 0.0 { -v } else { v })
}
fn odd(a: &[Value], c: &Ctx) -> R {
    let x = arg(c, a, 0)?;
    let mut v = r15(x.abs()).ceil();
    if v % 2.0 == 0.0 {
        v += 1.0;
    }
    n(if x < 0.0 { -v } else { v })
}

// ---------- random ----------

pub(crate) fn random() -> f64 {
    use std::cell::Cell;
    use std::time::{SystemTime, UNIX_EPOCH};
    thread_local! {
        static STATE: Cell<u64> = Cell::new(
            SystemTime::now().duration_since(UNIX_EPOCH).map_or(0x9E37_79B9, |d| d.as_nanos() as u64) | 1
        );
    }
    STATE.with(|s| {
        // xorshift64*
        let mut x = s.get();
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        s.set(x);
        (x.wrapping_mul(0x2545_F491_4F6C_DD1D) >> 11) as f64 / (1u64 << 53) as f64
    })
}
fn rand(_: &[Value], _: &Ctx) -> R {
    n(random())
}
fn randbetween(a: &[Value], c: &Ctx) -> R {
    let (lo, hi) = (arg(c, a, 0)?.ceil(), arg(c, a, 1)?.floor());
    if lo > hi {
        return Err(ErrCode::Num);
    }
    n(lo + (random() * (hi - lo + 1.0)).floor())
}

// ---------- trigonometry ----------

const TRIG_MAX: f64 = 134_217_728.0;
fn trig(a: &[Value], c: &Ctx, f: fn(f64) -> R<f64>) -> R {
    let x = arg(c, a, 0)?;
    if x.abs() >= TRIG_MAX {
        return Err(ErrCode::Num);
    }
    n(f(x)?)
}
fn sin(a: &[Value], c: &Ctx) -> R {
    trig(a, c, |x| Ok(x.sin()))
}
fn cos(a: &[Value], c: &Ctx) -> R {
    trig(a, c, |x| Ok(x.cos()))
}
fn tan(a: &[Value], c: &Ctx) -> R {
    trig(a, c, |x| Ok(x.tan()))
}
fn cot(a: &[Value], c: &Ctx) -> R {
    trig(a, c, |x| if x == 0.0 { Err(ErrCode::Div0) } else { Ok(1.0 / x.tan()) })
}
fn csc(a: &[Value], c: &Ctx) -> R {
    trig(a, c, |x| if x == 0.0 { Err(ErrCode::Div0) } else { Ok(1.0 / x.sin()) })
}
fn sec(a: &[Value], c: &Ctx) -> R {
    trig(a, c, |x| Ok(1.0 / x.cos()))
}
fn asin(a: &[Value], c: &Ctx) -> R {
    let x = arg(c, a, 0)?;
    if !(-1.0..=1.0).contains(&x) {
        return Err(ErrCode::Num);
    }
    n(x.asin())
}
fn acos(a: &[Value], c: &Ctx) -> R {
    let x = arg(c, a, 0)?;
    if !(-1.0..=1.0).contains(&x) {
        return Err(ErrCode::Num);
    }
    n(x.acos())
}
fn atan(a: &[Value], c: &Ctx) -> R {
    n(arg(c, a, 0)?.atan())
}
fn atan2(a: &[Value], c: &Ctx) -> R {
    let (x, y) = (arg(c, a, 0)?, arg(c, a, 1)?);
    if x == 0.0 && y == 0.0 {
        return Err(ErrCode::Div0);
    }
    n(y.atan2(x))
}
fn acot(a: &[Value], c: &Ctx) -> R {
    n(std::f64::consts::PI / 2.0 - arg(c, a, 0)?.atan())
}
fn sinh(a: &[Value], c: &Ctx) -> R {
    n(check_num(arg(c, a, 0)?.sinh())?)
}
fn cosh(a: &[Value], c: &Ctx) -> R {
    n(check_num(arg(c, a, 0)?.cosh())?)
}
fn tanh(a: &[Value], c: &Ctx) -> R {
    n(arg(c, a, 0)?.tanh())
}
fn coth(a: &[Value], c: &Ctx) -> R {
    let x = arg(c, a, 0)?;
    if x == 0.0 {
        return Err(ErrCode::Div0);
    }
    n(1.0 / x.tanh())
}
fn csch(a: &[Value], c: &Ctx) -> R {
    let x = arg(c, a, 0)?;
    if x == 0.0 {
        return Err(ErrCode::Div0);
    }
    n(1.0 / x.sinh())
}
fn sech(a: &[Value], c: &Ctx) -> R {
    n(1.0 / arg(c, a, 0)?.cosh())
}
/// The C library's inverse hyperbolic functions. Rust's own `f64::asinh`/`acosh`/`atanh` are formulas over
/// `ln`/`ln_1p` and differ in the last bit for 1-3% of inputs; everything else Rust calls (`sin`, `exp`, `ln`,
/// ...) already comes from the C library. On macOS that makes all of them bit-identical to JavaScriptCore's
/// `Math` (checked on 60,000 values); other platforms' C libraries may differ in the last bit.
#[allow(unsafe_code)]
mod clib {
    mod sys {
        extern "C" {
            pub fn asinh(x: f64) -> f64;
            pub fn acosh(x: f64) -> f64;
            pub fn atanh(x: f64) -> f64;
        }
    }
    pub fn asinh(x: f64) -> f64 {
        // SAFETY: a pure C99 math function: any double in, a double out, no memory access.
        unsafe { sys::asinh(x) }
    }
    pub fn acosh(x: f64) -> f64 {
        // SAFETY: as above.
        unsafe { sys::acosh(x) }
    }
    pub fn atanh(x: f64) -> f64 {
        // SAFETY: as above.
        unsafe { sys::atanh(x) }
    }
}
fn asinh(a: &[Value], c: &Ctx) -> R {
    n(clib::asinh(arg(c, a, 0)?))
}
fn acosh(a: &[Value], c: &Ctx) -> R {
    let x = arg(c, a, 0)?;
    if x < 1.0 {
        return Err(ErrCode::Num);
    }
    n(clib::acosh(x))
}
fn atanh(a: &[Value], c: &Ctx) -> R {
    let x = arg(c, a, 0)?;
    if x <= -1.0 || x >= 1.0 {
        return Err(ErrCode::Num);
    }
    n(clib::atanh(x))
}
fn acoth(a: &[Value], c: &Ctx) -> R {
    let x = arg(c, a, 0)?;
    if x.abs() <= 1.0 {
        return Err(ErrCode::Num);
    }
    n(0.5 * ((x + 1.0) / (x - 1.0)).ln())
}
fn degrees(a: &[Value], c: &Ctx) -> R {
    n(arg(c, a, 0)? * 180.0 / std::f64::consts::PI)
}
fn radians(a: &[Value], c: &Ctx) -> R {
    n(arg(c, a, 0)? * std::f64::consts::PI / 180.0)
}
fn sqrtpi(a: &[Value], c: &Ctx) -> R {
    let x = arg(c, a, 0)?;
    if x < 0.0 {
        return Err(ErrCode::Num);
    }
    n((x * std::f64::consts::PI).sqrt())
}

// ---------- number systems ----------

const RCH: [char; 7] = ['M', 'D', 'C', 'L', 'X', 'V', 'I'];
const RVAL: [f64; 7] = [1000.0, 500.0, 100.0, 50.0, 10.0, 5.0, 1.0];
fn roman(a: &[Value], c: &Ctx) -> R {
    let mut nn = arg(c, a, 0)?.trunc();
    let mut form = 0.0;
    if !is_missing(a.get(1)) {
        form = match scalar(c, &a[1])? {
            Value::Bool(b) => {
                if b {
                    0.0
                } else {
                    4.0
                }
            }
            Value::Blank => 0.0,
            f => c.num(&f)?.trunc(),
        };
    }
    if !(0.0..=3999.0).contains(&nn) || !(0.0..=4.0).contains(&form) {
        return Err(ErrCode::Value);
    }
    let mut out = String::new();
    for i in 0..=3 {
        let mut idx = 2 * i;
        let digit = (nn / RVAL[idx]).floor();
        if digit % 5.0 == 4.0 {
            let idx2 = if digit == 4.0 { idx - 1 } else { idx - 2 };
            let mut steps = 0.0;
            while steps < form && idx < 6 {
                steps += 1.0;
                if RVAL[idx2] - RVAL[idx + 1] <= nn {
                    idx += 1;
                } else {
                    steps = form;
                }
            }
            out.push(RCH[idx]);
            out.push(RCH[idx2]);
            nn = nn + RVAL[idx] - RVAL[idx2];
        } else {
            if digit > 4.0 {
                out.push(RCH[idx - 1]);
            }
            for _ in 0..(digit % 5.0) as usize {
                out.push(RCH[idx]);
            }
            nn %= RVAL[idx];
        }
    }
    Ok(Value::text(&out))
}
fn roman_val(ch: char) -> Option<f64> {
    Some(match ch {
        'I' => 1.0,
        'V' => 5.0,
        'X' => 10.0,
        'L' => 50.0,
        'C' => 100.0,
        'D' => 500.0,
        'M' => 1000.0,
        _ => return None,
    })
}
fn arabic(a: &[Value], c: &Ctx) -> R {
    let s = numfmt::input::js_trim(&text(c, a.first(), None)?).to_uppercase();
    let cs: Vec<char> = s.chars().collect();
    if s.encode_utf16().count() > 255 {
        return Err(ErrCode::Value);
    }
    let (sign, cs) = if cs.first() == Some(&'-') { (-1.0, &cs[1..]) } else { (1.0, &cs[..]) };
    let mut total = 0.0;
    for i in 0..cs.len() {
        let v = roman_val(cs[i]).ok_or(ErrCode::Value)?;
        let nx = if i + 1 < cs.len() { roman_val(cs[i + 1]).ok_or(ErrCode::Value)? } else { 0.0 };
        total += if v < nx { -v } else { v };
    }
    n(sign * total)
}
const DIGITS: &[u8; 36] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
fn base_fn(a: &[Value], c: &Ctx) -> R {
    let mut nn = arg(c, a, 0)?.trunc();
    let radix = arg(c, a, 1)?.trunc();
    let min_len = if is_missing(a.get(2)) { 0.0 } else { arg(c, a, 2)?.trunc() };
    if nn < 0.0 || nn >= MAX_SAFE || !(2.0..=36.0).contains(&radix) || !(0.0..=255.0).contains(&min_len) {
        return Err(ErrCode::Num);
    }
    let mut s = Vec::new();
    loop {
        s.push(DIGITS[(nn % radix) as usize]);
        nn = (nn / radix).floor();
        if nn <= 0.0 {
            break;
        }
    }
    while s.len() < min_len as usize {
        s.push(b'0');
    }
    s.reverse();
    Ok(Value::text(&String::from_utf8(s).unwrap_or_default()))
}
fn decimal(a: &[Value], c: &Ctx) -> R {
    let s = numfmt::input::js_trim(&text(c, a.first(), None)?).to_uppercase();
    let radix = arg(c, a, 1)?.trunc();
    if !(2.0..=36.0).contains(&radix) || s.encode_utf16().count() > 255 {
        return Err(ErrCode::Num);
    }
    let mut v = 0.0;
    for ch in s.chars() {
        let d = DIGITS.iter().position(|&b| char::from(b) == ch).ok_or(ErrCode::Num)? as f64;
        if d >= radix {
            return Err(ErrCode::Num);
        }
        v = v * radix + d;
    }
    if v >= MAX_SAFE {
        return Err(ErrCode::Num);
    }
    n(v)
}

fn seriessum(a: &[Value], c: &Ctx) -> R {
    let (x, nn, m) = (arg(c, a, 0)?, arg(c, a, 1)?, arg(c, a, 2)?);
    let cs = flatten(c, &a[3]);
    let mut s = 0.0;
    for (i, v) in cs.iter().enumerate() {
        match v {
            Value::Err(e) => return Err(*e),
            Value::Num(k) => s += k * js_pow(x, nn + i as f64 * m),
            _ => return Err(ErrCode::Value),
        }
    }
    n(check_num(s)?)
}

// ---------- matrices ----------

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
fn square(c: &Ctx, v: &Value) -> R<Vec<Vec<f64>>> {
    let (r, k) = dims(v);
    if r != k {
        return Err(ErrCode::Value);
    }
    num_matrix(c, v)
}
fn mdeterm(a: &[Value], c: &Ctx) -> R {
    let mut m = square(c, &a[0])?;
    let size = m.len();
    let mut det = 1.0;
    for col in 0..size {
        let mut p = col;
        for r in col + 1..size {
            if m[r][col].abs() > m[p][col].abs() {
                p = r;
            }
        }
        if m[p][col] == 0.0 {
            return n(0.0);
        }
        if p != col {
            m.swap(p, col);
            det = -det;
        }
        det *= m[col][col];
        for r in col + 1..size {
            let f = m[r][col] / m[col][col];
            for k in col..size {
                m[r][k] -= f * m[col][k];
            }
        }
    }
    n(r15(det))
}
fn minverse(a: &[Value], c: &Ctx) -> R {
    let am = square(c, &a[0])?;
    let size = am.len();
    let mut m: Vec<Vec<f64>> = am
        .iter()
        .enumerate()
        .map(|(i, r)| {
            let mut row = r.clone();
            row.extend((0..size).map(|j| if i == j { 1.0 } else { 0.0 }));
            row
        })
        .collect();
    let scale = am.iter().flatten().fold(0.0f64, |s, x| s.max(x.abs()));
    for col in 0..size {
        let mut p = col;
        for r in col + 1..size {
            if m[r][col].abs() > m[p][col].abs() {
                p = r;
            }
        }
        if m[p][col].abs() <= scale * 1e-15 {
            return Err(ErrCode::Num);
        }
        if p != col {
            m.swap(p, col);
        }
        let pv = m[col][col];
        for k in 0..2 * size {
            m[col][k] /= pv;
        }
        for r in 0..size {
            if r == col || m[r][col] == 0.0 {
                continue;
            }
            let f = m[r][col];
            for k in 0..2 * size {
                m[r][k] -= f * m[col][k];
            }
        }
    }
    let inv: Vec<Vec<f64>> = m.into_iter().map(|row| row[size..].to_vec()).collect();
    let big = inv.iter().flatten().fold(0.0f64, |s, x| s.max(x.abs()));
    // snap rounding noise (relative to the largest entry) to zero
    Ok(Value::arr(Matrix {
        rows: size,
        cols: size,
        cells: inv.into_iter().flatten().map(|x| Value::Num(if x.abs() < big * 1e-15 { 0.0 } else { x })).collect(),
    }))
}
fn mmult(a: &[Value], c: &Ctx) -> R {
    let am = num_matrix(c, &a[0])?;
    let bm = num_matrix(c, &a[1])?;
    if am.first().map_or(0, Vec::len) != bm.len() || bm.is_empty() {
        return Err(ErrCode::Value);
    }
    let (rows, cols) = (am.len(), bm[0].len());
    let mut cells = Vec::with_capacity(rows * cols);
    for row in &am {
        for j in 0..cols {
            let mut s = 0.0;
            for (k, b) in bm.iter().enumerate() {
                s += row[k] * b[j];
            }
            cells.push(Value::Num(s));
        }
    }
    Ok(Value::arr(Matrix { rows, cols, cells }))
}
fn munit(a: &[Value], c: &Ctx) -> R {
    let k = arg(c, a, 0)?.trunc();
    if k < 1.0 {
        return Err(ErrCode::Value);
    }
    let size = k as usize;
    // over 10 million cells is #NUM! (v0 ran out of memory)
    if k * k > 1e7 {
        return Err(ErrCode::Num);
    }
    Ok(Value::arr(Matrix {
        rows: size,
        cols: size,
        cells: (0..size * size).map(|i| Value::Num(if i / size == i % size { 1.0 } else { 0.0 })).collect(),
    }))
}

pub(super) fn register(m: &mut Reg) {
    use FnKind::{Plain, Scalar};
    let s = |f| Scalar(f, &[]);
    for (name, min, max, kind) in [
        ("SUMSQ", 1, None, Plain(sumsq)),
        ("SUMX2MY2", 2, Some(2), Plain(sumx2my2)),
        ("SUMX2PY2", 2, Some(2), Plain(sumx2py2)),
        ("SUMXMY2", 2, Some(2), Plain(sumxmy2)),
        ("QUOTIENT", 2, Some(2), s(quotient)),
        ("GCD", 1, None, Plain(gcd)),
        ("LCM", 1, None, Plain(lcm)),
        ("FACT", 1, Some(1), s(fact)),
        ("FACTDOUBLE", 1, Some(1), s(factdouble)),
        ("COMBIN", 2, Some(2), s(combin)),
        ("COMBINA", 2, Some(2), s(combina)),
        ("PERMUT", 2, Some(2), s(permut)),
        ("PERMUTATIONA", 2, Some(2), s(permutationa)),
        ("MULTINOMIAL", 1, None, Plain(multinomial)),
        ("EXP", 1, Some(1), s(exp)),
        ("LN", 1, Some(1), s(ln)),
        ("LOG10", 1, Some(1), s(log10)),
        ("LOG", 1, Some(2), s(log)),
        ("CEILING", 2, Some(2), s(ceiling)),
        ("FLOOR", 2, Some(2), s(floor)),
        ("CEILING.PRECISE", 1, Some(2), s(ceiling_precise)),
        ("ISO.CEILING", 1, Some(2), s(ceiling_precise)),
        ("FLOOR.PRECISE", 1, Some(2), s(floor_precise)),
        ("CEILING.MATH", 1, Some(3), s(ceiling_math)),
        ("FLOOR.MATH", 1, Some(3), s(floor_math)),
        ("MROUND", 2, Some(2), s(mround)),
        ("EVEN", 1, Some(1), s(even)),
        ("ODD", 1, Some(1), s(odd)),
        ("RAND", 0, Some(0), Plain(rand)),
        ("RANDBETWEEN", 2, Some(2), s(randbetween)),
        ("SIN", 1, Some(1), s(sin)),
        ("COS", 1, Some(1), s(cos)),
        ("TAN", 1, Some(1), s(tan)),
        ("COT", 1, Some(1), s(cot)),
        ("CSC", 1, Some(1), s(csc)),
        ("SEC", 1, Some(1), s(sec)),
        ("ASIN", 1, Some(1), s(asin)),
        ("ACOS", 1, Some(1), s(acos)),
        ("ATAN", 1, Some(1), s(atan)),
        ("ATAN2", 2, Some(2), s(atan2)),
        ("ACOT", 1, Some(1), s(acot)),
        ("SINH", 1, Some(1), s(sinh)),
        ("COSH", 1, Some(1), s(cosh)),
        ("TANH", 1, Some(1), s(tanh)),
        ("COTH", 1, Some(1), s(coth)),
        ("CSCH", 1, Some(1), s(csch)),
        ("SECH", 1, Some(1), s(sech)),
        ("ASINH", 1, Some(1), s(asinh)),
        ("ACOSH", 1, Some(1), s(acosh)),
        ("ATANH", 1, Some(1), s(atanh)),
        ("ACOTH", 1, Some(1), s(acoth)),
        ("DEGREES", 1, Some(1), s(degrees)),
        ("RADIANS", 1, Some(1), s(radians)),
        ("SQRTPI", 1, Some(1), s(sqrtpi)),
        ("ROMAN", 1, Some(2), s(roman)),
        ("ARABIC", 1, Some(1), s(arabic)),
        ("BASE", 2, Some(3), s(base_fn)),
        ("DECIMAL", 2, Some(2), s(decimal)),
        ("SERIESSUM", 4, Some(4), Scalar(seriessum, &[3])),
        ("MDETERM", 1, Some(1), Plain(mdeterm)),
        ("MINVERSE", 1, Some(1), Plain(minverse)),
        ("MMULT", 2, Some(2), Plain(mmult)),
        ("MUNIT", 1, Some(1), Plain(munit)),
    ] {
        def(m, name, min, max, kind);
    }
}
