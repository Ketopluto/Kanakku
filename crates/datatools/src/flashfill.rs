// SPDX-License-Identifier: MIT OR Apache-2.0
//! Flash Fill (v0 `js/core/flashfill.js`, ported exactly): learns a string transformation from examples
//! (substrings, delimiter fields, words and numbers, initials, case changes, concatenation of columns,
//! constants) and applies it to the rows to fill.
//!
//! Strings are worked on as UTF-16 code units, as JavaScript does (lengths, slices, `indexOf`), so costs and
//! the programs found are the same. Programs travel in the page's shape (`{c, k, ..., col}` objects).

// Port of JavaScript: float costs are compared as there.
#![allow(
    clippy::float_cmp,
    clippy::cast_precision_loss,
    clippy::cast_possible_truncation,
    clippy::cast_possible_wrap,
    clippy::cast_sign_loss
)]

use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::{json, Map, Value as J};

/// A UTF-16 string.
pub type S16 = Vec<u16>;

/// UTF-16 of a string.
pub fn s16(s: &str) -> S16 {
    s.encode_utf16().collect()
}

/// A string from UTF-16 (lone surrogates become U+FFFD).
pub fn string(s: &[u16]) -> String {
    String::from_utf16_lossy(s)
}

fn is_space(u: u16) -> bool {
    char::from_u32(u32::from(u)).is_some_and(numfmt::input::is_js_space)
}

/// `String.prototype.trim` on UTF-16.
pub fn trim(s: &[u16]) -> &[u16] {
    let a = s.iter().position(|&u| !is_space(u)).unwrap_or(s.len());
    let b = s.iter().rposition(|&u| !is_space(u)).map_or(a, |i| i + 1);
    &s[a..b.max(a)]
}

fn is_ascii_letter(u: u16) -> bool {
    (u16::from(b'A')..=u16::from(b'Z')).contains(&u) || (u16::from(b'a')..=u16::from(b'z')).contains(&u)
}
fn is_digit(u: u16) -> bool {
    (u16::from(b'0')..=u16::from(b'9')).contains(&u)
}
/// `[A-Za-zÀ-ÿ]`
fn is_word_char(u: u16) -> bool {
    is_ascii_letter(u) || (0xC0..=0xFF).contains(&u)
}
/// `[a-zà-ÿ]`
fn is_lower_letter(u: u16) -> bool {
    (u16::from(b'a')..=u16::from(b'z')).contains(&u) || (0xE0..=0xFF).contains(&u)
}

fn index_of(s: &[u16], t: &[u16]) -> Option<usize> {
    if t.is_empty() {
        return Some(0);
    }
    s.windows(t.len()).position(|w| w == t)
}

fn map_case(s: &[u16], f: impl Fn(&str) -> String) -> S16 {
    s16(&f(&string(s)))
}

/// `toUpperCase` of one code unit.
fn upper_unit(u: u16) -> S16 {
    match char::from_u32(u32::from(u)) {
        Some(c) => s16(&c.to_uppercase().collect::<String>()),
        None => vec![u],
    }
}

/// The case changes Flash Fill tries.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Case {
    /// As is.
    Id,
    /// UPPER.
    Upper,
    /// lower.
    Lower,
    /// Proper Case.
    Proper,
}

const CASES: [Case; 4] = [Case::Id, Case::Upper, Case::Lower, Case::Proper];

impl Case {
    fn name(self) -> &'static str {
        match self {
            Self::Id => "id",
            Self::Upper => "upper",
            Self::Lower => "lower",
            Self::Proper => "proper",
        }
    }
}

