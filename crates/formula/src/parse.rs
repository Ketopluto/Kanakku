// SPDX-License-Identifier: MIT OR Apache-2.0
//! Formula tokenizer, Pratt parser and printer: a faithful port of the v0 parser
//! (legacy/js/core/parser.js), so both engines read every formula the same way.

use std::fmt;

use crate::refs::{
    col_to_name, is_name_char, is_name_start, parse_addr, parse_range, quote_sheet_name, MAX_COLS, MAX_ROWS,
};

/// Error values that can be written in a formula.
pub const ERROR_LITERALS: [&str; 10] =
    ["#NULL!", "#DIV/0!", "#VALUE!", "#REF!", "#NAME?", "#NUM!", "#N/A", "#SPILL!", "#CALC!", "#GETTING_DATA"];

/// A formula that can't be read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParseError(pub String);

impl fmt::Display for ParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ParseError {}

fn perr<T>(msg: impl Into<String>) -> Result<T, ParseError> {
    Err(ParseError(msg.into()))
}

/// What a reference spans.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RefKind {
    /// One cell.
    Cell,
    /// A rectangle `A1:B2`.
    Range,
    /// Whole columns `A:C`.
    Cols,
    /// Whole rows `1:3`.
    Rows,
}

/// A cell or range reference.
#[derive(Debug, Clone, PartialEq)]
pub struct Ref {
    /// Sheet name, when qualified.
    pub sheet: Option<String>,
    /// Top row (0-based).
    pub r1: i64,
    /// Left column.
    pub c1: i64,
    /// Bottom row.
    pub r2: i64,
    /// Right column.
    pub c2: i64,
    /// Absolute (`$`) flags: [row1, col1, row2, col2].
    pub abs: [bool; 4],
    /// What it spans.
    pub kind: RefKind,
}

/// A structured (table) reference such as `Table1[[#This Row],[Price]]`.
#[derive(Debug, Clone, PartialEq)]
pub struct StructRef {
    /// Table name (`None` inside the table itself).
    pub table: Option<String>,
    /// Special items (`#All`, `#Data`, `#Headers`, `#Totals`, `#This Row`).
    pub items: Vec<&'static str>,
    /// First column name.
    pub c1: Option<String>,
    /// Last column name of a column range.
    pub c2: Option<String>,
}

