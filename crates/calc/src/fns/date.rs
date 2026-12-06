// SPDX-License-Identifier: MIT OR Apache-2.0
//! Date and time functions (v0 `functions/date.js`): the 1900 date system, including the fictitious
//! 1900-02-29 (serial 60).

// A line-by-line port of v0: registry signatures fix the Result return; integer casts mirror the JavaScript.
#![allow(
    clippy::unnecessary_wraps,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_precision_loss,
    clippy::float_cmp,
    clippy::many_single_char_names
)]

use std::collections::{HashMap, HashSet};

use numfmt::dates::{days_in_month, is_leap_year};
use numfmt::format::is_date_code as is_date_format;
use numfmt::format::serial_to_date;
use numfmt::input::js_trim;
use numfmt::jsnum::js_round;
use numfmt::{parse_input, Input};

use super::{boolean, flatten, is_missing, num, scalar, text as fh_str, FnDef, FnKind};
use crate::eval::Ctx;
use crate::value::{parse_number_like, to_number, ErrCode, Value, R};

type Reg = HashMap<&'static str, FnDef>;

/// 9999-12-31.
const MAX_SERIAL: f64 = 2_958_465.0;

fn n(v: f64) -> R {
    Ok(Value::Num(v))
}
fn given(a: &[Value], i: usize) -> bool {
    i < a.len() && !matches!(a[i], Value::Missing)
}
fn arg(c: &Ctx, a: &[Value], i: usize) -> R<f64> {
    num(c, a.get(i), None)
}

/// Days from 1970-01-01 to a proleptic Gregorian date (Howard Hinnant's algorithm).
const fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// v0 `OX.dateToSerial` for any whole numbers: months and days roll over, years 0..1899 are offset by 1900,
/// and the day is added in serial space (so 1900-02-29 is serial 60). `NaN` where JavaScript's `Date.UTC`
/// gives up (more than 100 million days from 1970).
pub(crate) fn ymd(y: f64, m: f64, d: f64) -> f64 {
    let y = if (0.0..1900.0).contains(&y) { y + 1900.0 } else { y };
    if !y.is_finite() || !m.is_finite() {
        return f64::NAN;
    }
    let ym = y + ((m - 1.0) / 12.0).floor();
    if ym.abs() > 1e7 {
        return f64::NAN;
    }
    let mn = (m - 1.0).rem_euclid(12.0);
    let from_1970 = days_from_civil(ym as i64, mn as i64 + 1, 1);
    if from_1970.abs() > 100_000_000 {
        return f64::NAN;
    }
    let mut days = from_1970 - days_from_civil(1899, 12, 31);
    if days >= 60 {
        days += 1;
    }
    days as f64 + (d - 1.0)
}

/// A date's year, month and day (as numbers, the way v0 computes with them).
#[derive(Clone, Copy)]
struct P {
    y: f64,
    m: f64,
    d: f64,
}
fn parts(serial: f64) -> R<P> {
    let p = serial_to_date(serial).ok_or(ErrCode::Num)?;
    Ok(P { y: p.y as f64, m: f64::from(p.m), d: f64::from(p.d) })
}
fn dim(y: f64, m: f64) -> f64 {
    f64::from(days_in_month(y as i32, m as u32))
}
fn is_last_of_month(p: P) -> bool {
    p.d == dim(p.y, p.m)
}
fn check_serial(s: f64) -> R {
    if (0.0..=MAX_SERIAL).contains(&s) {
        n(s)
    } else {
        Err(ErrCode::Num)
    }
}
/// Excel's weekday (0 = Sunday) of a serial: serial 1 (1900-01-01) is a Sunday by Excel's reckoning.
pub(crate) fn dow(serial: f64) -> f64 {
    ((serial.floor() + 6.0) % 7.0 + 7.0) % 7.0
}