/// v0 `applyCase(s, 'proper')`: lower case, then a capital after the start and after anything but a
/// letter or apostrophe.
pub fn proper(s: &[u16]) -> S16 {
    let lo = map_case(s, str::to_lowercase);
    let mut out = S16::with_capacity(lo.len());
    let mut p = 0;
    while p < lo.len() {
        if p == 0 && is_lower_letter(lo[0]) {
            out.extend(upper_unit(lo[0]));
            p = 1;
            continue;
        }
        if !(is_word_char(lo[p]) || lo[p] == u16::from(b'\'')) && p + 1 < lo.len() && is_lower_letter(lo[p + 1]) {
            out.push(lo[p]);
            out.extend(upper_unit(lo[p + 1]));
            p += 2;
            continue;
        }
        out.push(lo[p]);
        p += 1;
    }
    out
}

/// Sentence case (v0 `DataTools.TRANSFORMS.sentence`).
pub fn sentence(s: &[u16]) -> S16 {
    let lo = map_case(s, str::to_lowercase);
    let n = lo.len();
    let mut out = S16::with_capacity(n);
    let mut p = 0;
    while p < n {
        if p == 0 {
            let mut q = 0;
            while q < n && is_space(lo[q]) {
                q += 1;
            }
            if q < n && is_lower_letter(lo[q]) {
                out.extend_from_slice(&lo[..q]);
                out.extend(upper_unit(lo[q]));
                p = q + 1;
                continue;
            }
        }
        if matches!(lo[p], 0x2E | 0x21 | 0x3F) {
            let mut q = p + 1;
            while q < n && is_space(lo[q]) {
                q += 1;
            }
            if q > p + 1 && q < n && is_lower_letter(lo[q]) {
                out.extend_from_slice(&lo[p..q]);
                out.extend(upper_unit(lo[q]));
                p = q + 1;
                continue;
            }
        }
        out.push(lo[p]);
        p += 1;
    }
    out
}

fn apply_case(s: &[u16], k: Case) -> S16 {
    match k {
        Case::Id => s.to_vec(),
        Case::Upper => map_case(s, str::to_uppercase),
        Case::Lower => map_case(s, str::to_lowercase),
        Case::Proper => proper(s),
    }
}

const DELIMS: [u16; 12] = [0x20, 0x2C, 0x2D, 0x2F, 0x2E, 0x40, 0x5F, 0x7C, 0x3B, 0x3A, 0x5C, 0x09];

/// Token classes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Cls {
    /// `[A-Za-zÀ-ÿ]+(?:'[A-Za-z]+)?`
    Word,
    /// `\d+(?:[.,]\d+)*`
    Num,
    /// `[A-Za-z0-9À-ÿ]+`
    Alnum,
}

impl Cls {
    fn name(self) -> &'static str {
        match self {
            Self::Word => "word",
            Self::Num => "num",
            Self::Alnum => "alnum",
        }
    }
}

/// The tokens of a class, as `RegExp.exec` finds them.
fn tokens(s: &[u16], cls: Cls) -> Vec<&[u16]> {
    let mut out = Vec::new();
    let n = s.len();
    let mut p = 0;
    while p < n {
        let start = p;
        let end = match cls {
            Cls::Word => {
                if !is_word_char(s[p]) {
                    p += 1;
                    continue;
                }
                let mut q = p;
                while q < n && is_word_char(s[q]) {
                    q += 1;
                }
                if q + 1 < n && s[q] == u16::from(b'\'') && is_ascii_letter(s[q + 1]) {
                    q += 1;
                    while q < n && is_ascii_letter(s[q]) {
                        q += 1;
                    }
                }
                q
            }
            Cls::Num => {
                if !is_digit(s[p]) {
                    p += 1;
                    continue;
                }
                let mut q = p;
                while q < n && is_digit(s[q]) {
                    q += 1;
                }
                while q + 1 < n && (s[q] == u16::from(b'.') || s[q] == u16::from(b',')) && is_digit(s[q + 1]) {
                    q += 1;
                    while q < n && is_digit(s[q]) {
                        q += 1;
                    }
                }
                q
            }
            Cls::Alnum => {
                let ok = |u: u16| is_word_char(u) || is_digit(u);
                if !ok(s[p]) {
                    p += 1;
                    continue;
                }
                let mut q = p;
                while q < n && ok(s[q]) {
                    q += 1;
                }
                q
            }
        };
        out.push(&s[start..end]);
        p = end;
    }
    out
}

