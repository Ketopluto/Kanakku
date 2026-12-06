// SPDX-License-Identifier: MIT OR Apache-2.0
//! Number-to-text conversions with ECMAScript semantics (`toFixed`, `toPrecision`, `toExponential`,
//! `String(number)`), and the v0 General display built on them (legacy/js/core/numfmt.js `formatGeneral`,
//! legacy/js/big/worker.js `dispNumFn`). The native data-table engine filters and searches by displayed text,
//! so it must produce exactly the text the UI shows.
//!
//! ECMAScript rounds the *exact* binary value to the requested digits, and on an exact tie picks the larger
//! magnitude. Rust's formatter rounds ties to even, so rounding here is done on the exact decimal expansion.

// Names follow the ECMAScript algorithm steps (x, n, k, e, s, p); exact float equality is intended there.
#![allow(clippy::many_single_char_names, clippy::float_cmp)]

/// Exact decimal digits of `|x|` (finite, non-zero): `(digits, exp10)` with `x = 0.d1d2d3... * 10^exp10`.
fn exact_digits(x: f64) -> (Vec<u8>, i32) {
    // a double's exact expansion has at most 767 significant digits; 800 keeps every one
    digits_of(&format!("{:.800e}", x.abs()))
}

fn digits_of(s: &str) -> (Vec<u8>, i32) {
    let (mant, exp) = s.split_once('e').unwrap_or((s, "0"));
    let exp: i32 = exp.parse().unwrap_or(0);
    let mut digits: Vec<u8> = mant.bytes().filter(u8::is_ascii_digit).map(|b| b - b'0').collect();
    while digits.len() > 1 && digits.last() == Some(&0) {
        digits.pop();
    }
    (digits, exp + 1)
}

/// At least the first `need` exact significant digits of `|x|` (possibly more), as [`exact_digits`].
///
/// Formats `need + 24` digits, which Rust rounds; the first `need` of them are exact unless the 24 digits after
/// them are all 0 or all 9 (a carry could have reached them), in which case the full expansion is used.
fn exact_prefix(x: f64, need: usize) -> (Vec<u8>, i32) {
    const GUARD: usize = 24;
    let s = format!("{:.*e}", need + GUARD, x.abs());
    let (mant, exp) = s.split_once('e').unwrap_or((&s, "0"));
    let ds: Vec<u8> = mant.bytes().filter(u8::is_ascii_digit).map(|b| b - b'0').collect();
    let guard = &ds[need.min(ds.len())..];
    if guard.iter().all(|&d| d == 0) || guard.iter().all(|&d| d == 9) {
        return exact_digits(x);
    }
    let mut out = ds;
    out.truncate(need);
    (out, exp.parse::<i32>().unwrap_or(0) + 1)
}

/// `|x| * 10^fd` exactly, as (quotient, remainder is zero, rounded half up), when it fits in 128-bit integer
/// arithmetic (`0 <= fd <= 22`); `None` otherwise.
fn scaled(x: f64, fd: i32) -> Option<(u128, bool, u128)> {
    if !(0..=22).contains(&fd) || !x.is_finite() {
        return None;
    }
    let bits = x.abs().to_bits();
    let be = i32::try_from((bits >> 52) & 0x7ff).ok()?;
    let frac = bits & ((1u64 << 52) - 1);
    let (m, e) = if be == 0 { (frac, -1074) } else { (frac | (1u64 << 52), be - 1075) };
    let prod = u128::from(m).checked_mul(10u128.pow(fd.unsigned_abs()))?;
    if e >= 0 {
        let sh = e.unsigned_abs();
        if sh >= 128 || prod.leading_zeros() < sh {
            return None;
        }
        let v = prod << sh;
        return Some((v, true, v));
    }
    let k = e.unsigned_abs();
    if k > 128 {
        // prod < 2^128 <= 2^(k-1): below one half
        return Some((0, prod == 0, 0));
    }
    if k == 128 {
        return None;
    }
    let q = prod >> k;
    let r = prod & ((1u128 << k) - 1);
    let up = r >= 1u128 << (k - 1);
    Some((q, r == 0, if up { q + 1 } else { q }))
}