/// An argument as a date serial (text is read like DATEVALUE); range-checked, not truncated.
fn serial_arg(c: &Ctx, v: &Value) -> R<f64> {
    let x = match scalar(c, v)? {
        Value::Blank => 0.0,
        Value::Num(x) => x,
        Value::Bool(b) => f64::from(u8::from(b)),
        Value::Text(s) => parse_number_like(&s, c.host.current_year()).ok_or(ErrCode::Value)?,
        _ => return Err(ErrCode::Value),
    };
    if x < 0.0 || x >= MAX_SERIAL + 1.0 {
        return Err(ErrCode::Num);
    }
    Ok(x)
}
fn day_arg(c: &Ctx, a: &[Value], i: usize) -> R<f64> {
    Ok(serial_arg(c, a.get(i).unwrap_or(&Value::Missing))?.floor())
}

// ----- constructors -----

fn date(a: &[Value], c: &Ctx) -> R {
    let (mut y, m, d) = (arg(c, a, 0)?.trunc(), arg(c, a, 1)?.trunc(), arg(c, a, 2)?.trunc());
    if !(0.0..=9999.0).contains(&y) {
        return Err(ErrCode::Num);
    }
    if y < 1900.0 {
        y += 1900.0;
    }
    check_serial(ymd(y, m, d))
}
fn time(a: &[Value], c: &Ctx) -> R {
    let (h, m, s) = (arg(c, a, 0)?.trunc(), arg(c, a, 1)?.trunc(), arg(c, a, 2)?.trunc());
    if h > 32767.0 || m > 32767.0 || s > 32767.0 {
        return Err(ErrCode::Num);
    }
    let total = h * 3600.0 + m * 60.0 + s;
    if total < 0.0 {
        return Err(ErrCode::Num);
    }
    n((total % 86400.0) / 86400.0)
}
fn today(_: &[Value], c: &Ctx) -> R {
    n(c.host.now_serial().floor())
}
fn now(_: &[Value], c: &Ctx) -> R {
    n(c.host.now_serial())
}

// ----- parts -----

fn year(a: &[Value], c: &Ctx) -> R {
    n(parts(day_arg(c, a, 0)?)?.y)
}
fn month(a: &[Value], c: &Ctx) -> R {
    n(parts(day_arg(c, a, 0)?)?.m)
}
fn day(a: &[Value], c: &Ctx) -> R {
    n(parts(day_arg(c, a, 0)?)?.d)
}
/// Seconds since midnight, rounded to the nearest second (as Excel's HOUR/MINUTE/SECOND do).
fn secs(c: &Ctx, a: &[Value]) -> R<f64> {
    let s = serial_arg(c, &a[0])?;
    let mut t = js_round((s - s.floor()) * 86400.0);
    if t >= 86400.0 {
        t -= 86400.0;
    }
    Ok(t)
}
fn hour(a: &[Value], c: &Ctx) -> R {
    n((secs(c, a)? / 3600.0).floor())
}
fn minute(a: &[Value], c: &Ctx) -> R {
    n((secs(c, a)? / 60.0).floor() % 60.0)
}
fn second(a: &[Value], c: &Ctx) -> R {
    n(secs(c, a)? % 60.0)
}

fn weekday(a: &[Value], c: &Ctx) -> R {
    let w = dow(day_arg(c, a, 0)?);
    let t = if given(a, 1) { arg(c, a, 1)?.trunc() } else { 1.0 };
    match t as i64 {
        _ if t.fract() != 0.0 || !t.is_finite() => Err(ErrCode::Num),
        1 | 17 => n(w + 1.0),
        2 | 11 => n((w + 6.0) % 7.0 + 1.0),
        3 => n((w + 6.0) % 7.0),
        12..=16 => n((w - (t - 10.0) + 7.0) % 7.0 + 1.0),
        _ => Err(ErrCode::Num),
    }
}