fn pick<T: Copy>(arr: &[T], i: i32) -> Option<T> {
    let k = if i >= 0 { i64::from(i) } else { arr.len() as i64 + i64::from(i) };
    if k >= 0 && (k as usize) < arr.len() {
        Some(arr[k as usize])
    } else {
        None
    }
}

/// What an expression computes from a row's inputs.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Kind {
    /// A constant.
    Const(S16),
    /// The whole input, trimmed.
    Col,
    /// The `i`th non-blank part when split by `d`.
    Field(u16, i32),
    /// The `i`th token of a class.
    Tok(Cls, i32),
    /// The initial of the `i`th word.
    Init(i32),
    /// The digits.
    Digits,
    /// The first `n` code units.
    Head(usize),
    /// The last `n` code units.
    Tail(usize),
    /// After the first `d`.
    After(u16),
    /// Before the first `d`.
    Before(u16),
    /// After the last `d`.
    AfterLast(u16),
    /// Before the last `d`.
    BeforeLast(u16),
}

/// An expression: a function of a row's input strings.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Expr {
    /// What it computes.
    pub kind: Kind,
    /// The input column.
    pub col: usize,
    /// The case change applied.
    pub case: Case,
}

/// A row's inputs (`None` for blank cells).
pub type Inputs = Vec<Option<S16>>;

/// Evaluates one expression; `None` when it doesn't apply (v0 `evalExpr`).
pub fn eval(e: &Expr, inp: &[Option<S16>]) -> Option<S16> {
    if let Kind::Const(s) = &e.kind {
        return Some(s.clone());
    }
    let src = inp.get(e.col)?.as_deref()?;
    let v: Option<S16> = match &e.kind {
        Kind::Col => Some(trim(src).to_vec()),
        Kind::Field(d, i) => {
            let parts: Vec<&[u16]> = src.split(|u| u == d).map(trim).filter(|x| !x.is_empty()).collect();
            pick(&parts, *i).map(<[u16]>::to_vec)
        }
        Kind::Tok(cls, i) => pick(&tokens(src, *cls), *i).map(<[u16]>::to_vec),
        Kind::Init(i) => pick(&tokens(src, Cls::Word), *i).map(|w| vec![w[0]]),
        Kind::Digits => {
            let d: S16 = src.iter().copied().filter(|&u| is_digit(u)).collect();
            (!d.is_empty()).then_some(d)
        }
        Kind::Head(n) => (src.len() >= *n).then(|| src[..*n].to_vec()),
        Kind::Tail(n) => (src.len() >= *n).then(|| src[src.len() - n..].to_vec()),
        Kind::After(d) => src.iter().position(|u| u == d).map(|i| trim(&src[i + 1..]).to_vec()),
        Kind::Before(d) => src.iter().position(|u| u == d).map(|i| trim(&src[..i]).to_vec()),
        Kind::AfterLast(d) => src.iter().rposition(|u| u == d).map(|i| trim(&src[i + 1..]).to_vec()),
        Kind::BeforeLast(d) => src.iter().rposition(|u| u == d).map(|i| trim(&src[..i]).to_vec()),
        Kind::Const(_) => None,
    };
    let v = v.filter(|v| !v.is_empty())?;
    Some(apply_case(&v, e.case))
}

fn has_alnum(s: &[u16]) -> bool {
    s.iter().any(|&u| is_ascii_letter(u) || is_digit(u))
}

/// v0 `cost`.
fn cost(e: &Expr) -> f64 {
    match &e.kind {
        Kind::Const(s) => 1.0 + s.len() as f64 * 0.35 + if has_alnum(s) { 1.5 } else { 0.0 },
        Kind::Col => 1.0,
        Kind::Field(_, i) | Kind::Tok(_, i) => {
            let base = if matches!(e.kind, Kind::Tok(Cls::Word, _)) { 1.15 } else { 1.2 };
            base + if *i < 0 { 0.05 } else { 0.0 } + f64::from(i.abs()) * 0.02
        }
        Kind::Init(_) => 1.1,
        Kind::Digits => 1.3,
        Kind::After(_) | Kind::Before(_) | Kind::AfterLast(_) | Kind::BeforeLast(_) => 1.25,
        Kind::Head(_) | Kind::Tail(_) => 2.2,
    }
}

