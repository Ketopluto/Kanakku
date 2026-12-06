// SPDX-License-Identifier: MIT OR Apache-2.0
//! Engineering functions (v0 `functions/engineering.js`): base conversions, bitwise operations, the ERF
//! family, DELTA/GESTEP, CONVERT and complex numbers.

// A line-by-line port of v0: registry signatures fix the Result return; integer casts mirror the JavaScript.
#![allow(
    clippy::unnecessary_wraps,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_precision_loss,
    clippy::float_cmp,
    clippy::many_single_char_names
)]

use std::collections::HashMap;
use std::sync::OnceLock;

use formula::parse::num_to_string;
use numfmt::jsnum::{js_round, round15};
use regex::Regex;

use super::stats::{erf, erfc};
use super::{each_value, is_missing, num, scalar, text as fh_str, FnDef, FnKind};
use crate::eval::{js_pow, Ctx};
use crate::value::{ErrCode, Value, R};

type Reg = HashMap<&'static str, FnDef>;

fn n(v: f64) -> R {
    Ok(Value::Num(v))
}
fn t(s: &str) -> R {
    Ok(Value::text(s))
}
fn arg(c: &Ctx, a: &[Value], i: usize) -> R<f64> {
    num(c, a.get(i), None)
}

// ----- base conversions (10-digit two's complement) -----

#[derive(Clone, Copy, PartialEq)]
enum Base {
    Bin,
    Oct,
    Hex,
}
impl Base {
    const fn radix(self) -> u32 {
        match self {
            Self::Bin => 2,
            Self::Oct => 8,
            Self::Hex => 16,
        }
    }
    const fn bits(self) -> i32 {
        match self {
            Self::Bin => 10,
            Self::Oct => 30,
            Self::Hex => 40,
        }
    }
}
fn src_text(c: &Ctx, v: &Value) -> R<String> {
    match scalar(c, v)? {
        Value::Blank => Ok(String::new()),
        Value::Num(x) => Ok(num_to_string(x)),
        Value::Text(s) => Ok(s.to_string()),
        _ => Err(ErrCode::Value),
    }
}
fn parse_base(c: &Ctx, v: &Value, from: Base) -> R<f64> {
    let s = src_text(c, v)?;
    if s.encode_utf16().count() > 10 {
        return Err(ErrCode::Num);
    }
    if s.is_empty() {
        return Ok(0.0);
    }
    if !s.chars().all(|ch| ch.is_ascii_hexdigit() && ch.to_digit(16).is_some_and(|d| d < from.radix())) {
        return Err(ErrCode::Num);
    }
    let mut k = i64::from_str_radix(&s, from.radix()).map_err(|_| ErrCode::Num)? as f64;
    let full = js_pow(2.0, f64::from(from.bits()));
    if s.len() == 10 && k >= full / 2.0 {
        k -= full;
    }
    Ok(k)
}
fn to_radix(mut v: u64, radix: u32) -> String {
    if v == 0 {
        return "0".into();
    }
    let mut out = Vec::new();
    while v > 0 {
        out.push(std::char::from_digit((v % u64::from(radix)) as u32, radix).unwrap_or('0').to_ascii_uppercase());
        v /= u64::from(radix);
    }
    out.iter().rev().collect()
}
fn format_base(c: &Ctx, k: f64, to: Base, places: Option<&Value>) -> R {
    let half = js_pow(2.0, f64::from(to.bits() - 1));
    if k < -half || k >= half {
        return Err(ErrCode::Num);
    }
    if k < 0.0 {
        return t(&to_radix((js_pow(2.0, f64::from(to.bits())) + k) as u64, to.radix()));
    }
    let mut s = to_radix(k as u64, to.radix());
    if !is_missing(places) {
        let p = num(c, places, None)?.trunc();
        if p <= 0.0 || p > 10.0 || s.len() as f64 > p {
            return Err(ErrCode::Num);
        }
        while (s.len() as f64) < p {
            s.insert(0, '0');
        }
    }
    t(&s)
}
macro_rules! base_fns {
    ($($name:ident: $from:ident -> $to:ident;)*) => {$(
        fn $name(a: &[Value], c: &Ctx) -> R {
            format_base(c, parse_base(c, &a[0], Base::$from)?, Base::$to, a.get(1))
        }
    )*};
}
base_fns! {
    bin2oct: Bin -> Oct; bin2hex: Bin -> Hex; oct2bin: Oct -> Bin; oct2hex: Oct -> Hex; hex2bin: Hex -> Bin;
    hex2oct: Hex -> Oct;
}
fn bin2dec(a: &[Value], c: &Ctx) -> R {
    n(parse_base(c, &a[0], Base::Bin)?)
}
fn oct2dec(a: &[Value], c: &Ctx) -> R {
    n(parse_base(c, &a[0], Base::Oct)?)
}
fn hex2dec(a: &[Value], c: &Ctx) -> R {
    n(parse_base(c, &a[0], Base::Hex)?)
}
fn dec2bin(a: &[Value], c: &Ctx) -> R {
    format_base(c, arg(c, a, 0)?.trunc(), Base::Bin, a.get(1))
}
fn dec2oct(a: &[Value], c: &Ctx) -> R {
    format_base(c, arg(c, a, 0)?.trunc(), Base::Oct, a.get(1))
}
fn dec2hex(a: &[Value], c: &Ctx) -> R {
    format_base(c, arg(c, a, 0)?.trunc(), Base::Hex, a.get(1))
}