fn iso_week(serial: f64) -> R<f64> {
    let p = parts(serial)?;
    let iso_dow = (dow(serial) + 6.0) % 7.0; // Monday = 0
    let thu = serial - iso_dow + 3.0;
    let ty = if thu < 1.0 { p.y } else { parts(thu)?.y };
    let jan1 = ymd(ty, 1.0, 1.0);
    Ok(((thu - jan1) / 7.0).floor() + 1.0)
}
fn weeknum(a: &[Value], c: &Ctx) -> R {
    let s = day_arg(c, a, 0)?;
    let t = if given(a, 1) { arg(c, a, 1)?.trunc() } else { 1.0 };
    let start = if t == 1.0 || t == 17.0 {
        0.0
    } else if t == 2.0 || t == 11.0 {
        1.0
    } else if (12.0..=16.0).contains(&t) {
        t - 10.0
    } else if t == 21.0 {
        return n(iso_week(s)?);
    } else {
        return Err(ErrCode::Num);
    };
    let y = parts(s)?.y;
    let jan1 = ymd(y, 1.0, 1.0);
    let off = (dow(jan1) - start + 7.0) % 7.0;
    n(((s - jan1 + off) / 7.0).floor() + 1.0)
}
fn isoweeknum(a: &[Value], c: &Ctx) -> R {
    n(iso_week(day_arg(c, a, 0)?)?)
}

// ----- text -> date/time -----

/// The value and implied number format of date or time text.
fn parse_date_text(c: &Ctx, v: &Value) -> R<(f64, String)> {
    let Value::Text(s) = scalar(c, v)? else { return Err(ErrCode::Value) };
    match parse_input(js_trim(&s), c.host.current_year()) {
        Input::Number(v, Some(fmt)) => Ok((v, fmt.into_owned())),
        _ => Err(ErrCode::Value),
    }
}
fn datevalue(a: &[Value], c: &Ctx) -> R {
    let (v, fmt) = parse_date_text(c, &a[0])?;
    // time-only inputs (h:mm, [h]:mm:ss, h:mm AM/PM) carry no day/year part
    if !is_date_format(&fmt) || !fmt.chars().any(|ch| matches!(ch, 'd' | 'y' | 'D' | 'Y')) {
        return Err(ErrCode::Value);
    }
    check_serial(v.floor())
}
fn timevalue(a: &[Value], c: &Ctx) -> R {
    let (v, fmt) = parse_date_text(c, &a[0])?;
    if !is_date_format(&fmt) {
        return Err(ErrCode::Value);
    }
    n(v - v.floor())
}

// ----- arithmetic -----

fn add_months(serial: f64, months: f64, eom: bool) -> R {
    let p = parts(serial)?;
    let mut m = p.m + months;
    let mut y = p.y;
    y += ((m - 1.0) / 12.0).floor();
    m = ((m - 1.0) % 12.0 + 12.0) % 12.0 + 1.0;
    if !(1900.0..=9999.0).contains(&y) {
        return Err(ErrCode::Num);
    }
    let last = dim(y, m);
    check_serial(ymd(y, m, if eom { last } else { p.d.min(last) }))
}
fn edate(a: &[Value], c: &Ctx) -> R {
    add_months(day_arg(c, a, 0)?, arg(c, a, 1)?.trunc(), false)
}
fn eomonth(a: &[Value], c: &Ctx) -> R {
    add_months(day_arg(c, a, 0)?, arg(c, a, 1)?.trunc(), true)
}
fn days(a: &[Value], c: &Ctx) -> R {
    let e = day_arg(c, a, 0)?;
    n(e - day_arg(c, a, 1)?)
}

fn days360(a: &[Value], c: &Ctx) -> R {
    let s = parts(day_arg(c, a, 0)?)?;
    let e = parts(day_arg(c, a, 1)?)?;
    let eu = if given(a, 2) { boolean(c, a.get(2), None)? } else { false };
    let (mut sd, mut ed, mut em, mut ey) = (s.d, e.d, e.m, e.y);
    if eu {
        if sd == 31.0 {
            sd = 30.0;
        }
        if ed == 31.0 {
            ed = 30.0;
        }
    } else {
        if is_last_of_month(s) {
            sd = 30.0;
        }
        if ed == 31.0 {
            if sd < 30.0 {
                ed = 1.0;
                em += 1.0;
                if em > 12.0 {
                    em = 1.0;
                    ey += 1.0;
                }
            } else {
                ed = 30.0;
            }
        }
    }
    n((ey - s.y) * 360.0 + (em - s.m) * 30.0 + (ed - sd))
}