/// All expressions (for one example) producing substrings of the output, by the string produced, each list
/// in the order v0 makes them.
fn candidates(inp: &[Option<S16>], out: &[u16]) -> FxHashMap<S16, Vec<Expr>> {
    let mut exprs: Vec<Expr> = Vec::new();
    for (col, src) in inp.iter().enumerate() {
        let Some(src) = src.as_deref().filter(|s| !s.is_empty()) else { continue };
        let add = |exprs: &mut Vec<Expr>, kind: Kind| {
            for c in CASES {
                exprs.push(Expr { kind: kind.clone(), col, case: c });
            }
        };
        add(&mut exprs, Kind::Col);
        for d in DELIMS {
            if !src.contains(&d) {
                continue;
            }
            let n = src.split(|&u| u == d).filter(|x| !trim(x).is_empty()).count();
            for i in 0..n.min(8) as i32 {
                add(&mut exprs, Kind::Field(d, i));
                add(&mut exprs, Kind::Field(d, -(i + 1)));
            }
            add(&mut exprs, Kind::After(d));
            add(&mut exprs, Kind::Before(d));
            add(&mut exprs, Kind::AfterLast(d));
            add(&mut exprs, Kind::BeforeLast(d));
        }
        for cls in [Cls::Word, Cls::Num, Cls::Alnum] {
            let n = tokens(src, cls).len();
            for i in 0..n.min(8) as i32 {
                add(&mut exprs, Kind::Tok(cls, i));
                add(&mut exprs, Kind::Tok(cls, -(i + 1)));
            }
        }
        let nw = tokens(src, Cls::Word).len();
        for i in 0..nw.min(8) as i32 {
            add(&mut exprs, Kind::Init(i));
            add(&mut exprs, Kind::Init(-(i + 1)));
        }
        exprs.push(Expr { kind: Kind::Digits, col, case: Case::Id });
        for n in 1..=src.len().min(12) {
            add(&mut exprs, Kind::Head(n));
            add(&mut exprs, Kind::Tail(n));
        }
    }
    let mut by_str: FxHashMap<S16, Vec<Expr>> = FxHashMap::default();
    for e in exprs {
        let Some(v) = eval(&e, inp) else { continue };
        if index_of(out, &v).is_none() {
            continue;
        }
        by_str.entry(v).or_default().push(e);
    }
    by_str
}

/// A program: expressions whose results are concatenated.
pub type Program = Vec<Expr>;

/// Programs producing `out` from `inp`, cheapest first (v0 `programs`).
fn programs(inp: &[Option<S16>], out: &[u16], limit: usize) -> Vec<(Program, f64)> {
    let by_str = candidates(inp, out);
    let l = out.len();
    let mut edges: Vec<Vec<(usize, Expr)>> = Vec::with_capacity(l);
    for i in 0..l {
        let mut e_i = Vec::new();
        for j in i + 1..=l {
            let sub = &out[i..j];
            if let Some(es) = by_str.get(sub) {
                let mut es: Vec<&Expr> = es.iter().collect();
                // a stable sort by cost
                es.sort_by(|a, b| cost(a).partial_cmp(&cost(b)).unwrap_or(std::cmp::Ordering::Equal));
                for e in es.into_iter().take(24) {
                    e_i.push((j, e.clone()));
                }
            }
            if !has_alnum(sub) || sub.len() <= 2 || (i == 0 && j == l) {
                e_i.push((j, Expr { kind: Kind::Const(sub.to_vec()), col: 0, case: Case::Id }));
            }
        }
        edges.push(e_i);
    }
    let mut best = vec![f64::INFINITY; l + 1];
    best[l] = 0.0;
    for i in (0..l).rev() {
        for (j, e) in &edges[i] {
            best[i] = best[i].min(cost(e) + best[*j]);
        }
    }
    if !best[0].is_finite() {
        return Vec::new();
    }
    let bound = best[0] + 3.0;
    let mut res: Vec<(Program, f64)> = Vec::new();
    let mut acc: Program = Vec::new();
    walk(0, &mut acc, 0.0, &edges, &best, bound, l, limit, &mut res);
    res.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal));
    res
}