/// The first `p` significant digits of `|x|` rounded half up, and the decimal exponent of the first one.
fn sig_digits(x: f64, p: usize) -> (String, i32) {
    let pi = i32::try_from(p).unwrap_or(i32::MAX);
    // fast exact path: guess the exponent, scale to p digits, correct the guess if needed
    let mut e10 = x.abs().log10().floor();
    if e10.is_finite() {
        for _ in 0..3 {
            // the guess is an integer well inside i32
            #[allow(clippy::cast_possible_truncation)]
            let e = e10 as i32;
            let Some((_, _, q)) = scaled(x, pi - 1 - e) else { break };
            let lo = 10u128.pow(p.saturating_sub(1).try_into().unwrap_or(0));
            let hi = lo * 10;
            if q < lo {
                e10 -= 1.0;
            } else if q > hi {
                e10 += 1.0;
            } else if q == hi {
                // rounding carried into a new digit (or the guess was one low): 1000…, one exponent up
                return (format!("1{}", "0".repeat(p - 1)), e + 1);
            } else {
                return (q.to_string(), e);
            }
        }
    }
    let (d, e) = exact_prefix(x, p + 1);
    let (r, e) = round_sig(&d, e, p);
    (digit_str(&r), e - 1)
}

/// Rounds `digits` (as from [`exact_digits`]) to `n` significant digits, half up (ECMAScript ties go to the
/// larger magnitude). Returns the rounded digits (exactly `n`, zero-padded) and the possibly bumped exponent.
fn round_sig(digits: &[u8], exp10: i32, n: usize) -> (Vec<u8>, i32) {
    let mut out: Vec<u8> = digits.iter().copied().take(n).collect();
    out.resize(n, 0);
    let mut exp = exp10;
    if digits.get(n).is_some_and(|&d| d >= 5) {
        let mut i = n;
        loop {
            if i == 0 {
                out.insert(0, 1);
                out.truncate(n);
                exp += 1;
                break;
            }
            i -= 1;
            if out[i] == 9 {
                out[i] = 0;
            } else {
                out[i] += 1;
                break;
            }
        }
    }
    (out, exp)
}

fn digit_str(d: &[u8]) -> String {
    d.iter().map(|&x| char::from(b'0' + x)).collect()
}

/// `Number.prototype.toExponential(fd)`.
pub fn to_exponential(x: f64, fd: usize) -> String {
    if !x.is_finite() {
        return js_string(x);
    }
    let sign = if x < 0.0 { "-" } else { "" };
    if x == 0.0 {
        let frac = if fd > 0 { format!(".{}", "0".repeat(fd)) } else { String::new() };
        return format!("0{frac}e+0");
    }
    let (s, exp) = sig_digits(x, fd + 1);
    let es = if exp >= 0 { format!("+{exp}") } else { exp.to_string() };
    if fd == 0 {
        format!("{sign}{s}e{es}")
    } else {
        format!("{sign}{}.{}e{es}", &s[..1], &s[1..])
    }
}

/// `Number.prototype.toFixed(fd)`.
pub fn to_fixed(x: f64, fd: usize) -> String {
    if !x.is_finite() || x.abs() >= 1e21 {
        return js_string(x);
    }
    let sign = if x < 0.0 { "-" } else { "" };
    let a = x.abs();
    if let Some((_, _, q)) = scaled(a, i32::try_from(fd).unwrap_or(i32::MAX)) {
        let mut t = q.to_string();
        if t.len() <= fd {
            t = format!("{}{t}", "0".repeat(fd + 1 - t.len()));
        }
        if fd > 0 {
            t.insert(t.len() - fd, '.');
        }
        return format!("{sign}{t}");
    }
    let int_part: String;
    let mut frac: Vec<u8>;
    if a == 0.0 {
        int_part = "0".into();
        frac = vec![0; fd];
    } else {
        // decimal exponent first (from a short rendering), then just the digits rounding needs
        let e0 = digits_of(&format!("{a:.1e}")).1 + 1;
        let need = usize::try_from(e0 + i32::try_from(fd).unwrap_or(i32::MAX) + 2).unwrap_or(1).max(2);
        let (d, e) = exact_prefix(a, need);
        // number of significant digits that land at or before decimal place fd
        let keep = e + i32::try_from(fd).unwrap_or(i32::MAX);
        if keep <= 0 {
            // everything is below the last kept decimal: rounds to 0 or to 1 unit in the last place
            let up = keep == 0 && d.first().is_some_and(|&x| x >= 5);
            int_part = if up && fd == 0 { "1".into() } else { "0".into() };
            frac = vec![0; fd];
            if up && fd > 0 {
                frac[fd - 1] = 1;
            }
        } else {
            let (r, e2) = round_sig(&d, e, usize::try_from(keep).unwrap_or(0));
            // r holds the digits from 10^(e2-1) down to 10^-fd
            let int_len = usize::try_from(e2.max(0)).unwrap_or(0);
            let mut all = r;
            if e2 < 0 {
                let mut z = vec![0u8; usize::try_from(-e2).unwrap_or(0)];
                z.extend(all);
                all = z;
            }
            let total = int_len + fd;
            all.resize(total, 0);
            int_part = if int_len == 0 { "0".into() } else { digit_str(&all[..int_len]) };
            frac = all[int_len..].to_vec();
        }
    }
    if fd == 0 {
        format!("{sign}{int_part}")
    } else {
        format!("{sign}{int_part}.{}", digit_str(&frac))
    }
}