// ----- bitwise (48-bit unsigned) -----

const B48: f64 = 281_474_976_710_656.0;
fn bit_arg(c: &Ctx, a: &[Value], i: usize) -> R<f64> {
    let x = arg(c, a, i)?;
    if x < 0.0 || x >= B48 || x != x.floor() {
        return Err(ErrCode::Num);
    }
    Ok(x)
}
fn bitand(a: &[Value], c: &Ctx) -> R {
    let (x, y) = (bit_arg(c, a, 0)?, bit_arg(c, a, 1)?);
    n(((x as u64) & (y as u64)) as f64)
}
fn bitor(a: &[Value], c: &Ctx) -> R {
    let (x, y) = (bit_arg(c, a, 0)?, bit_arg(c, a, 1)?);
    n(((x as u64) | (y as u64)) as f64)
}
fn bitxor(a: &[Value], c: &Ctx) -> R {
    let (x, y) = (bit_arg(c, a, 0)?, bit_arg(c, a, 1)?);
    n(((x as u64) ^ (y as u64)) as f64)
}
fn shift(x: f64, s: f64) -> R {
    let s = s.trunc();
    if s.abs() > 53.0 {
        return Err(ErrCode::Num);
    }
    let r = if s >= 0.0 { x * js_pow(2.0, s) } else { (x / js_pow(2.0, -s)).floor() };
    if r >= B48 {
        return Err(ErrCode::Num);
    }
    n(r)
}
fn bitlshift(a: &[Value], c: &Ctx) -> R {
    let x = bit_arg(c, a, 0)?;
    shift(x, arg(c, a, 1)?)
}
fn bitrshift(a: &[Value], c: &Ctx) -> R {
    let x = bit_arg(c, a, 0)?;
    shift(x, -arg(c, a, 1)?)
}

// ----- DELTA / GESTEP / ERF -----

fn delta(a: &[Value], c: &Ctx) -> R {
    let x = arg(c, a, 0)?;
    n(f64::from(u8::from(x == num(c, a.get(1), Some(0.0))?)))
}
fn gestep(a: &[Value], c: &Ctx) -> R {
    let x = arg(c, a, 0)?;
    n(f64::from(u8::from(x >= num(c, a.get(1), Some(0.0))?)))
}
fn erf_fn(a: &[Value], c: &Ctx) -> R {
    let lo = arg(c, a, 0)?;
    if is_missing(a.get(1)) {
        return n(erf(lo));
    }
    let hi = arg(c, a, 1)?;
    n(erf(hi) - erf(lo))
}
fn erf_precise(a: &[Value], c: &Ctx) -> R {
    n(erf(arg(c, a, 0)?))
}
fn erfc_fn(a: &[Value], c: &Ctx) -> R {
    n(erfc(arg(c, a, 0)?))
}

// ----- CONVERT -----