#[allow(clippy::too_many_arguments)]
fn walk(
    i: usize,
    acc: &mut Program,
    c: f64,
    edges: &[Vec<(usize, Expr)>],
    best: &[f64],
    bound: f64,
    l: usize,
    limit: usize,
    res: &mut Vec<(Program, f64)>,
) {
    if res.len() >= limit {
        return;
    }
    if i == l {
        res.push((acc.clone(), c));
        return;
    }
    let mut opts: Vec<&(usize, Expr)> = edges[i].iter().filter(|(j, e)| c + cost(e) + best[*j] <= bound).collect();
    opts.sort_by(|a, b| (cost(&a.1) + best[a.0]).partial_cmp(&(cost(&b.1) + best[b.0])).unwrap_or(std::cmp::Ordering::Equal));
    for (j, e) in opts {
        if res.len() >= limit {
            break;
        }
        acc.push(e.clone());
        walk(*j, acc, c + cost(e), edges, best, bound, l, limit, res);
        acc.pop();
    }
}

/// Runs a program on a row's inputs (v0 `FlashFill.run`).
pub fn run(prog: &[Expr], inp: &[Option<S16>]) -> Option<S16> {
    let mut s = S16::new();
    for e in prog {
        s.extend(eval(e, inp)?);
    }
    Some(s)
}

/// An example: a row's inputs and the output typed for it.
#[derive(Debug, Clone)]
pub struct Example {
    /// The inputs.
    pub inputs: Inputs,
    /// The output (`None` for a blank one, which is ignored).
    pub output: Option<S16>,
}

/// Learns a program from examples (v0 `FlashFill.learn`). `others` are the inputs of the rows to fill:
/// programs that work on more of them are preferred.
pub fn learn(examples: &[Example], others: Option<&[Inputs]>) -> Option<Program> {
    let ex: Vec<(&Inputs, &S16)> =
        examples.iter().filter_map(|x| x.output.as_ref().filter(|o| !o.is_empty()).map(|o| (&x.inputs, o))).collect();
    if ex.is_empty() {
        return None;
    }
    let mut order = ex.clone();
    order.sort_by_key(|x| x.1.len());
    let cands = programs(order[0].0, order[0].1, 4000);
    let mut best: Option<&Program> = None;
    let mut best_score = f64::NEG_INFINITY;
    let mut seen: FxHashSet<&Program> = FxHashSet::default();
    // whether each expression applies to each row to fill, worked out once per expression
    let mut applies_of: FxHashMap<&Expr, Vec<bool>> = FxHashMap::default();
    for (p, c) in &cands {
        if !seen.insert(p) {
            continue;
        }
        if !ex.iter().all(|(inp, out)| run(p, inp).as_ref() == Some(*out)) {
            continue;
        }
        let mut applies = 0usize;
        if let Some(others) = others {
            for e in p {
                applies_of.entry(e).or_insert_with(|| others.iter().map(|o| eval(e, o).is_some()).collect());
            }
            let cols: Vec<&Vec<bool>> = p.iter().map(|e| &applies_of[e]).collect();
            applies = (0..others.len()).filter(|&j| cols.iter().all(|c| c[j])).count();
        }
        let all_const = p.iter().all(|e| matches!(e.kind, Kind::Const(_)));
        let penalty = if all_const && others.is_some_and(|o| !o.is_empty()) { 1000.0 } else { 0.0 };
        let score = applies as f64 * 10.0 - c - penalty;
        if score > best_score {
            best_score = score;
            best = Some(p);
        }
        if others.is_none() && best.is_some() {
            break;
        }
    }
    best.cloned()
}