/// `Number.prototype.toPrecision(p)`.
pub fn to_precision(x: f64, p: usize) -> String {
    if !x.is_finite() {
        return js_string(x);
    }
    let sign = if x < 0.0 { "-" } else { "" };
    if x == 0.0 {
        return if p > 1 { format!("0.{}", "0".repeat(p - 1)) } else { "0".into() };
    }
    let (s, exp) = sig_digits(x, p);
    let pi = i32::try_from(p).unwrap_or(i32::MAX);
    if exp < -6 || exp >= pi {
        let es = if exp >= 0 { format!("+{exp}") } else { exp.to_string() };
        return if p == 1 { format!("{sign}{s}e{es}") } else { format!("{sign}{}.{}e{es}", &s[..1], &s[1..]) };
    }
    if exp == pi - 1 {
        return format!("{sign}{s}");
    }
    if exp >= 0 {
        let k = usize::try_from(exp + 1).unwrap_or(0);
        return format!("{sign}{}.{}", &s[..k], &s[k..]);
    }
    format!("{sign}0.{}{s}", "0".repeat(usize::try_from(-(exp + 1)).unwrap_or(0)))
}

/// `String(x)` for a number (shortest round-trip digits, ECMAScript layout).
pub fn js_string(x: f64) -> String {
    if x.is_nan() {
        return "NaN".into();
    }
    if x.is_infinite() {
        return if x > 0.0 { "Infinity".into() } else { "-Infinity".into() };
    }
    if x == 0.0 {
        return "0".into();
    }
    // integers below 2^53 are exact, and their shortest round-trip digits are the integer itself
    if x.fract() == 0.0 && x.abs() < 9_007_199_254_740_992.0 {
        // in range and integral, so the conversion is exact
        #[allow(clippy::cast_possible_truncation)]
        return (x as i64).to_string();
    }
    let sign = if x < 0.0 { "-" } else { "" };
    // Rust's `{:e}` gives the shortest digits that round-trip, as ECMAScript requires
    let s = format!("{:e}", x.abs());
    let (mant, exp) = s.split_once('e').unwrap_or((&s, "0"));
    let mut digits: String = mant.chars().filter(char::is_ascii_digit).collect();
    // When |x| lies exactly halfway between two shortest candidates that both round-trip, ECMAScript takes
    // the one with the even last digit; Rust may take the other.
    // a tie needs |x| to be exactly k+1 significant digits ending in 5
    let k1 = i32::try_from(digits.len()).unwrap_or(i32::MAX) + 1;
    let n0 = exp.parse::<i32>().unwrap_or(0) + 1;
    let tie_possible = match scaled(x, k1 - n0) {
        Some((q, exact, _)) => exact && q % 10 == 5,
        None => true, // out of fast range: check exactly below
    };
    let exact = if tie_possible { exact_digits(x).0 } else { Vec::new() };
    if tie_possible && exact.len() == digits.len() + 1 && exact.last() == Some(&5) {
        let lo = digit_str(&exact[..digits.len()]);
        let (hi_d, _) = round_sig(&exact, 0, digits.len());
        let hi = digit_str(&hi_d);
        let pick = if lo.as_bytes().last().is_some_and(|d| (d - b'0') % 2 == 0) { lo } else { hi };
        if pick.len() == digits.len() && pick != digits {
            let cand: f64 = format!("0.{pick}e{}", exp.parse::<i32>().unwrap_or(0) + 1).parse().unwrap_or(f64::NAN);
            if cand == x.abs() {
                digits = pick;
            }
        }
    }
    let k = i32::try_from(digits.len()).unwrap_or(i32::MAX);
    let n = exp.parse::<i32>().unwrap_or(0) + 1;
    let body = if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat(usize::try_from(n - k).unwrap_or(0)))
    } else if 0 < n && n <= 21 {
        let n = usize::try_from(n).unwrap_or(0);
        format!("{}.{}", &digits[..n], &digits[n..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat(usize::try_from(-n).unwrap_or(0)))
    } else {
        let e = n - 1;
        let es = if e >= 0 { format!("+{e}") } else { e.to_string() };
        if k == 1 {
            format!("{digits}e{es}")
        } else {
            format!("{}.{}e{es}", &digits[..1], &digits[1..])
        }
    };
    format!("{sign}{body}")
}