#[derive(Clone, Copy, PartialEq, Eq)]
enum Cat {
    Mass,
    Dist,
    Time,
    Pres,
    Force,
    Energy,
    Power,
    Mag,
    Temp,
    Vol,
    Area,
    Info,
    Speed,
}
#[derive(Clone, Copy, PartialEq)]
enum Factor {
    F(f64),
    /// A temperature scale (converted through kelvin).
    Temp(&'static str),
}
#[derive(Clone, Copy, PartialEq)]
enum Pre {
    No,
    Dec,
    /// Decimal and binary prefixes.
    Bin,
}
struct Unit {
    cat: Cat,
    f: Factor,
    pre: Pre,
}
#[allow(clippy::too_many_lines)] // the unit table
fn units() -> &'static HashMap<&'static str, Unit> {
    static U: OnceLock<HashMap<&'static str, Unit>> = OnceLock::new();
    U.get_or_init(|| {
        use Cat::{Area, Dist, Energy, Force, Info, Mag, Mass, Power, Pres, Speed, Temp, Time, Vol};
        use Pre::{Bin, Dec, No};
        let mut u = HashMap::new();
        let mut add = |names: &'static str, cat: Cat, f: Factor, pre: Pre| {
            for name in names.split(' ') {
                u.insert(name, Unit { cat, f, pre });
            }
        };
        let f = Factor::F;
        let inch = 0.0254;
        let ft = 0.3048;
        let ly = 9_460_730_472_580_800.0;
        let pica = inch / 72.0;
        let lbf = 4.448_221_615_260_5;
        let survey_ft = 1200.0 / 3937.0;
        add("g", Mass, f(1.0), Dec);
        add("sg", Mass, f(14_593.902_937_206), No);
        add("lbm", Mass, f(453.592_37), No);
        add("u", Mass, f(1.660_538_782e-24), Dec);
        add("ozm", Mass, f(28.349_523_125), No);
        add("grain", Mass, f(0.064_798_91), No);
        add("cwt shweight", Mass, f(45_359.237), No);
        add("uk_cwt lcwt hweight", Mass, f(50_802.345_44), No);
        add("stone", Mass, f(6_350.293_18), No);
        add("ton", Mass, f(907_184.74), No);
        add("uk_ton LTON brton", Mass, f(1_016_046.908_8), No);
        add("m", Dist, f(1.0), Dec);
        add("mi", Dist, f(1609.344), No);
        add("Nmi", Dist, f(1852.0), No);
        add("in", Dist, f(inch), No);
        add("ft", Dist, f(ft), No);
        add("yd", Dist, f(0.9144), No);
        add("ang", Dist, f(1e-10), Dec);
        add("ell", Dist, f(1.143), No);
        add("ly", Dist, f(ly), Dec);
        add("parsec pc", Dist, f(3.085_677_581_281_55e16), Dec);
        add("Picapt Pica", Dist, f(pica), No);
        add("pica", Dist, f(inch / 6.0), No);
        add("survey_mi", Dist, f(5280.0 * survey_ft), No);
        add("yr", Time, f(31_557_600.0), No);
        add("day d", Time, f(86400.0), No);
        add("hr", Time, f(3600.0), No);
        add("mn min", Time, f(60.0), No);
        add("sec s", Time, f(1.0), Dec);
        add("Pa p", Pres, f(1.0), Dec);
        add("atm at", Pres, f(101_325.0), Dec);
        add("mmHg", Pres, f(101_325.0 / 760.0), Dec);
        add("psi", Pres, f(lbf / (inch * inch)), No);
        add("Torr", Pres, f(101_325.0 / 760.0), No);
        add("N", Force, f(1.0), Dec);
        add("dyn dy", Force, f(1e-5), Dec);
        add("lbf", Force, f(lbf), No);
        add("pond", Force, f(0.009_806_65), Dec);
        add("J", Energy, f(1.0), Dec);
        add("e", Energy, f(1e-7), Dec);
        add("c", Energy, f(4.184), Dec);
        add("cal", Energy, f(4.1868), Dec);
        add("eV ev", Energy, f(1.602_176_487e-19), Dec);
        add("HPh hh", Energy, f(550.0 * ft * lbf * 3600.0), No);
        add("Wh wh", Energy, f(3600.0), Dec);
        add("flb", Energy, f(ft * lbf), No);
        add("BTU btu", Energy, f(1_055.055_852_62), No);
        add("HP h", Power, f(550.0 * ft * lbf), No);
        add("PS", Power, f(735.498_75), No);
        add("W w", Power, f(1.0), Dec);
        add("T", Mag, f(1.0), Dec);
        add("ga", Mag, f(1e-4), Dec);
        add("C cel", Temp, Factor::Temp("C"), No);
        add("F fah", Temp, Factor::Temp("F"), No);
        add("K kel", Temp, Factor::Temp("K"), Dec);
        add("Rank", Temp, Factor::Temp("Rank"), No);
        add("Reau", Temp, Factor::Temp("Reau"), No);
        add("tsp", Vol, f(4.928_921_593_75e-6), No);
        add("tspm", Vol, f(5e-6), No);
        add("tbs", Vol, f(1.478_676_478_125e-5), No);
        add("oz", Vol, f(2.957_352_956_25e-5), No);
        add("cup", Vol, f(2.365_882_365e-4), No);
        add("pt us_pt", Vol, f(4.731_764_73e-4), No);
        add("uk_pt", Vol, f(5.682_612_5e-4), No);
        add("qt", Vol, f(9.463_529_46e-4), No);
        add("uk_qt", Vol, f(1.136_522_5e-3), No);
        add("gal", Vol, f(3.785_411_784e-3), No);
        add("uk_gal", Vol, f(4.546_09e-3), No);
        add("l L lt", Vol, f(1e-3), Dec);
        add("ang3 ang^3", Vol, f(1e-30), Dec);
        add("barrel", Vol, f(0.158_987_294_928), No);
        add("bushel", Vol, f(0.035_239_070_166_88), No);
        add("ft3 ft^3", Vol, f(ft * ft * ft), No);
        add("in3 in^3", Vol, f(inch * inch * inch), No);
        add("ly3 ly^3", Vol, f(ly * ly * ly), Dec);
        add("m3 m^3", Vol, f(1.0), Dec);
        add("mi3 mi^3", Vol, f(js_pow(1609.344, 3.0)), No);
        add("yd3 yd^3", Vol, f(js_pow(0.9144, 3.0)), No);
        add("Nmi3 Nmi^3", Vol, f(js_pow(1852.0, 3.0)), No);
        add("Picapt3 Picapt^3 Pica3 Pica^3", Vol, f(js_pow(pica, 3.0)), No);
        add("GRT regton", Vol, f(2.831_684_659_2), No);
        add("MTON", Vol, f(1.132_673_863_68), No);
        add("uk_acre", Area, f(4_046.856_422_4), No);
        add("us_acre", Area, f(43560.0 * survey_ft * survey_ft), No);
        add("ang2 ang^2", Area, f(1e-20), Dec);
        add("ar", Area, f(100.0), Dec);
        add("ft2 ft^2", Area, f(ft * ft), No);
        add("ha", Area, f(10000.0), No);
        add("in2 in^2", Area, f(inch * inch), No);
        add("ly2 ly^2", Area, f(ly * ly), Dec);
        add("m2 m^2", Area, f(1.0), Dec);
        add("Morgen", Area, f(2500.0), No);
        add("mi2 mi^2", Area, f(1609.344 * 1609.344), No);
        add("Nmi2 Nmi^2", Area, f(1852.0 * 1852.0), No);
        add("Picapt2 Picapt^2 Pica2 Pica^2", Area, f(pica * pica), No);
        add("yd2 yd^2", Area, f(0.9144 * 0.9144), No);
        add("bit", Info, f(1.0), Bin);
        add("byte", Info, f(8.0), Bin);
        add("admkn", Speed, f(6080.0 * ft / 3600.0), No);
        add("kn", Speed, f(1852.0 / 3600.0), No);
        add("m/h m/hr", Speed, f(1.0 / 3600.0), Dec);
        add("m/s m/sec", Speed, f(1.0), Dec);
        add("mph", Speed, f(1609.344 / 3600.0), No);
        u
    })
}
/// Decimal prefixes, in v0's (object key) order: the first that fits wins.
const PREFIX: [(&str, f64); 21] = [
    ("Y", 1e24),
    ("Z", 1e21),
    ("E", 1e18),
    ("P", 1e15),
    ("T", 1e12),
    ("G", 1e9),
    ("M", 1e6),
    ("k", 1e3),
    ("h", 1e2),
    ("da", 1e1),
    ("e", 1e1),
    ("d", 1e-1),
    ("c", 1e-2),
    ("m", 1e-3),
    ("u", 1e-6),
    ("n", 1e-9),
    ("p", 1e-12),
    ("f", 1e-15),
    ("a", 1e-18),
    ("z", 1e-21),
    ("y", 1e-24),
];
fn bin_prefix() -> [(&'static str, f64); 8] {
    [
        ("ki", 1024.0),
        ("Mi", js_pow(2.0, 20.0)),
        ("Gi", js_pow(2.0, 30.0)),
        ("Ti", js_pow(2.0, 40.0)),
        ("Pi", js_pow(2.0, 50.0)),
        ("Ei", js_pow(2.0, 60.0)),
        ("Zi", js_pow(2.0, 70.0)),
        ("Yi", js_pow(2.0, 80.0)),
    ]
}
fn unit_power(name: &str) -> f64 {
    match name.as_bytes().last() {
        Some(b'2') => 2.0,
        Some(b'3') => 3.0,
        _ => 1.0,
    }
}
struct Found {
    cat: Cat,
    f: Factor,
    mult: f64,
}
fn lookup_unit(name: &str) -> Option<Found> {
    let u = units();
    if let Some(x) = u.get(name) {
        return Some(Found { cat: x.cat, f: x.f, mult: 1.0 });
    }
    let try_prefix = |table: &[(&str, f64)], bin_only: bool| {
        for &(p, v) in table {
            if name.len() > p.len() && name.starts_with(p) {
                let base = &name[p.len()..];
                let Some(x) = u.get(base) else { continue };
                if x.pre == Pre::No || (bin_only && x.pre != Pre::Bin) {
                    continue;
                }
                return Some(Found { cat: x.cat, f: x.f, mult: js_pow(v, unit_power(base)) });
            }
        }
        None
    };
    try_prefix(&bin_prefix(), true).or_else(|| try_prefix(&PREFIX, false))
}
fn to_kelvin(x: f64, kind: &str) -> f64 {
    match kind {
        "C" => x + 273.15,
        "F" => (x - 32.0) * 5.0 / 9.0 + 273.15,
        "Rank" => x * 5.0 / 9.0,
        "Reau" => x * 1.25 + 273.15,
        _ => x,
    }
}
fn from_kelvin(k: f64, kind: &str) -> f64 {
    match kind {
        "C" => k - 273.15,
        "F" => (k - 273.15) * 9.0 / 5.0 + 32.0,
        "Rank" => k * 9.0 / 5.0,
        "Reau" => (k - 273.15) * 0.8,
        _ => k,
    }
}
fn convert(a: &[Value], c: &Ctx) -> R {
    let x = arg(c, a, 0)?;
    let fu = lookup_unit(&fh_str(c, a.get(1), None)?);
    let tu = lookup_unit(&fh_str(c, a.get(2), None)?);
    let (Some(fu), Some(tu)) = (fu, tu) else { return Err(ErrCode::NA) };
    if fu.cat != tu.cat {
        return Err(ErrCode::NA);
    }
    let r = match (fu.f, tu.f) {
        (Factor::Temp(fk), Factor::Temp(tk)) => from_kelvin(to_kelvin(x * fu.mult, fk), tk) / tu.mult,
        (Factor::F(ff), Factor::F(tf)) => x * ff * fu.mult / (tf * tu.mult),
        _ => return Err(ErrCode::NA),
    };
    n(round15(r))
}

// ----- complex numbers -----

#[derive(Clone, Copy)]
struct Z {
    re: f64,
    im: f64,
    sfx: char,
}
const fn z(re: f64, im: f64) -> Z {
    Z { re, im, sfx: 'i' }
}
fn complex_res() -> &'static [Regex; 3] {
    static RE: OnceLock<[Regex; 3]> = OnceLock::new();
    RE.get_or_init(|| {
        let num = r"(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?";
        [
            Regex::new(&format!("^([+-]?{num})$")).unwrap_or_else(|_| unreachable!()),
            Regex::new(&format!("^([+-]?)({num})?([ij])$")).unwrap_or_else(|_| unreachable!()),
            Regex::new(&format!("^([+-]?{num})([+-])({num})?([ij])$")).unwrap_or_else(|_| unreachable!()),
        ]
    })
}
fn pf(s: &str) -> f64 {
    s.parse().unwrap_or(f64::NAN)
}
fn sfx_char(s: &str) -> char {
    if s == "j" {
        'j'
    } else {
        'i'
    }
}
fn parse_complex(v: &Value) -> R<Z> {
    let s = match v {
        Value::Blank | Value::Missing => return Ok(z(0.0, 0.0)),
        Value::Num(x) => return Ok(z(*x, 0.0)),
        Value::Err(e) => return Err(*e),
        Value::Text(s) => s.to_string(),
        _ => return Err(ErrCode::Value),
    };
    if s.is_empty() {
        return Ok(z(0.0, 0.0));
    }
    let [re1, re2, re3] = complex_res();
    if let Some(m) = re1.captures(&s) {
        return Ok(z(pf(&m[1]), 0.0));
    }
    if let Some(m) = re2.captures(&s) {
        let sign = if &m[1] == "-" { -1.0 } else { 1.0 };
        let mag = m.get(2).map_or(1.0, |x| pf(x.as_str()));
        return Ok(Z { re: 0.0, im: sign * mag, sfx: sfx_char(&m[3]) });
    }
    if let Some(m) = re3.captures(&s) {
        let sign = if &m[2] == "-" { -1.0 } else { 1.0 };
        let mag = m.get(3).map_or(1.0, |x| pf(x.as_str()));
        return Ok(Z { re: pf(&m[1]), im: sign * mag, sfx: sfx_char(&m[4]) });
    }
    Err(ErrCode::Num)
}
fn complex_arg(c: &Ctx, v: &Value) -> R<Z> {
    parse_complex(&scalar(c, v)?)
}
fn fmt_num(x: f64) -> String {
    let x = round15(x);
    num_to_string(if x == 0.0 { 0.0 } else { x })
}
fn fmt_complex(re: f64, im: f64, sfx: char) -> R {
    if !re.is_finite() || !im.is_finite() {
        return Err(ErrCode::Num);
    }
    let (mut re, mut im) = (round15(re), round15(im));
    if re.abs() < 1e-300 {
        re = 0.0;
    }
    if im.abs() < 1e-300 {
        im = 0.0;
    }
    if im == 0.0 {
        return t(&fmt_num(re));
    }
    let im_s = if im == 1.0 {
        String::new()
    } else if im == -1.0 {
        "-".into()
    } else {
        fmt_num(im)
    };
    if re == 0.0 {
        return t(&format!("{im_s}{sfx}"));
    }
    t(&format!("{}{}{im_s}{sfx}", fmt_num(re), if im > 0.0 { "+" } else { "" }))
}
/// The common suffix of complex operands (mixing "i" and "j" is #VALUE!).
fn sfx_of(zs: &[Z]) -> R<char> {
    let mut s = None;
    for x in zs {
        if x.im == 0.0 {
            continue;
        }
        if s.is_some_and(|s| s != x.sfx) {
            return Err(ErrCode::Value);
        }
        s = Some(x.sfx);
    }
    Ok(s.unwrap_or('i'))
}
fn complex(a: &[Value], c: &Ctx) -> R {
    let (re, im) = (arg(c, a, 0)?, arg(c, a, 1)?);
    let mut sfx = 'i';
    if !is_missing(a.get(2)) {
        let s = fh_str(c, a.get(2), None)?;
        sfx = match s.as_str() {
            "" | "i" => 'i',
            "j" => 'j',
            _ => return Err(ErrCode::Value),
        };
    }
    fmt_complex(re, im, sfx)
}

