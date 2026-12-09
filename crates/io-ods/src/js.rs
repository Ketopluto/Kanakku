// SPDX-License-Identifier: MIT OR Apache-2.0
//! JavaScript number conversions the v0 reader relies on (`+s`, `parseFloat`, `Math.round`).

use numfmt::input::js_trim;

/// `+s` (`Number(s)`): whitespace trimmed, empty -> 0, decimal / `Infinity` / `0x..`, `0o..`, `0b..`; NaN otherwise.
pub fn number(s: &str) -> f64 {
    let t = js_trim(s);
    if t.is_empty() {
        return 0.0;
    }
    for (p, radix) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(d) = t.strip_prefix(p) {
            if d.is_empty() || !d.chars().all(|c| c.is_digit(radix)) {
                return f64::NAN;
            }
            return d.chars().fold(0.0, |acc, c| acc * f64::from(radix) + f64::from(c.to_digit(radix).unwrap_or(0)));
        }
    }
    let (sign, body) = match t.as_bytes()[0] {
        b'-' => (-1.0, &t[1..]),
        b'+' => (1.0, &t[1..]),
        _ => (1.0, t),
    };
    if body == "Infinity" {
        return sign * f64::INFINITY;
    }
    if decimal_len(body) != body.len() || body.is_empty() {
        return f64::NAN;
    }
    sign * body.parse::<f64>().unwrap_or(f64::NAN)
}

/// Length of the leading JavaScript decimal literal (`1`, `1.`, `.5`, `1e5`), 0 when there is none.
fn decimal_len(s: &str) -> usize {
    let b = s.as_bytes();
    let mut i = 0;
    let int = b.iter().take_while(|c| c.is_ascii_digit()).count();
    i += int;
    let mut frac = 0;
    if b.get(i) == Some(&b'.') {
        frac = b[i + 1..].iter().take_while(|c| c.is_ascii_digit()).count();
        if int == 0 && frac == 0 {
            return 0;
        }
        i += 1 + frac;
    }
    if int == 0 && frac == 0 {
        return 0;
    }
    if matches!(b.get(i), Some(b'e' | b'E')) {
        let mut k = i + 1;
        if matches!(b.get(k), Some(b'+' | b'-')) {
            k += 1;
        }
        let e = b[k.min(b.len())..].iter().take_while(|c| c.is_ascii_digit()).count();
        if e > 0 {
            i = k + e;
        }
    }
    i
}

/// `parseFloat(s)`: the longest leading decimal (after whitespace), NaN when there is none.
pub fn parse_float(s: &str) -> f64 {
    let t = js_trim(s);
    let (sign, body) = match t.as_bytes().first() {
        Some(b'-') => (-1.0, &t[1..]),
        Some(b'+') => (1.0, &t[1..]),
        _ => (1.0, t),
    };
    if body.starts_with("Infinity") {
        return sign * f64::INFINITY;
    }
    let n = decimal_len(body);
    if n == 0 {
        return f64::NAN;
    }
    let lit = &body[..n];
    let lit = if lit.ends_with('.') { &lit[..n - 1] } else { lit };
    sign * lit.parse::<f64>().unwrap_or(f64::NAN)
}

/// `Math.round`.
pub fn round(x: f64) -> f64 {
    numfmt::jsnum::js_round(x)
}

thread_local! {
    /// The error `String.prototype.repeat` would have thrown while reading (the read then fails with it).
    static THROWN: std::cell::RefCell<Option<String>> = const { std::cell::RefCell::new(None) };
}

/// Takes the error a JavaScript built-in would have thrown since the last call.
pub fn take_thrown() -> Option<String> {
    THROWN.with(|t| t.borrow_mut().take())
}

fn throw(m: &str) {
    THROWN.with(|t| {
        let mut t = t.borrow_mut();
        if t.is_none() {
            *t = Some(m.to_string());
        }
    });
}

/// The count `String.prototype.repeat` uses (truncated). A negative or infinite count is the RangeError the
/// page throws; a string past 100 MB is its out-of-memory error (both recorded for [`take_thrown`]).
#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
pub fn repeat_count(n: f64) -> usize {
    if n.is_nan() {
        return 0;
    }
    if n.trunc() < 0.0 || n.is_infinite() {
        throw("String.prototype.repeat argument must be greater than or equal to 0 and not be Infinity");
        return 0;
    }
    if n > 100_000_000.0 {
        throw("Out of memory");
        return 0;
    }
    n as usize
}

/// `x || d` for a number.
pub fn or(x: f64, d: f64) -> f64 {
    if x.is_nan() || x == 0.0 {
        d
    } else {
        x
    }
}

/// JavaScript `String(n)` for a number.
pub fn num_str(n: f64) -> String {
    numfmt::jsnum::js_string(n)
}