/// v0 `stripDec`: drop trailing zeros (and a trailing point) from the mantissa; looks for an upper-case `E`.
fn strip_dec(o: &str) -> String {
    let (m, ex) = o.find('E').map_or((o, ""), |i| (&o[..i], &o[i..]));
    let mut m = m.to_string();
    if m.contains('.') {
        while m.ends_with('0') {
            m.pop();
        }
        if m.ends_with('.') {
            m.pop();
        }
    }
    m + ex
}

/// v0 `normExp`: upper-case, and pad a one-digit exponent to two digits.
fn norm_exp(o: &str) -> String {
    let u = o.to_uppercase();
    let b = u.as_bytes();
    let n = b.len();
    if n >= 3 && b[n - 1].is_ascii_digit() && matches!(b[n - 2], b'+' | b'-') && b[n - 3] == b'E' {
        return format!("{}0{}", &u[..n - 1], &u[n - 1..]);
    }
    u
}

/// v0 `formatGeneral(v)` (standard width, 11 characters).
pub fn format_general(v: f64) -> String {
    if v == 0.0 {
        return "0".into();
    }
    let a = v.abs();
    let big_v = a.log10().floor();
    let w = if v < 0.0 { 12 } else { 11 };
    let exp5 = || strip_dec(&norm_exp(&to_exponential(v, 5)));
    let mut o;
    if (-4.0..=-1.0).contains(&big_v) {
        // 10 + V is between 6 and 9 here
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        let p = (10.0 + big_v) as usize;
        o = strip_dec(&to_precision(v, p));
        if o.len() > w {
            o = exp5();
        }
    } else if big_v.abs() <= 9.0 {
        o = strip_dec(&to_fixed(v, 12));
        if o.len() > w {
            o = strip_dec(&to_precision(v, 10));
            if o.contains('e') {
                o = strip_dec(&norm_exp(&o));
            }
        }
        if o.len() > w {
            o = exp5();
        }
    } else if big_v == 10.0 {
        let f = to_fixed(v, 10);
        o = strip_dec(&f.chars().take(12).collect::<String>());
        if o.len() > w {
            o = exp5();
        }
    } else {
        o = exp5();
    }
    o
}

/// The text a number shows in a General-formatted data-table column (v0 `dispNumFn` without a format).
pub fn display_general(v: f64) -> String {
    if v == v.floor() && v < 1e11 && v > -1e11 {
        js_string(v)
    } else {
        format_general(v)
    }
}

/// The full value of a number as text, for CSV export and search: whole numbers below 2^53 exactly, others
/// at 15 significant digits (the precision spreadsheets keep), so `0.1 + 0.2` gives `0.3` and a 12-digit
/// product code keeps all its digits (the General display would show it as `7.75786E+11`).
pub fn value_text(v: f64) -> String {
    if v.fract() == 0.0 && v.abs() < 9_007_199_254_740_992.0 {
        return js_string(v);
    }
    js_string(round15(v))
}

/// `parseFloat(x.toPrecision(15))` (v0 `round15`).
pub fn round15(x: f64) -> f64 {
    if !x.is_finite() || x == 0.0 {
        return x;
    }
    to_precision(x, 15).parse().unwrap_or(x)
}

/// v0 `numEq`: equal, or equal at 15 significant digits.
pub fn num_eq(a: f64, b: f64) -> bool {
    if a == b {
        return true;
    }
    // values that differ beyond the 15th significant digit can't round to the same 15 digits
    let m = a.abs().max(b.abs());
    if !(a - b).abs().le(&(m * 1e-13)) {
        return false;
    }
    round15(a) == round15(b)
}