/// JavaScriptCore's `Math.hypot`: scaled by the largest magnitude, with Kahan summation.
fn js_hypot(args: &[f64]) -> f64 {
    let mut max: f64 = 0.0;
    for &x in args {
        if x.is_infinite() {
            max = f64::INFINITY;
        } else {
            let a = x.abs();
            // std::max(a, max) as C++ evaluates it
            max = if a < max { max } else { a };
        }
    }
    if max.is_infinite() {
        return max;
    }
    if max == 0.0 {
        max = 1.0;
    }
    let (mut sum, mut comp) = (0.0, 0.0);
    for &x in args {
        let s = x / max;
        let summand = s * s - comp;
        let pre = sum + summand;
        comp = (pre - sum) - summand;
        sum = pre;
    }
    sum.sqrt() * max
}
fn c_mul(a: Z, b: Z) -> Z {
    z(a.re * b.re - a.im * b.im, a.re * b.im + a.im * b.re)
}
fn c_div(a: Z, b: Z) -> R<Z> {
    let d = b.re * b.re + b.im * b.im;
    if d == 0.0 {
        return Err(ErrCode::Num);
    }
    Ok(z((a.re * b.re + a.im * b.im) / d, (a.im * b.re - a.re * b.im) / d))
}
fn c_abs(x: Z) -> f64 {
    js_hypot(&[x.re, x.im])
}
fn c_arg(x: Z) -> f64 {
    x.im.atan2(x.re)
}
fn c_exp(x: Z) -> Z {
    let e = x.re.exp();
    z(e * x.im.cos(), e * x.im.sin())
}
fn c_ln(x: Z) -> R<Z> {
    if x.re == 0.0 && x.im == 0.0 {
        return Err(ErrCode::Num);
    }
    Ok(z(c_abs(x).ln(), c_arg(x)))
}
fn c_sin(x: Z) -> Z {
    z(x.re.sin() * x.im.cosh(), x.re.cos() * x.im.sinh())
}
fn c_cos(x: Z) -> Z {
    z(x.re.cos() * x.im.cosh(), -x.re.sin() * x.im.sinh())
}
fn c_sinh(x: Z) -> Z {
    z(x.re.sinh() * x.im.cos(), x.re.cosh() * x.im.sin())
}
fn c_cosh(x: Z) -> Z {
    z(x.re.cosh() * x.im.cos(), x.re.sinh() * x.im.sin())
}
const ONE: Z = z(1.0, 0.0);