/// A formula, parsed.
#[derive(Debug, Clone, PartialEq)]
pub enum Node {
    /// A number.
    Num(f64),
    /// A text constant.
    Str(String),
    /// TRUE / FALSE.
    Bool(bool),
    /// An error constant (one of [`ERROR_LITERALS`], except `#REF!`, which is [`Node::RefErr`]).
    Err(&'static str),
    /// An omitted argument, as in `IF(A1,,2)`.
    Missing,
    /// A reference.
    Ref(Ref),
    /// `#REF!`, possibly sheet-qualified.
    RefErr(Option<String>),
    /// A defined name, possibly sheet-qualified.
    Name(String, Option<String>),
    /// A function call (name upper-cased, `_xlfn.` prefixes removed).
    Fn(String, Vec<Node>),
    /// A binary operation.
    Bin(&'static str, Box<Node>, Box<Node>),
    /// Unary `-` or `+`.
    Un(&'static str, Box<Node>),
    /// Postfix `%`.
    Pct(Box<Node>),
    /// Parentheses (kept for printing).
    Paren(Box<Node>),
    /// An array constant `{1,2;3,4}`.
    Arr(Vec<Vec<Node>>),
    /// A structured reference.
    SRef(StructRef),
}

// ------------------------------------------------------------------------------------------------
// Tokenizer

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Num(f64),
    Str(String),
    Err(&'static str),
    Sheet(String),
    RefStr(String, bool),
    SRef(StructRef),
    Func(String),
    Bool(bool),
    Name(String),
    Op(&'static str),
    LParen,
    RParen,
    Comma,
    Semi,
    LBrace,
    RBrace,
    Eof,
}

const OPS2: [&str; 3] = ["<=", ">=", "<>"];
const OPS1: [&str; 11] = ["+", "-", "*", "/", "^", "&", "=", "<", ">", "%", ":"];

fn at(src: &[char], i: usize) -> Option<char> {
    src.get(i).copied()
}

fn digits_at(src: &[char], i: usize) -> usize {
    src[i.min(src.len())..].iter().take_while(|c| c.is_ascii_digit()).count()
}

/// `^\$?\d+:\$?\d+` at `i`: the length of a row range.
fn row_range_len(src: &[char], i: usize) -> Option<usize> {
    let mut j = i;
    if at(src, j) == Some('$') {
        j += 1;
    }
    let d = digits_at(src, j);
    if d == 0 {
        return None;
    }
    j += d;
    if at(src, j) != Some(':') {
        return None;
    }
    j += 1;
    if at(src, j) == Some('$') {
        j += 1;
    }
    let d2 = digits_at(src, j);
    (d2 > 0).then_some(j + d2 - i)
}

/// `^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?` at `i`.
fn number_len(src: &[char], i: usize) -> Option<usize> {
    let mut j = i;
    let d = digits_at(src, j);
    if d > 0 {
        j += d;
        if at(src, j) == Some('.') {
            j += 1;
            j += digits_at(src, j);
        }
    } else if at(src, j) == Some('.') && digits_at(src, j + 1) > 0 {
        j += 1 + digits_at(src, j + 1);
    } else {
        return None;
    }
    if matches!(at(src, j), Some('e' | 'E')) {
        let mut k = j + 1;
        if matches!(at(src, k), Some('+' | '-')) {
            k += 1;
        }
        let d = digits_at(src, k);
        if d > 0 {
            j = k + d;
        }
    }
    Some(j - i)
}

fn letters_at(src: &[char], i: usize) -> usize {
    src[i.min(src.len())..].iter().take_while(|c| c.is_ascii_alphabetic()).count()
}

/// `\$?[A-Za-z]{1,3}\$?\d+` (greedy) at `i`.
fn cell_len(src: &[char], i: usize) -> Option<usize> {
    let mut j = i;
    if at(src, j) == Some('$') {
        j += 1;
    }
    let l = letters_at(src, j);
    if l == 0 || l > 3 {
        return None;
    }
    j += l;
    if at(src, j) == Some('$') {
        j += 1;
    }
    let d = digits_at(src, j);
    (d > 0).then_some(j + d - i)
}

/// `\$?[A-Za-z]{1,3}` (greedy) at `i`.
fn col_len(src: &[char], i: usize) -> Option<usize> {
    let mut j = i;
    if at(src, j) == Some('$') {
        j += 1;
    }
    let l = letters_at(src, j);
    (l > 0 && l <= 3).then_some(j + l - i)
}

/// v0's `(?![A-Za-z0-9_(.!])` after a reference.
fn ref_end_ok(src: &[char], j: usize) -> bool {
    !at(src, j).is_some_and(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '(' | '.' | '!'))
}

/// The reference at `i` (cell range, column range or cell), as v0's alternation tries them.
fn ref_match(src: &[char], i: usize) -> Option<usize> {
    // A1:B2
    if let Some(a) = cell_len(src, i) {
        if at(src, i + a) == Some(':') {
            if let Some(b) = cell_len(src, i + a + 1) {
                let len = a + 1 + b;
                if ref_end_ok(src, i + len) {
                    return Some(len);
                }
            }
        }
    }
    // A:C
    if let Some(a) = col_len(src, i) {
        if at(src, i + a) == Some(':') {
            if let Some(b) = col_len(src, i + a + 1) {
                let len = a + 1 + b;
                if ref_end_ok(src, i + len) {
                    return Some(len);
                }
            }
        }
    }
    // A1
    cell_len(src, i).filter(|&a| ref_end_ok(src, i + a))
}

fn word_len(src: &[char], i: usize) -> usize {
    let first = src[i];
    if !(is_name_start(first) || first == '\\' || first == '$') {
        return 0;
    }
    1 + src[i + 1..].iter().take_while(|&&c| is_name_char(c) || c == '$').count()
}

fn is_cell_word(w: &str) -> bool {
    let cs: Vec<char> = w.chars().collect();
    cell_len(&cs, 0) == Some(cs.len())
}

fn error_at(src: &[char], i: usize) -> Option<&'static str> {
    ERROR_LITERALS.iter().copied().find(|e| {
        e.chars().enumerate().all(|(k, ec)| at(src, i + k).is_some_and(|c| c.to_uppercase().eq(std::iter::once(ec))))
    })
}

// one function per v0 tokenizer branch would obscure the line-by-line correspondence with the original
#[allow(clippy::too_many_lines)]
fn tokenize(src: &[char]) -> Result<Vec<Tok>, ParseError> {
    let mut toks = Vec::new();
    let n = src.len();
    let mut i = 0;
    while i < n {
        let ch = src[i];
        if matches!(ch, ' ' | '\n' | '\r' | '\t') {
            i += 1;
            continue;
        }
        if ch == '[' {
            let d = digits_at(src, i + 1);
            if d > 0 && d <= 10 && at(src, i + 1 + d) == Some(']') {
                return perr("External workbook references are not supported");
            }
            let (node, end) = parse_struct_ref(src, i, None)?;
            toks.push(Tok::SRef(node));
            i = end;
            continue;
        }
        if ch == '"' {
            let mut j = i + 1;
            let mut s = String::new();
            loop {
                if j >= n {
                    return perr("Unterminated string");
                }
                if src[j] == '"' {
                    if at(src, j + 1) == Some('"') {
                        s.push('"');
                        j += 2;
                        continue;
                    }
                    break;
                }
                s.push(src[j]);
                j += 1;
            }
            toks.push(Tok::Str(s));
            i = j + 1;
            continue;
        }
        if ch == '#' {
            let Some(e) = error_at(src, i) else { return perr("Bad error literal") };
            toks.push(Tok::Err(e));
            i += e.chars().count();
            continue;
        }
        if ch == '\'' {
            let mut j = i + 1;
            let mut s = String::new();
            loop {
                if j >= n {
                    return perr("Unterminated sheet name");
                }
                if src[j] == '\'' {
                    if at(src, j + 1) == Some('\'') {
                        s.push('\'');
                        j += 2;
                        continue;
                    }
                    break;
                }
                s.push(src[j]);
                j += 1;
            }
            if at(src, j + 1) != Some('!') {
                return perr("Expected ! after sheet name");
            }
            toks.push(Tok::Sheet(s));
            i = j + 2;
            continue;
        }
        if ch.is_ascii_digit() || ch == '.' {
            let decimal_first = {
                let d = digits_at(src, i);
                at(src, i + d) == Some('.') && digits_at(src, i + d + 1) > 0
            };
            if let Some(rr) = row_range_len(src, i) {
                if !decimal_first {
                    toks.push(Tok::RefStr(src[i..i + rr].iter().collect(), false));
                    i += rr;
                    continue;
                }
            }
            let Some(len) = number_len(src, i) else { return perr("Bad number") };
            let text: String = src[i..i + len].iter().collect();
            toks.push(Tok::Num(text.parse::<f64>().unwrap_or(f64::NAN)));
            i += len;
            continue;
        }
        if ch == '$' && digits_at(src, i + 1) > 0 {
            if let Some(rr) = row_range_len(src, i) {
                toks.push(Tok::RefStr(src[i..i + rr].iter().collect(), false));
                i += rr;
                continue;
            }
        }
        let wl = word_len(src, i);
        if wl > 0 {
            let word: String = src[i..i + wl].iter().collect();
            let j = i + wl;
            if at(src, j) == Some('!') {
                toks.push(Tok::Sheet(word));
                i = j + 1;
                continue;
            }
            if at(src, j) == Some('[') && !is_cell_word(&word) {
                let (node, end) = parse_struct_ref(src, j, Some(word))?;
                toks.push(Tok::SRef(node));
                i = end;
                continue;
            }
            if let Some(rl) = ref_match(src, i) {
                let r: String = src[i..i + rl].iter().collect();
                if parse_range(&r.replace('$', "")).is_some() && at(src, i + rl) != Some('(') {
                    let after = i + rl;
                    let spill = at(src, after) == Some('#')
                        && !r.contains(':')
                        && !["#N/A", "#REF!", "#NAME?", "#VALUE!", "#DIV/0!", "#NUM!", "#NULL!", "#SPILL!", "#CALC!"]
                            .iter()
                            .any(|e| {
                                e.chars()
                                    .enumerate()
                                    .all(|(k, ec)| at(src, after + k).is_some_and(|c| c.to_ascii_uppercase() == ec))
                            });
                    if spill {
                        toks.push(Tok::RefStr(r, true));
                        i = after + 1;
                    } else {
                        toks.push(Tok::RefStr(r, false));
                        i = after;
                    }
                    continue;
                }
            }
            let mut k = j;
            while at(src, k) == Some(' ') {
                k += 1;
            }
            if at(src, k) == Some('(') {
                let up = word.to_uppercase();
                let name = up
                    .strip_prefix("_XLFN._XLWS.")
                    .or_else(|| up.strip_prefix("_XLFN."))
                    .or_else(|| up.strip_prefix("_XLWS."))
                    .unwrap_or(&up)
                    .to_string();
                toks.push(Tok::Func(name));
                i = k + 1;
                continue;
            }
            let up = word.to_uppercase();
            if up == "TRUE" || up == "FALSE" {
                toks.push(Tok::Bool(up == "TRUE"));
                i = j;
                continue;
            }
            toks.push(Tok::Name(word));
            i = j;
            continue;
        }
        let two: String = src[i..(i + 2).min(n)].iter().collect();
        if let Some(op) = OPS2.iter().find(|o| **o == two) {
            toks.push(Tok::Op(op));
            i += 2;
            continue;
        }
        if let Some(op) = OPS1.iter().find(|o| o.starts_with(ch)) {
            toks.push(Tok::Op(op));
            i += 1;
            continue;
        }
        let t = match ch {
            '(' => Tok::LParen,
            ')' => Tok::RParen,
            ',' => Tok::Comma,
            ';' => Tok::Semi,
            '{' => Tok::LBrace,
            '}' => Tok::RBrace,
            '@' => {
                // implicit intersection: ignored (dynamic-array semantics)
                i += 1;
                continue;
            }
            _ => return perr(format!("Unexpected character {ch}")),
        };
        toks.push(t);
        i += 1;
    }
    toks.push(Tok::Eof);
    Ok(toks)
}

// ------------------------------------------------------------------------------------------------
// Structured references

fn read_bracket_name(src: &[char], mut i: usize) -> Result<(String, usize), ParseError> {
    let mut s = String::new();
    loop {
        let Some(ch) = at(src, i) else { return perr("Unterminated structured reference") };
        if ch == '\'' {
            let Some(next) = at(src, i + 1) else { return perr("Bad escape in structured reference") };
            s.push(next);
            i += 2;
            continue;
        }
        if ch == ']' {
            return Ok((s, i + 1));
        }
        if ch == '[' {
            return perr("Unexpected [ in structured reference");
        }
        s.push(ch);
        i += 1;
    }
}

fn sref_item(text: &str, out: &mut StructRef) -> Result<(), ParseError> {
    let t = text.trim();
    if t.starts_with('#') {
        let key = t.to_uppercase().split_whitespace().collect::<Vec<_>>().join(" ");
        let item = match key.as_str() {
            "#ALL" => "#All",
            "#DATA" => "#Data",
            "#HEADERS" => "#Headers",
            "#TOTALS" => "#Totals",
            "#THIS ROW" => "#This Row",
            _ => return perr(format!("Unknown table item {t}")),
        };
        out.items.push(item);
    } else {
        if out.c1.is_some() {
            return perr("Too many columns in structured reference");
        }
        out.c1 = Some(text.to_string());
    }
    Ok(())
}

fn parse_struct_ref(src: &[char], start: usize, table: Option<String>) -> Result<(StructRef, usize), ParseError> {
    let mut node = StructRef { table, items: Vec::new(), c1: None, c2: None };
    let mut i = start + 1;
    let ws = |i: &mut usize| {
        while at(src, *i) == Some(' ') {
            *i += 1;
        }
    };
    ws(&mut i);
    if at(src, i) == Some(']') {
        return Ok((node, i + 1));
    }
    if at(src, i) == Some('@') {
        node.items.push("#This Row");
        i += 1;
        ws(&mut i);
        if at(src, i) == Some(']') {
            return Ok((node, i + 1));
        }
        if at(src, i) == Some('[') {
            let (a, e) = read_bracket_name(src, i + 1)?;
            node.c1 = Some(a);
            i = e;
            ws(&mut i);
            if at(src, i) == Some(':') {
                i += 1;
                ws(&mut i);
                if at(src, i) != Some('[') {
                    return perr("Bad column range");
                }
                let (b, e) = read_bracket_name(src, i + 1)?;
                node.c2 = Some(b);
                i = e;
                ws(&mut i);
            }
            if at(src, i) != Some(']') {
                return perr("Expected ] in structured reference");
            }
            return Ok((node, i + 1));
        }
        let (a, e) = read_bracket_name(src, i)?;
        node.c1 = Some(a);
        return Ok((node, e));
    }
    if at(src, i) != Some('[') {
        let (a, e) = read_bracket_name(src, i)?;
        sref_item(&a, &mut node)?;
        return Ok((node, e));
    }
    loop {
        ws(&mut i);
        if at(src, i) != Some('[') {
            return perr("Expected [ in structured reference");
        }
        let (a, e) = read_bracket_name(src, i + 1)?;
        i = e;
        ws(&mut i);
        if at(src, i) == Some(':') {
            i += 1;
            ws(&mut i);
            if at(src, i) != Some('[') {
                return perr("Bad column range");
            }
            let (b, e) = read_bracket_name(src, i + 1)?;
            i = e;
            if node.c1.is_some() || a.trim().starts_with('#') {
                return perr("Bad column range");
            }
            node.c1 = Some(a);
            node.c2 = Some(b);
        } else {
            sref_item(&a, &mut node)?;
        }
        ws(&mut i);
        if at(src, i) == Some(',') {
            i += 1;
            continue;
        }
        if at(src, i) == Some(']') {
            i += 1;
            break;
        }
        return perr("Expected , or ] in structured reference");
    }
    let mut items: Vec<&str> = node.items.clone();
    items.sort_unstable();
    let key = items.join(",");
    if !["", "#All", "#Data", "#Headers", "#Totals", "#This Row", "#Data,#Headers", "#Data,#Totals"]
        .contains(&key.as_str())
    {
        return perr("Invalid combination of table items");
    }
    Ok((node, i))
}

// ------------------------------------------------------------------------------------------------
// References

fn make_ref(s: &str, sheet: Option<String>) -> Result<Ref, ParseError> {
    let Some(rng) = parse_range(&s.replace('$', "")) else { return perr(format!("Bad reference {s}")) };
    let parts: Vec<&str> = s.split(':').collect();
    let mut node = Ref {
        sheet,
        r1: i64::from(rng.r1),
        c1: i64::from(rng.c1),
        r2: i64::from(rng.r2),
        c2: i64::from(rng.c2),
        abs: [false; 4],
        kind: RefKind::Cell,
    };
    // [row absolute, column absolute] of one A1 part
    let abs_of = |p: &str| -> (bool, bool) {
        let b = p.as_bytes();
        let row_abs = b.windows(2).any(|w| w[0] == b'$' && w[1].is_ascii_digit());
        let col_abs = b.len() >= 2 && b[0] == b'$' && b[1].is_ascii_alphabetic();
        (row_abs, col_abs)
    };
    if parts.len() == 1 {
        let (r, c) = abs_of(parts[0]);
        node.abs = [r, c, r, c];
        return Ok(node);
    }
    let (p1, p2) = (parts[0], parts[1]);
    let bare1 = p1.strip_prefix('$').unwrap_or(p1);
    if !bare1.is_empty() && bare1.len() <= 3 && bare1.bytes().all(|b| b.is_ascii_alphabetic()) {
        node.kind = RefKind::Cols;
        let x = crate::refs::name_to_col(bare1).unwrap_or(0);
        let y = crate::refs::name_to_col(p2.strip_prefix('$').unwrap_or(p2)).unwrap_or(0);
        let (ax, ay) = (p1.starts_with('$'), p2.starts_with('$'));
        node.abs = if x <= y { [true, ax, true, ay] } else { [true, ay, true, ax] };
        return Ok(node);
    }
    if !bare1.is_empty() && bare1.bytes().all(|b| b.is_ascii_digit()) {
        node.kind = RefKind::Rows;
        let x: u64 = bare1.parse().unwrap_or(0);
        let y: u64 = p2.strip_prefix('$').unwrap_or(p2).parse().unwrap_or(0);
        let (ax, ay) = (p1.starts_with('$'), p2.starts_with('$'));
        node.abs = if x <= y { [ax, true, ay, true] } else { [ay, true, ax, true] };
        return Ok(node);
    }
    node.kind = RefKind::Range;
    let (a1, a2) = (abs_of(p1), abs_of(p2));
    let s1 = parse_addr(&p1.replace('$', "")).unwrap_or((0, 0));
    let s2 = parse_addr(&p2.replace('$', "")).unwrap_or((0, 0));
    let (r_top, r_bot) = if s1.0 <= s2.0 { (a1.0, a2.0) } else { (a2.0, a1.0) };
    let (c_l, c_r) = if s1.1 <= s2.1 { (a1.1, a2.1) } else { (a2.1, a1.1) };
    node.abs = [r_top, c_l, r_bot, c_r];
    Ok(node)
}

// ------------------------------------------------------------------------------------------------
// Parser

fn bin_bp(op: &str) -> Option<u8> {
    Some(match op {
        "=" | "<>" | "<" | ">" | "<=" | ">=" => 10,
        "&" => 20,
        "+" | "-" => 30,
        "*" | "/" => 40,
        "^" => 50,
        ":" => 90,
        _ => return None,
    })
}
const UNARY_BP: u8 = 60;
const PCT_BP: u8 = 70;

struct Parser {
    toks: Vec<Tok>,
    p: usize,
}

fn spill(r: Ref) -> Node {
    Node::Fn("ANCHORARRAY".into(), vec![Node::Ref(r)])
}

impl Parser {
    fn peek(&self) -> &Tok {
        &self.toks[self.p]
    }
    fn next(&mut self) -> Tok {
        let t = self.toks[self.p].clone();
        if self.p + 1 < self.toks.len() {
            self.p += 1;
        }
        t
    }

    fn expr(&mut self, min_bp: u8) -> Result<Node, ParseError> {
        let mut left = self.prefix()?;
        while let Tok::Op(op) = *self.peek() {
            if op == "%" {
                if PCT_BP < min_bp {
                    break;
                }
                self.next();
                left = Node::Pct(Box::new(left));
                continue;
            }
            let Some(bp) = bin_bp(op) else { break };
            if bp < min_bp {
                break;
            }
            self.next();
            // every binary operator is left-associative in Excel, `^` included
            let right = self.expr(bp + 1)?;
            left = Node::Bin(op, Box::new(left), Box::new(right));
        }
        Ok(left)
    }

    fn prefix(&mut self) -> Result<Node, ParseError> {
        match self.next() {
            Tok::Num(v) => Ok(Node::Num(v)),
            Tok::Str(s) => Ok(Node::Str(s)),
            Tok::Bool(b) => Ok(Node::Bool(b)),
            Tok::Err(e) => Ok(if e == "#REF!" { Node::RefErr(None) } else { Node::Err(e) }),
            Tok::RefStr(s, sp) => {
                let r = make_ref(&s, None)?;
                Ok(if sp { spill(r) } else { Node::Ref(r) })
            }
            Tok::SRef(n) => Ok(Node::SRef(n)),
            Tok::Sheet(sheet) => match self.next() {
                Tok::RefStr(s, sp) => {
                    let r = make_ref(&s, Some(sheet))?;
                    Ok(if sp { spill(r) } else { Node::Ref(r) })
                }
                Tok::Err("#REF!") => Ok(Node::RefErr(Some(sheet))),
                Tok::Name(n) => Ok(Node::Name(n, Some(sheet))),
                _ => perr("Bad sheet reference"),
            },
            Tok::Name(n) => Ok(Node::Name(n, None)),
            Tok::Func(name) => {
                let mut args = Vec::new();
                if *self.peek() == Tok::RParen {
                    self.next();
                    return Ok(Node::Fn(name, args));
                }
                loop {
                    if matches!(self.peek(), Tok::Comma | Tok::RParen) {
                        args.push(Node::Missing);
                    } else {
                        args.push(self.expr(0)?);
                    }
                    match self.next() {
                        Tok::RParen => break,
                        Tok::Comma => {}
                        _ => return perr("Expected , or )"),
                    }
                }
                Ok(Node::Fn(name, args))
            }
            Tok::LParen => {
                let e = self.expr(0)?;
                if self.next() != Tok::RParen {
                    return perr("Expected )");
                }
                Ok(Node::Paren(Box::new(e)))
            }
            Tok::LBrace => {
                let mut rows: Vec<Vec<Node>> = vec![Vec::new()];
                loop {
                    let mut neg = false;
                    let mut k = self.next();
                    if let Tok::Op(o @ ("-" | "+")) = k {
                        neg = o == "-";
                        k = self.next();
                    }
                    let node = match k {
                        Tok::Num(v) => Node::Num(if neg { -v } else { v }),
                        Tok::Str(s) if !neg => Node::Str(s),
                        Tok::Bool(b) if !neg => Node::Bool(b),
                        Tok::Err(e) if !neg => Node::Err(e),
                        _ => return perr("Bad array constant"),
                    };
                    if let Some(r) = rows.last_mut() {
                        r.push(node);
                    }
                    match self.next() {
                        Tok::RBrace => break,
                        Tok::Comma => {}
                        Tok::Semi => rows.push(Vec::new()),
                        _ => return perr("Bad array constant"),
                    }
                }
                let w = rows[0].len();
                if !rows.iter().all(|r| r.len() == w) {
                    return perr("Array rows must be equal length");
                }
                Ok(Node::Arr(rows))
            }
            Tok::Op(o @ ("-" | "+")) => Ok(Node::Un(o, Box::new(self.expr(UNARY_BP)?))),
            Tok::Op(o) => perr(format!("Unexpected operator {o}")),
            Tok::Eof => perr("Unexpected end of formula"),
            _ => perr("Unexpected token"),
        }
    }
}

/// Parses a formula, with or without its leading `=`.
///
/// # Errors
/// A [`ParseError`] describing the first problem.
pub fn parse(src: &str) -> Result<Node, ParseError> {
    let body = src.strip_prefix('=').unwrap_or(src);
    let chars: Vec<char> = body.chars().collect();
    let mut p = Parser { toks: tokenize(&chars)?, p: 0 };
    let ast = p.expr(0)?;
    if *p.peek() != Tok::Eof {
        return perr("Unexpected trailing input");
    }
    Ok(ast)
}

// ------------------------------------------------------------------------------------------------
// Printer

/// A number as a formula writes it (v0 `numToString`: 15 significant digits, `E` notation outside
/// 1e-9..1e15).
pub fn num_to_string(n: f64) -> String {
    // Fast path: inside 1e-9..1e15, a number whose shortest round-trip form has at most 15 significant digits
    // is unchanged by rounding to 15 digits, and v0 writes exactly those digits in plain notation (which is
    // what `Display` prints).
    if (1e-9..1e15).contains(&n.abs()) {
        let s = n.to_string();
        let sig = s.bytes().filter(u8::is_ascii_digit).skip_while(|&b| b == b'0').count();
        if sig <= 15 {
            return s;
        }
    }
    num_to_string_full(n)
}

/// [`num_to_string`] without the fast path.
fn num_to_string_full(n: f64) -> String {
    use numfmt::jsnum::{round15, to_exponential};
    if !n.is_finite() {
        return "#NUM!".into();
    }
    if n == 0.0 {
        return "0".into();
    }
    let r = round15(n);
    let ex = to_exponential(r, 14);
    let (mant, exp) = ex.split_once('e').unwrap_or((&ex, "+0"));
    let neg = mant.starts_with('-');
    let mant = mant.trim_start_matches('-');
    let (d0, frac) = mant.split_once('.').unwrap_or((mant, ""));
    let e: i32 = exp.parse().unwrap_or(0);
    let sign = if neg { "-" } else { "" };
    let abs = r.abs();
    if !(1e-9..1e15).contains(&abs) {
        let f = frac.trim_end_matches('0');
        let es = if e < 0 { format!("-{:02}", -e) } else { format!("+{e:02}") };
        return format!("{sign}{d0}{}E{es}", if f.is_empty() { String::new() } else { format!(".{f}") });
    }
    let digits = format!("{d0}{frac}");
    let digits = digits.trim_end_matches('0');
    let digits = if digits.is_empty() { "0" } else { digits };
    let s = if e >= 0 {
        let e = usize::try_from(e).unwrap_or(0);
        if digits.len() <= e + 1 {
            format!("{digits}{}", "0".repeat(e + 1 - digits.len()))
        } else {
            format!("{}.{}", &digits[..=e], &digits[e + 1..])
        }
    } else {
        format!("0.{}{digits}", "0".repeat(usize::try_from(-e - 1).unwrap_or(0)))
    };
    format!("{sign}{s}")
}

/// A reference as written (v0 `refToString`).
pub fn ref_to_string(n: &Ref) -> String {
    let sh = n.sheet.as_deref().map(|s| format!("{}!", quote_sheet_name(s))).unwrap_or_default();
    let d = |b: bool| if b { "$" } else { "" };
    let col = |c: i64| col_to_name(u32::try_from(c).unwrap_or(0));
    match n.kind {
        RefKind::Cols => format!("{sh}{}{}:{}{}", d(n.abs[1]), col(n.c1), d(n.abs[3]), col(n.c2)),
        RefKind::Rows => format!("{sh}{}{}:{}{}", d(n.abs[0]), n.r1 + 1, d(n.abs[2]), n.r2 + 1),
        RefKind::Cell => format!("{sh}{}{}{}{}", d(n.abs[1]), col(n.c1), d(n.abs[0]), n.r1 + 1),
        RefKind::Range => format!(
            "{sh}{}{}{}{}:{}{}{}{}",
            d(n.abs[1]),
            col(n.c1),
            d(n.abs[0]),
            n.r1 + 1,
            d(n.abs[3]),
            col(n.c2),
            d(n.abs[2]),
            n.r2 + 1
        ),
    }
}

fn sref_esc(name: &str) -> String {
    let mut s = String::new();
    for c in name.chars() {
        if matches!(c, '\'' | '[' | ']' | '#') {
            s.push('\'');
        }
        s.push(c);
    }
    s
}

fn sref_special(s: &str) -> bool {
    s.chars().any(|c| c.is_whitespace() || ",:.[]#'\"{}$^&*+=-<>/!%()@;|~`?\\".contains(c))
}

/// A structured reference as written (v0 `srefToString`, display form).
pub fn sref_to_string(n: &StructRef) -> String {
    let t = n.table.as_deref().unwrap_or("");
    let items = &n.items;
    let this_row = items.len() == 1 && items[0] == "#This Row";
    let col_part = |inner: Option<bool>| -> String {
        // inner: Some(true) plain, None after '@'
        let Some(c1) = &n.c1 else { return String::new() };
        if let Some(c2) = &n.c2 {
            return format!("[{}]:[{}]", sref_esc(c1), sref_esc(c2));
        }
        let special = match inner {
            None => sref_special(c1),
            _ => sref_special(&c1.replace(' ', "")) || c1.starts_with(' ') || c1.ends_with(' '),
        };
        let bare_ok = inner != Some(false) && !special && !c1.is_empty();
        if bare_ok {
            sref_esc(c1)
        } else {
            format!("[{}]", sref_esc(c1))
        }
    };
    if this_row {
        if n.c1.is_none() {
            return format!("{t}[@]");
        }
        return format!("{t}[@{}]", col_part(None));
    }
    if items.is_empty() {
        if n.c1.is_none() {
            return format!("{t}[]");
        }
        if n.c2.is_none() {
            return format!("{t}[{}]", col_part(Some(true)));
        }
        return format!("{t}[{}]", col_part(Some(false)));
    }
    if n.c1.is_none() {
        if items.len() == 1 {
            return format!("{t}[{}]", items[0]);
        }
        return format!("{t}[{}]", items.iter().map(|x| format!("[{x}]")).collect::<Vec<_>>().join(","));
    }
    format!("{t}[{},{}]", items.iter().map(|x| format!("[{x}]")).collect::<Vec<_>>().join(","), col_part(Some(false)))
}

impl fmt::Display for Node {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Num(v) => f.write_str(&num_to_string(*v)),
            Self::Str(s) => write!(f, "\"{}\"", s.replace('"', "\"\"")),
            Self::Bool(b) => f.write_str(if *b { "TRUE" } else { "FALSE" }),
            Self::Err(e) => f.write_str(e),
            Self::Missing => Ok(()),
            Self::SRef(s) => f.write_str(&sref_to_string(s)),
            Self::Ref(r) => f.write_str(&ref_to_string(r)),
            Self::RefErr(sheet) => {
                write!(f, "{}#REF!", sheet.as_deref().map(|s| format!("{}!", quote_sheet_name(s))).unwrap_or_default())
            }
            Self::Name(n, sheet) => {
                write!(f, "{}{n}", sheet.as_deref().map(|s| format!("{}!", quote_sheet_name(s))).unwrap_or_default())
            }
            Self::Fn(name, args) => {
                if name == "ANCHORARRAY" && args.len() == 1 {
                    if let Node::Ref(r) = &args[0] {
                        if r.kind == RefKind::Cell {
                            return write!(f, "{}#", ref_to_string(r));
                        }
                    }
                }
                write!(f, "{name}(")?;
                for (k, a) in args.iter().enumerate() {
                    if k > 0 {
                        f.write_str(",")?;
                    }
                    write!(f, "{a}")?;
                }
                f.write_str(")")
            }
            Self::Bin(op, a, b) => write!(f, "{a}{op}{b}"),
            Self::Un(op, a) => write!(f, "{op}{a}"),
            Self::Pct(a) => write!(f, "{a}%"),
            Self::Paren(a) => write!(f, "({a})"),
            Self::Arr(rows) => {
                f.write_str("{")?;
                for (i, r) in rows.iter().enumerate() {
                    if i > 0 {
                        f.write_str(";")?;
                    }
                    for (k, x) in r.iter().enumerate() {
                        if k > 0 {
                            f.write_str(",")?;
                        }
                        write!(f, "{x}")?;
                    }
                }
                f.write_str("}")
            }
        }
    }
}