fn delim_str(d: u16) -> String {
    string(&[d])
}

/// A program in the page's shape: `[{c, k, ..., col}]`.
pub fn program_json(prog: &[Expr]) -> J {
    J::Array(
        prog.iter()
            .map(|e| {
                let mut o = Map::new();
                let k = |o: &mut Map<String, J>, k: &str| {
                    o.insert("c".into(), json!(e.case.name()));
                    o.insert("k".into(), json!(k));
                };
                match &e.kind {
                    Kind::Const(s) => {
                        o.insert("k".into(), json!("const"));
                        o.insert("s".into(), json!(string(s)));
                        return J::Object(o);
                    }
                    Kind::Digits => {
                        o.insert("k".into(), json!("digits"));
                        o.insert("col".into(), json!(e.col));
                        o.insert("c".into(), json!("id"));
                        return J::Object(o);
                    }
                    Kind::Col => k(&mut o, "col"),
                    Kind::Field(d, i) => {
                        k(&mut o, "field");
                        o.insert("d".into(), json!(delim_str(*d)));
                        o.insert("i".into(), json!(i));
                    }
                    Kind::Tok(cls, i) => {
                        k(&mut o, "tok");
                        o.insert("cls".into(), json!(cls.name()));
                        o.insert("i".into(), json!(i));
                    }
                    Kind::Init(i) => {
                        k(&mut o, "init");
                        o.insert("i".into(), json!(i));
                    }
                    Kind::Head(n) | Kind::Tail(n) => {
                        k(&mut o, if matches!(e.kind, Kind::Head(_)) { "head" } else { "tail" });
                        o.insert("n".into(), json!(n));
                    }
                    Kind::After(d) | Kind::Before(d) | Kind::AfterLast(d) | Kind::BeforeLast(d) => {
                        let name = match e.kind {
                            Kind::After(_) => "after",
                            Kind::Before(_) => "before",
                            Kind::AfterLast(_) => "afterLast",
                            _ => "beforeLast",
                        };
                        k(&mut o, name);
                        o.insert("d".into(), json!(delim_str(*d)));
                    }
                }
                o.insert("col".into(), json!(e.col));
                J::Object(o)
            })
            .collect(),
    )
}

/// Describes a program in words (v0 `FlashFill.describe`). `names` name the input columns.
pub fn describe(prog: &[Expr], names: Option<&[String]>) -> String {
    let nm = |c: usize| match names.and_then(|n| n.get(c)).filter(|s| !s.is_empty()) {
        Some(s) => s.clone(),
        None => format!("column {}", c + 1),
    };
    let cs = |e: &Expr| if e.case == Case::Id { String::new() } else { format!(" ({})", e.case.name()) };
    let ord = |i: i32| -> String {
        if i >= 0 {
            ["first", "second", "third", "fourth", "fifth"].get(i as usize).map_or_else(|| format!("{}th", i + 1), |s| (*s).to_string())
        } else if i == -1 {
            "last".into()
        } else {
            format!("{}th from last", -i)
        }
    };
    prog.iter()
        .map(|e| match &e.kind {
            Kind::Const(s) => format!("\"{}\"", string(s)),
            Kind::Col => nm(e.col) + &cs(e),
            Kind::Field(d, i) => format!("{} part of {} split by \"{}\"{}", ord(*i), nm(e.col), delim_str(*d), cs(e)),
            Kind::Tok(cls, i) => {
                format!("{} {} of {}{}", ord(*i), if *cls == Cls::Num { "number" } else { "word" }, nm(e.col), cs(e))
            }
            Kind::Init(i) => format!("initial of the {} word of {}{}", ord(*i), nm(e.col), cs(e)),
            Kind::Digits => format!("digits of {}", nm(e.col)),
            Kind::Head(n) => format!("first {} characters of {}{}", n, nm(e.col), cs(e)),
            Kind::Tail(n) => format!("last {} characters of {}{}", n, nm(e.col), cs(e)),
            Kind::After(d) | Kind::Before(d) | Kind::AfterLast(d) | Kind::BeforeLast(d) => {
                let w = match e.kind {
                    Kind::After(_) => "after",
                    Kind::Before(_) => "before",
                    Kind::AfterLast(_) => "after last",
                    _ => "before last",
                };
                format!("{w} \"{}\" in {}{}", delim_str(*d), nm(e.col), cs(e))
            }
        })
        .collect::<Vec<_>>()
        .join(" + ")
}