enum Out {
    Num(f64),
    Z(Z),
}
fn im1(a: &[Value], c: &Ctx, f: fn(Z) -> R<Out>) -> R {
    let x = complex_arg(c, &a[0])?;
    match f(x)? {
        Out::Num(v) => n(v),
        Out::Z(r) => fmt_complex(r.re, r.im, x.sfx),
    }
}
macro_rules! im_fns {
    ($($name:ident => $body:expr;)*) => {$(
        fn $name(a: &[Value], c: &Ctx) -> R {
            im1(a, c, $body)
        }
    )*};
}
im_fns! {
    imabs => |x| Ok(Out::Num(c_abs(x)));
    imreal => |x| Ok(Out::Num(x.re));
    imaginary => |x| Ok(Out::Num(x.im));
    imargument => |x| if x.re == 0.0 && x.im == 0.0 { Err(ErrCode::Div0) } else { Ok(Out::Num(c_arg(x))) };
    imconjugate => |x| Ok(Out::Z(z(x.re, -x.im)));
    imexp => |x| Ok(Out::Z(c_exp(x)));
    imln => |x| Ok(Out::Z(c_ln(x)?));
    imlog10 => |x| { let l = c_ln(x)?; Ok(Out::Z(z(l.re / std::f64::consts::LN_10, l.im / std::f64::consts::LN_10))) };
    imlog2 => |x| { let l = c_ln(x)?; Ok(Out::Z(z(l.re / std::f64::consts::LN_2, l.im / std::f64::consts::LN_2))) };
    imsqrt => |x| { let (r, th) = (c_abs(x).sqrt(), c_arg(x) / 2.0); Ok(Out::Z(z(r * th.cos(), r * th.sin()))) };
    imsin => |x| Ok(Out::Z(c_sin(x)));
    imcos => |x| Ok(Out::Z(c_cos(x)));
    imtan => |x| Ok(Out::Z(c_div(c_sin(x), c_cos(x))?));
    imcot => |x| Ok(Out::Z(c_div(c_cos(x), c_sin(x))?));
    imsec => |x| Ok(Out::Z(c_div(ONE, c_cos(x))?));
    imcsc => |x| Ok(Out::Z(c_div(ONE, c_sin(x))?));
    imsinh => |x| Ok(Out::Z(c_sinh(x)));
    imcosh => |x| Ok(Out::Z(c_cosh(x)));
    imsech => |x| Ok(Out::Z(c_div(ONE, c_cosh(x))?));
    imcsch => |x| Ok(Out::Z(c_div(ONE, c_sinh(x))?));
}
fn impower(a: &[Value], c: &Ctx) -> R {
    let x = complex_arg(c, &a[0])?;
    let k = arg(c, a, 1)?;
    if x.re == 0.0 && x.im == 0.0 {
        return if k > 0.0 { t("0") } else { Err(ErrCode::Num) };
    }
    if k == js_round(k) && k.abs() <= 1024.0 {
        // exact integer powers by repeated squaring
        let (mut p, mut b, mut e) = (ONE, z(x.re, x.im), k.abs());
        while e > 0.0 {
            if e % 2.0 != 0.0 {
                p = c_mul(p, b);
            }
            b = c_mul(b, b);
            e = (e / 2.0).floor();
        }
        if k < 0.0 {
            p = c_div(ONE, p)?;
        }
        return fmt_complex(p.re, p.im, x.sfx);
    }
    let (r, th) = (js_pow(c_abs(x), k), c_arg(x) * k);
    fmt_complex(r * th.cos(), r * th.sin(), x.sfx)
}
fn imdiv(a: &[Value], c: &Ctx) -> R {
    let (x, y) = (complex_arg(c, &a[0])?, complex_arg(c, &a[1])?);
    let r = c_div(x, y)?;
    fmt_complex(r.re, r.im, sfx_of(&[x, y])?)
}
fn imsub(a: &[Value], c: &Ctx) -> R {
    let (x, y) = (complex_arg(c, &a[0])?, complex_arg(c, &a[1])?);
    fmt_complex(x.re - y.re, x.im - y.im, sfx_of(&[x, y])?)
}
fn complex_list(c: &Ctx, a: &[Value]) -> R<Vec<Z>> {
    let mut out = Vec::new();
    each_value(c, a, false, &mut |v, _| {
        match v {
            Value::Err(e) => return Err(*e),
            Value::Blank => {}
            other => out.push(parse_complex(other)?),
        }
        Ok(())
    })?;
    Ok(out)
}
fn imsum(a: &[Value], c: &Ctx) -> R {
    let zs = complex_list(c, a)?;
    let (mut re, mut im) = (0.0, 0.0);
    for x in &zs {
        re += x.re;
        im += x.im;
    }
    fmt_complex(re, im, sfx_of(&zs)?)
}
fn improduct(a: &[Value], c: &Ctx) -> R {
    let zs = complex_list(c, a)?;
    let mut p = ONE;
    for x in &zs {
        p = c_mul(p, *x);
    }
    fmt_complex(p.re, p.im, sfx_of(&zs)?)
}