// ------------------------------------------------------------------------------------------------
// Transforms

impl Node {
    /// A copy with every child mapped bottom-up by `f` (which returns a replacement, or `None` to keep the
    /// node and recurse into it).
    #[must_use]
    pub fn map(&self, f: &dyn Fn(&Node) -> Option<Node>) -> Node {
        if let Some(r) = f(self) {
            return r;
        }
        match self {
            Self::Fn(n, args) => Self::Fn(n.clone(), args.iter().map(|a| a.map(f)).collect()),
            Self::Bin(op, a, b) => Self::Bin(op, Box::new(a.map(f)), Box::new(b.map(f))),
            Self::Un(op, a) => Self::Un(op, Box::new(a.map(f))),
            Self::Pct(a) => Self::Pct(Box::new(a.map(f))),
            Self::Paren(a) => Self::Paren(Box::new(a.map(f))),
            Self::Arr(rows) => Self::Arr(rows.iter().map(|r| r.iter().map(|x| x.map(f)).collect()).collect()),
            other => other.clone(),
        }
    }

    /// Shifts relative references by (`dr`, `dc`), as copying a formula does; references pushed off the
    /// sheet become `#REF!` (v0 `translate`).
    #[must_use]
    pub fn translate(&self, dr: i64, dc: i64) -> Node {
        self.map(&|n| {
            let Node::Ref(r) = n else { return None };
            let mut m = r.clone();
            if r.kind != RefKind::Cols {
                if !r.abs[0] {
                    m.r1 += dr;
                }
                if !r.abs[2] {
                    m.r2 += dr;
                }
            }
            if r.kind != RefKind::Rows {
                if !r.abs[1] {
                    m.c1 += dc;
                }
                if !r.abs[3] {
                    m.c2 += dc;
                }
            }
            let (mr, mc) = (i64::from(MAX_ROWS), i64::from(MAX_COLS));
            if m.r1 < 0 || m.c1 < 0 || m.r2 >= mr || m.c2 >= mc || m.r2 < 0 || m.c2 < 0 {
                return Some(Node::RefErr(r.sheet.clone()));
            }
            if m.r1 > m.r2 {
                std::mem::swap(&mut m.r1, &mut m.r2);
            }
            if m.c1 > m.c2 {
                std::mem::swap(&mut m.c1, &mut m.c2);
            }
            Some(Node::Ref(m))
        })
    }