/// Inputs from JSON (`[string | null]`).
pub fn inputs_of(j: &J) -> Inputs {
    j.as_array().map(|a| a.iter().map(|x| x.as_str().map(s16)).collect()).unwrap_or_default()
}

/// A Flash Fill plan from the examples and blank rows the page found (v0 `FlashFill.plan` after reading
/// the sheet): `{program, describe, numeric, rows: [[blank index, value, number | null]]}` or `{error}`.
pub fn plan(examples: &[(Inputs, S16, bool)], blanks: &[Inputs], names: &[String], year: i32) -> J {
    const NO_PATTERN: &str = "Flash Fill didn't recognize a pattern. Type one or two more examples and try again.";
    let ex: Vec<Example> = examples.iter().map(|(i, o, _)| Example { inputs: i.clone(), output: Some(o.clone()) }).collect();
    let Some(prog) = learn(&ex, Some(blanks)) else { return json!({ "error": NO_PATTERN }) };
    let numeric = examples.iter().all(|e| e.2);
    let mut rows = Vec::new();
    for (i, b) in blanks.iter().enumerate() {
        if let Some(v) = run(&prog, b) {
            let text = string(&v);
            let n = if numeric { calc::value::parse_number_like(&text, year) } else { None };
            rows.push(json!([i, text, n.map_or(J::Null, crate::js::num_json)]));
        }
    }
    if rows.is_empty() {
        return json!({ "error": NO_PATTERN });
    }
    json!({ "program": program_json(&prog), "describe": describe(&prog, Some(names)), "numeric": numeric, "rows": rows })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn learn_apply(examples: &[(&[&str], &str)], tests: &[(&[&str], &str)]) {
        let ex: Vec<Example> = examples
            .iter()
            .map(|(i, o)| Example { inputs: i.iter().map(|s| Some(s16(s))).collect(), output: Some(s16(o)) })
            .collect();
        let others: Vec<Inputs> = tests.iter().map(|(i, _)| i.iter().map(|s| Some(s16(s))).collect()).collect();
        let p = learn(&ex, Some(&others)).expect("learned");
        for (inp, want) in tests {
            let got = run(&p, &inp.iter().map(|s| Some(s16(s))).collect::<Vec<_>>()).map(|v| string(&v));
            assert_eq!(got.as_deref(), Some(*want), "{inp:?} with {}", describe(&p, None));
        }
    }

    #[test]
    fn learns() {
        learn_apply(&[(&["John Smith"], "John")], &[(&["Mary Ann Jones"], "Mary"), (&["Li Wei"], "Li")]);
        learn_apply(&[(&["Smith, John"], "John Smith")], &[(&["Doe, Jane"], "Jane Doe")]);
        learn_apply(&[(&["John Ronald Tolkien"], "JRT")], &[(&["George Raymond Martin"], "GRM")]);
        learn_apply(&[(&["(555) 123-4567"], "5551234567")], &[(&["(212) 555-0000"], "2125550000")]);
        learn_apply(&[(&["john.smith@acme.com"], "John Smith")], &[(&["mary.jones@x.io"], "Mary Jones")]);
    }

    #[test]
    fn cases() {
        assert_eq!(string(&proper(&s16("hello WORLD. o'neil-smith"))), "Hello World. O'neil-Smith");
        assert_eq!(string(&sentence(&s16("  hello WORLD. again"))), "  Hello world. Again");
    }
}