/// JavaScript's `Math.pow` as JavaScriptCore computes it: whole exponents from 0 to 1000 by repeated
/// squaring (so the last digit matches the v0 engine), others by the C library.
pub fn js_pow(x: f64, y: f64) -> f64 {
    if y.is_nan() || (y.is_infinite() && x.abs() == 1.0) {
        return f64::NAN;
    }
    if y.fract() == 0.0 && (0.0..=1000.0).contains(&y) {
        // y is a whole number in 0..=1000
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        let mut n = y as u32;
        let (mut result, mut base) = (1.0f64, x);
        while n != 0 {
            if n & 1 == 1 {
                result *= base;
            }
            base *= base;
            n >>= 1;
        }
        return result;
    }
    // JavaScriptCore computes these through sqrt
    if x.is_finite() && x != 0.0 {
        if y == 0.5 {
            return x.sqrt();
        }
        if y == -0.5 {
            return 1.0 / x.sqrt();
        }
    }
    x.powf(y)
}

/// JavaScript's `Math.round`: halves round up (toward +infinity); -0 for small negatives.
pub fn js_round(x: f64) -> f64 {
    let f = x.floor();
    let r = if x - f >= 0.5 { f + 1.0 } else { f };
    if r == 0.0 && x.is_sign_negative() {
        -0.0
    } else {
        r
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fixed_precision_exponential_match_ecmascript() {
        assert_eq!(to_fixed(1.005, 2), "1.00"); // 1.005 is just below 1.005
        assert_eq!(to_fixed(0.000_122_070_312_5, 12), "0.000122070313"); // exact tie: larger magnitude
        assert_eq!(to_fixed(-0.0001, 2), "-0.00");
        assert_eq!(to_fixed(2.5, 0), "3");
        assert_eq!(to_fixed(0.5, 0), "1");
        assert_eq!(to_fixed(0.4, 0), "0");
        assert_eq!(to_fixed(123.456, 1), "123.5");
        assert_eq!(to_fixed(1e21, 2), "1e+21");
        assert_eq!(to_precision(123_456.0, 2), "1.2e+5");
        assert_eq!(to_precision(0.000_123, 2), "0.00012");
        assert_eq!(to_precision(0.000_000_123, 2), "1.2e-7");
        assert_eq!(to_precision(99.99, 3), "100");
        assert_eq!(to_precision(1.25, 2), "1.3");
        assert_eq!(to_exponential(1.25, 1), "1.3e+0");
        assert_eq!(to_exponential(-9.99, 1), "-1.0e+1");
        assert_eq!(to_exponential(123_456.0, 5), "1.23456e+5");
    }

    #[test]
    fn js_string_layout() {
        assert_eq!(js_string(-0.0), "0");
        assert_eq!(js_string(123.0), "123");
        assert_eq!(js_string(0.1), "0.1");
        assert_eq!(js_string(1e21), "1e+21");
        assert_eq!(js_string(1.5e-7), "1.5e-7");
        assert_eq!(js_string(0.000_001), "0.000001");
        assert_eq!(js_string(123_456_789_012_345_680_000.0), "123456789012345680000");
        assert_eq!(js_string(-(784_990_794.0 + 65.0 / 256.0)), "-784990794.2539062");
        // tie: even last digit
    }

    #[test]
    fn general_display() {
        assert_eq!(display_general(61_126_900_166.0), "61126900166");
        assert_eq!(display_general(70_436_199_012.0), "70436199012");
        assert_eq!(display_general(123_456_789_012.0), "1.23457E+11");
        assert_eq!(display_general(0.1 + 0.2), "0.3");
        assert_eq!(display_general(1.0 / 3.0), "0.333333333");
        assert_eq!(display_general(-1.0 / 3.0), "-0.333333333");
        assert_eq!(display_general(0.000_012_3), "0.0000123");
        assert_eq!(display_general(0.000_000_012_3), "1.23E-08");
        assert_eq!(display_general(1_234.567_8), "1234.5678");
        assert_eq!(display_general(-0.0), "0");
    }

    #[test]
    fn value_text_keeps_digits() {
        assert_eq!(value_text(775_786_300_011.0), "775786300011");
        assert_eq!(value_text(9_007_199_254_740_991.0), "9007199254740991");
        assert_eq!(value_text(0.1 + 0.2), "0.3");
        assert_eq!(value_text(-0.0), "0");
        assert_eq!(value_text(1e21), "1e+21");
        assert_eq!(value_text(1.0 / 3.0), "0.333333333333333");
    }

    #[test]
    fn fifteen_digit_equality() {
        assert!(num_eq(0.1 + 0.2, 0.3));
        assert!(!num_eq(1.0, 1.000_000_000_001));
        assert!(num_eq(1e300, 1e300 * (1.0 + 1e-16)));
    }
}