fn datedif(a: &[Value], c: &Ctx) -> R {
    let s = day_arg(c, a, 0)?;
    let e = day_arg(c, a, 1)?;
    let unit = fh_str(c, a.get(2), None)?.to_uppercase();
    if s > e {
        return Err(ErrCode::Num);
    }
    let (p, q) = (parts(s)?, parts(e)?);
    match unit.as_str() {
        "D" => n(e - s),
        "Y" => {
            let mut y = q.y - p.y;
            if q.m < p.m || (q.m == p.m && q.d < p.d) {
                y -= 1.0;
            }
            n(y)
        }
        "M" => {
            let mut m = (q.y - p.y) * 12.0 + q.m - p.m;
            if q.d < p.d {
                m -= 1.0;
            }
            n(m)
        }
        "YM" => {
            let mut m = q.m - p.m;
            if q.d < p.d {
                m -= 1.0;
            }
            n((m + 12.0) % 12.0)
        }
        "MD" => {
            if q.d >= p.d {
                n(q.d - p.d)
            } else {
                n(e - ymd(q.y, q.m - 1.0, p.d))
            }
        }
        "YD" => {
            let mut s2 = ymd(q.y, p.m, p.d);
            if s2 > e {
                s2 = ymd(q.y - 1.0, p.m, p.d);
            }
            n(e - s2)
        }
        _ => Err(ErrCode::Num),
    }
}

fn feb29_between(s: f64, e: f64, p: P, q: P) -> bool {
    (is_leap_year(p.y as i32) && s < ymd(p.y, 3.0, 1.0)) || (is_leap_year(q.y as i32) && e >= ymd(q.y, 3.0, 1.0))
}
/// YEARFRAC, following the documented reverse-engineering of Excel's algorithm (D. A. Wheeler).
pub(crate) fn year_frac(mut s: f64, mut e: f64, basis: f64) -> R<f64> {
    if s > e {
        std::mem::swap(&mut s, &mut e);
    }
    let (p, q) = (parts(s)?, parts(e)?);
    match basis as i64 {
        0 => {
            let (mut d1, mut d2) = (p.d, q.d);
            if d1 == 31.0 && d2 == 31.0 {
                d1 = 30.0;
                d2 = 30.0;
            } else if d1 == 31.0 {
                d1 = 30.0;
            } else if d1 == 30.0 && d2 == 31.0 {
                d2 = 30.0;
            } else if p.m == 2.0 && q.m == 2.0 && is_last_of_month(p) && is_last_of_month(q) {
                d1 = 30.0;
                d2 = 30.0;
            } else if p.m == 2.0 && is_last_of_month(p) {
                d1 = 30.0;
            }
            Ok(((q.y - p.y) * 360.0 + (q.m - p.m) * 30.0 + (d2 - d1)) / 360.0)
        }
        1 => {
            if s == e {
                return Ok(0.0);
            }
            let le_y = p.y == q.y || (q.y == p.y + 1.0 && (p.m > q.m || (p.m == q.m && p.d >= q.d)));
            if le_y {
                let mut len = 365.0;
                if (p.y == q.y && is_leap_year(p.y as i32)) || feb29_between(s, e, p, q) || (q.m == 2.0 && q.d == 29.0)
                {
                    len = 366.0;
                }
                return Ok((e - s) / len);
            }
            let n_years = q.y - p.y + 1.0;
            let days = ymd(q.y + 1.0, 1.0, 1.0) - ymd(p.y, 1.0, 1.0);
            Ok((e - s) / (days / n_years))
        }
        2 => Ok((e - s) / 360.0),
        3 => Ok((e - s) / 365.0),
        4 => {
            let (d1, d2) = (p.d.min(30.0), q.d.min(30.0));
            Ok(((q.y - p.y) * 360.0 + (q.m - p.m) * 30.0 + (d2 - d1)) / 360.0)
        }
        _ => Err(ErrCode::Num),
    }
}
fn yearfrac(a: &[Value], c: &Ctx) -> R {
    let s = day_arg(c, a, 0)?;
    let e = day_arg(c, a, 1)?;
    let b = if given(a, 2) { arg(c, a, 2)?.trunc() } else { 0.0 };
    if !(0.0..=4.0).contains(&b) {
        return Err(ErrCode::Num);
    }
    n(year_frac(s, e, b)?)
}