pub(super) fn register(m: &mut Reg) {
    use FnKind::{Plain, Scalar};
    let s = |f| Scalar(f, &[]);
    for (name, min, max, kind) in [
        ("BIN2DEC", 1, Some(1), s(bin2dec)),
        ("BIN2OCT", 1, Some(2), s(bin2oct)),
        ("BIN2HEX", 1, Some(2), s(bin2hex)),
        ("DEC2BIN", 1, Some(2), s(dec2bin)),
        ("OCT2DEC", 1, Some(1), s(oct2dec)),
        ("OCT2BIN", 1, Some(2), s(oct2bin)),
        ("OCT2HEX", 1, Some(2), s(oct2hex)),
        ("DEC2OCT", 1, Some(2), s(dec2oct)),
        ("HEX2DEC", 1, Some(1), s(hex2dec)),
        ("HEX2BIN", 1, Some(2), s(hex2bin)),
        ("HEX2OCT", 1, Some(2), s(hex2oct)),
        ("DEC2HEX", 1, Some(2), s(dec2hex)),
        ("BITAND", 2, Some(2), s(bitand)),
        ("BITOR", 2, Some(2), s(bitor)),
        ("BITXOR", 2, Some(2), s(bitxor)),
        ("BITLSHIFT", 2, Some(2), s(bitlshift)),
        ("BITRSHIFT", 2, Some(2), s(bitrshift)),
        ("DELTA", 1, Some(2), s(delta)),
        ("GESTEP", 1, Some(2), s(gestep)),
        ("ERF", 1, Some(2), s(erf_fn)),
        ("ERF.PRECISE", 1, Some(1), s(erf_precise)),
        ("ERFC", 1, Some(1), s(erfc_fn)),
        ("ERFC.PRECISE", 1, Some(1), s(erfc_fn)),
        ("CONVERT", 3, Some(3), s(convert)),
        ("COMPLEX", 2, Some(3), s(complex)),
        ("IMABS", 1, Some(1), s(imabs)),
        ("IMREAL", 1, Some(1), s(imreal)),
        ("IMAGINARY", 1, Some(1), s(imaginary)),
        ("IMARGUMENT", 1, Some(1), s(imargument)),
        ("IMCONJUGATE", 1, Some(1), s(imconjugate)),
        ("IMEXP", 1, Some(1), s(imexp)),
        ("IMLN", 1, Some(1), s(imln)),
        ("IMLOG10", 1, Some(1), s(imlog10)),
        ("IMLOG2", 1, Some(1), s(imlog2)),
        ("IMSQRT", 1, Some(1), s(imsqrt)),
        ("IMSIN", 1, Some(1), s(imsin)),
        ("IMCOS", 1, Some(1), s(imcos)),
        ("IMTAN", 1, Some(1), s(imtan)),
        ("IMCOT", 1, Some(1), s(imcot)),
        ("IMSEC", 1, Some(1), s(imsec)),
        ("IMCSC", 1, Some(1), s(imcsc)),
        ("IMSINH", 1, Some(1), s(imsinh)),
        ("IMCOSH", 1, Some(1), s(imcosh)),
        ("IMSECH", 1, Some(1), s(imsech)),
        ("IMCSCH", 1, Some(1), s(imcsch)),
        ("IMPOWER", 2, Some(2), s(impower)),
        ("IMDIV", 2, Some(2), s(imdiv)),
        ("IMSUB", 2, Some(2), s(imsub)),
        ("IMSUM", 1, None, Plain(imsum)),
        ("IMPRODUCT", 1, None, Plain(improduct)),
    ] {
        super::def(m, name, min, max, kind);
    }
}