    /// The node in the v0 parser's JSON shape (for differential testing).
    pub fn to_v0_json(&self) -> serde_json::Value {
        use serde_json::json;
        match self {
            Self::Num(v) => json!({ "t": "num", "v": v }),
            Self::Str(s) => json!({ "t": "str", "v": s }),
            Self::Bool(b) => json!({ "t": "bool", "v": b }),
            Self::Err(e) => json!({ "t": "err", "v": e }),
            Self::Missing => json!({ "t": "missing" }),
            Self::Ref(r) => json!({
                "t": "ref", "sheet": r.sheet, "r1": r.r1, "c1": r.c1, "r2": r.r2, "c2": r.c2, "a": r.abs,
                "kind": match r.kind { RefKind::Cell => "cell", RefKind::Range => "range", RefKind::Cols => "cols", RefKind::Rows => "rows" },
            }),
            Self::RefErr(s) => json!({ "t": "referr", "sheet": s }),
            Self::Name(n, s) => json!({ "t": "name", "name": n, "sheet": s }),
            Self::Fn(n, args) => {
                json!({ "t": "fn", "name": n, "args": args.iter().map(Node::to_v0_json).collect::<Vec<_>>() })
            }
            Self::Bin(op, a, b) => json!({ "t": "bin", "op": op, "a": a.to_v0_json(), "b": b.to_v0_json() }),
            Self::Un(op, a) => json!({ "t": "un", "op": op, "a": a.to_v0_json() }),
            Self::Pct(a) => json!({ "t": "pct", "a": a.to_v0_json() }),
            Self::Paren(a) => json!({ "t": "paren", "a": a.to_v0_json() }),
            Self::Arr(rows) => {
                json!({ "t": "arr", "rows": rows.iter().map(|r| r.iter().map(Node::to_v0_json).collect::<Vec<_>>()).collect::<Vec<_>>() })
            }
            Self::SRef(s) => json!({ "t": "sref", "table": s.table, "items": s.items, "c1": s.c1, "c2": s.c2 }),
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn number_text_fast_path_matches_the_full_rule() {
        let mut x: u64 = 0x9E37_79B9_7F4A_7C15;
        let mut next = || {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            x
        };
        for k in 0..400_000u32 {
            let r = next();
            #[allow(clippy::cast_precision_loss, clippy::cast_possible_wrap)]
            let v = match k % 4 {
                0 => f64::from_bits(r),
                1 => (r % 10_000_000_000) as f64 / 100.0,
                2 => (r >> 11) as f64 * 1e-6 * if r & 1 == 0 { 1.0 } else { -1.0 },
                _ => (r % 2_000_000) as f64 / 1000.0 - 1000.0,
            };
            if v.is_finite() {
                assert_eq!(num_to_string(v), num_to_string_full(v), "{v:e}");
            }
        }
        for v in [0.1 + 0.2, 1e15 - 1.0, 999_999_999_999_999.9, 1e-9, 1.234_567_890_123_45e-9, -7585.12, 100.0, 0.5] {
            assert_eq!(num_to_string(v), num_to_string_full(v), "{v:e}");
        }
    }

    use super::*;

    fn rt(s: &str) -> String {
        parse(s).map_or_else(|e| format!("ERR {e}"), |n| n.to_string())
    }

    #[test]
    fn round_trips() {
        for (src, out) in [
            ("=1+2*3", "1+2*3"),
            ("=SUM(A1:B2, $C$3)", "SUM(A1:B2,$C$3)"),
            ("=-2^2", "-2^2"),
            ("=A1%", "A1%"),
            ("='My Sheet'!A1+Sheet2!B$2", "'My Sheet'!A1+Sheet2!B$2"),
            ("=IF(A1,,\"x\"\"y\")", "IF(A1,,\"x\"\"y\")"),
            ("={1,2;-3,\"a\"}", "{1,2;-3,\"a\"}"),
            ("=A:C", "A:C"),
            ("=$1:3", "$1:3"),
            ("=_xlfn.XLOOKUP(1,A:A,B:B)", "XLOOKUP(1,A:A,B:B)"),
            ("=A1#", "A1#"),
            ("=Table1[[#This Row],[Price]]", "Table1[@Price]"),
            ("=T[@[Unit Price]]*2", "T[@[Unit Price]]*2"),
            ("=1E+20+0.000000000123", "1E+20+1.23E-10"),
            ("=#N/A", "#N/A"),
            ("=Sheet1!#REF!", "Sheet1!#REF!"),
            ("=myName*2", "myName*2"),
            ("=2^3^2", "2^3^2"),
        ] {
            assert_eq!(rt(src), out, "{src}");
        }
        // left-associative ^
        let Node::Bin("^", a, _) = parse("2^3^2").unwrap() else { panic!() };
        assert!(matches!(*a, Node::Bin("^", _, _)));
    }

    #[test]
    fn errors() {
        for s in ["=1+", "=SUM(1", "=\"abc", "=[1]Sheet1!A1", "={1,A1}", "={1;2,3}", "=#FOO", "=A1 B1"] {
            assert!(parse(s).is_err(), "{s}");
        }
    }

    #[test]
    fn translate_shifts_relative_refs() {
        let n = parse("A1+$B$2+C$3:$D4").unwrap().translate(2, 1);
        assert_eq!(n.to_string(), "B3+$B$2+D$3:$D6");
        assert_eq!(parse("A1").unwrap().translate(-1, 0).to_string(), "#REF!");
    }
}