// ----- working days -----

/// Weekend days, indexed by Excel weekday (0 = Sunday).
fn weekend_mask(c: &Ctx, v: Option<&Value>, is_workday: bool) -> R<[bool; 7]> {
    let mut mask = [false; 7];
    let Some(v) = v.filter(|_| !is_missing(v)) else {
        mask[0] = true;
        mask[6] = true;
        return Ok(mask);
    };
    let v = scalar(c, v)?;
    if let Value::Text(s) = &v {
        let b = s.as_bytes();
        if b.len() != 7 || !b.iter().all(|&x| x == b'0' || x == b'1') {
            return Err(ErrCode::Value);
        }
        if &**s == "1111111" && is_workday {
            return Err(ErrCode::Value);
        }
        for (i, &x) in b.iter().enumerate() {
            mask[(i + 1) % 7] = x == b'1'; // the string starts on Monday
        }
        return Ok(mask);
    }
    let k = if matches!(v, Value::Blank) { 1.0 } else { to_number(&v, c.host.current_year())?.trunc() };
    if (1.0..=7.0).contains(&k) {
        // 1: Sat+Sun, 2: Sun+Mon, ... 7: Fri+Sat
        let k = k as usize;
        mask[(k + 5) % 7] = true;
        mask[(k + 6) % 7] = true;
    } else if (11.0..=17.0).contains(&k) {
        mask[(k as usize - 11) % 7] = true; // 11: Sunday, 12: Monday, ... 17: Saturday
    } else {
        return Err(ErrCode::Num);
    }
    Ok(mask)
}
fn holiday_set(c: &Ctx, v: Option<&Value>) -> R<HashSet<i64>> {
    let mut set = HashSet::new();
    let Some(v) = v.filter(|_| !is_missing(v)) else { return Ok(set) };
    for x in flatten(c, v) {
        let k = match x {
            Value::Blank | Value::Missing => continue,
            Value::Err(e) => return Err(e),
            Value::Num(k) => k,
            Value::Text(s) => parse_number_like(&s, c.host.current_year()).ok_or(ErrCode::Value)?,
            _ => return Err(ErrCode::Value),
        };
        if k < 0.0 || k > MAX_SERIAL {
            return Err(ErrCode::Num);
        }
        set.insert(k.floor() as i64);
    }
    Ok(set)
}
fn is_weekend(mask: [bool; 7], d: f64) -> bool {
    mask[dow(d) as usize]
}
fn network_days(mut s: f64, mut e: f64, mask: [bool; 7], hol: &HashSet<i64>) -> f64 {
    let sign = if s <= e { 1.0 } else { -1.0 };
    if sign < 0.0 {
        std::mem::swap(&mut s, &mut e);
    }
    let work_per_week = mask.iter().filter(|&&x| !x).count() as f64;
    let total = e - s + 1.0;
    let weeks = (total / 7.0).floor();
    let mut k = weeks * work_per_week;
    let mut d = s + weeks * 7.0;
    while d <= e {
        if !is_weekend(mask, d) {
            k += 1.0;
        }
        d += 1.0;
    }
    for &h in hol {
        let h = h as f64;
        if h >= s && h <= e && !is_weekend(mask, h) {
            k -= 1.0;
        }
    }
    sign * k
}
fn networkdays(a: &[Value], c: &Ctx) -> R {
    let (s, e) = (day_arg(c, a, 0)?, day_arg(c, a, 1)?);
    let mask = weekend_mask(c, None, false)?;
    n(network_days(s, e, mask, &holiday_set(c, a.get(2))?))
}
fn networkdays_intl(a: &[Value], c: &Ctx) -> R {
    let (s, e) = (day_arg(c, a, 0)?, day_arg(c, a, 1)?);
    let mask = weekend_mask(c, a.get(2), false)?;
    n(network_days(s, e, mask, &holiday_set(c, a.get(3))?))
}

fn workday_from(s: f64, days: f64, mask: [bool; 7], hol: &HashSet<i64>) -> R {
    if mask.iter().all(|&x| x) {
        return Err(ErrCode::Value);
    }
    let mut d = s;
    let step = if days < 0.0 { -1.0 } else { 1.0 };
    let mut left = days.abs();
    while left > 0.0 {
        d += step;
        if d < 0.0 || d > MAX_SERIAL {
            return Err(ErrCode::Num);
        }
        if !is_weekend(mask, d) && !hol.contains(&(d as i64)) {
            left -= 1.0;
        }
    }
    n(d)
}
fn workday(a: &[Value], c: &Ctx) -> R {
    let (s, k) = (day_arg(c, a, 0)?, arg(c, a, 1)?.trunc());
    let mask = weekend_mask(c, None, true)?;
    workday_from(s, k, mask, &holiday_set(c, a.get(2))?)
}
fn workday_intl(a: &[Value], c: &Ctx) -> R {
    let (s, k) = (day_arg(c, a, 0)?, arg(c, a, 1)?.trunc());
    let mask = weekend_mask(c, a.get(2), true)?;
    workday_from(s, k, mask, &holiday_set(c, a.get(3))?)
}

pub(super) fn register(m: &mut Reg) {
    use FnKind::{Plain, Scalar};
    let s = |f| Scalar(f, &[]);
    for (name, min, max, kind) in [
        ("DATE", 3, Some(3), s(date)),
        ("TIME", 3, Some(3), s(time)),
        ("TODAY", 0, Some(0), Plain(today)),
        ("NOW", 0, Some(0), Plain(now)),
        ("YEAR", 1, Some(1), s(year)),
        ("MONTH", 1, Some(1), s(month)),
        ("DAY", 1, Some(1), s(day)),
        ("HOUR", 1, Some(1), s(hour)),
        ("MINUTE", 1, Some(1), s(minute)),
        ("SECOND", 1, Some(1), s(second)),
        ("WEEKDAY", 1, Some(2), s(weekday)),
        ("WEEKNUM", 1, Some(2), s(weeknum)),
        ("ISOWEEKNUM", 1, Some(1), s(isoweeknum)),
        ("DATEVALUE", 1, Some(1), s(datevalue)),
        ("TIMEVALUE", 1, Some(1), s(timevalue)),
        ("EDATE", 2, Some(2), s(edate)),
        ("EOMONTH", 2, Some(2), s(eomonth)),
        ("DAYS", 2, Some(2), s(days)),
        ("DAYS360", 2, Some(3), s(days360)),
        ("DATEDIF", 3, Some(3), s(datedif)),
        ("YEARFRAC", 2, Some(3), s(yearfrac)),
        ("NETWORKDAYS", 2, Some(3), Scalar(networkdays, &[2])),
        ("NETWORKDAYS.INTL", 2, Some(4), Scalar(networkdays_intl, &[3])),
        ("WORKDAY", 2, Some(3), Scalar(workday, &[2])),
        ("WORKDAY.INTL", 2, Some(4), Scalar(workday_intl, &[3])),
    ] {
        super::def(m, name, min, max, kind);
    }
}
