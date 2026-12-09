// SPDX-License-Identifier: MIT OR Apache-2.0
//! CSV/TSV/text import (M1 for data tables; the full import/export with encodings arrives in M8).
//!
//! [`import_csv`] streams a delimited text file of any size into a [`model::colstore`] table using every
//! core. It gives exactly the cells the v0 data-table importer gives (legacy/js/big/worker.js
//! `opImportCSV`): the same record scanner (RFC 4180 with the v0 rules for malformed quotes), the same
//! delimiter and header detection, and the same typing (numbers, dates, booleans, errors and text via
//! [`numfmt::parse_input`]). One deliberate fix: a header whose first cell is blank (an unnamed index
//! column, as data tools write) is still a header; the v0 importer has the same fix.
//!
//! **Parallelism.** The file is cut into pieces. Each piece guesses where its first record starts (just
//! after the first line break) and is parsed independently, continuing past its end to finish its last
//! record. The guesses are then checked in order: piece `k` is right exactly when it starts where piece
//! `k-1` actually stopped. A wrong guess (a line break inside a quoted field) re-parses that piece from the
//! true position, so the result is identical to a sequential parse.

// Byte-level scanning uses short index names (i, j, k, n, s, e, q) by convention, as in the v0 source.
#![allow(clippy::many_single_char_names)]

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss, clippy::cast_precision_loss, clippy::cast_possible_wrap, clippy::too_many_lines, clippy::float_cmp, clippy::missing_panics_doc, clippy::question_mark)]
pub mod export;
#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss, clippy::cast_precision_loss, clippy::cast_possible_wrap, clippy::too_many_lines, clippy::float_cmp, clippy::missing_panics_doc, clippy::question_mark)]
pub mod text;

use std::borrow::Cow;
use std::fs::File;
use std::io;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use memchr::{memchr, memchr2, memchr3};
use model::colstore::{
    BlockMeta, Cell, ColBuilder, ColumnMeta, SegmentWriter, SourceInfo, TableMeta, BLOCK_ROWS, FORMAT, T_BLANK, T_BOOL,
    T_ERR, T_NUM, T_TEXT, VERSION,
};
use numfmt::input::{js_trim, parse_input, Input};
use rayon::prelude::*;
use rustc_hash::FxHashMap;

/// Import settings.
#[derive(Debug, Clone)]
pub struct ImportOptions {
    /// Table name.
    pub name: String,
    /// Field delimiter; detected when `None`.
    pub delimiter: Option<u8>,
    /// Whether the first record is a header; detected when `None`.
    pub header: Option<bool>,
    /// The local year, for dates written without one.
    pub current_year: i32,
    /// Bytes per parallel piece.
    pub piece_bytes: u64,
}

impl ImportOptions {
    /// Defaults: detect delimiter and header, 16 MB pieces.
    pub fn new(name: impl Into<String>, current_year: i32) -> Self {
        Self { name: name.into(), delimiter: None, header: None, current_year, piece_bytes: 16 << 20 }
    }
}

/// Import progress.
#[derive(Debug, Clone, Copy, Default)]
pub struct Progress {
    /// Bytes parsed so far.
    pub bytes: u64,
    /// File size.
    pub total: u64,
    /// Rows parsed so far.
    pub rows: u64,
}

/// The crate's version, as built.
#[must_use]
pub const fn version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

// ------------------------------------------------------------------------------------------------
// Record scanner (port of the v0 Scanner)

const FIRST_CHUNK: usize = 8 << 20; // v0 reads 8 MB chunks; detection looks at the first one
const DELIMS: [u8; 4] = *b",;\t|";

#[derive(Debug, Clone, Copy, Default)]
struct Field {
    s: usize,
    e: usize,
    /// 1 = quoted, 2 = has doubled quotes, 4 = text after the closing quote
    fl: u8,
    /// position of the closing quote
    q: usize,
}

struct Scanner {
    d: u8,
    fields: Vec<Field>,
}

impl Scanner {
    fn new(d: u8) -> Self {
        Self { d, fields: Vec::with_capacity(64) }
    }

    /// Scans one record starting at `i` (< `b.len()`) into `self.fields`. Returns the offset after it, or
    /// `None` if the record continues past the end of `b` and `eof` is false.
    fn next_record(&mut self, b: &[u8], mut i: usize, eof: bool) -> Option<usize> {
        let n = b.len();
        let d = self.d;
        self.fields.clear();
        loop {
            let (s, mut e, mut fl, q);
            if b[i] == b'"' {
                fl = 1;
                s = i + 1;
                let mut j = s;
                loop {
                    if let Some(off) = memchr(b'"', &b[j..]) {
                        let k = j + off;
                        if k + 1 < n && b[k + 1] == b'"' {
                            fl |= 2;
                            j = k + 2;
                            continue;
                        }
                        if k + 1 >= n && !eof {
                            return None;
                        }
                        e = k;
                        q = k;
                        i = k + 1;
                    } else {
                        if !eof {
                            return None;
                        }
                        // unterminated quote at the end of the file: take the rest
                        e = n;
                        i = n;
                        q = n;
                    }
                    break;
                }
                i += memchr3(d, b'\n', b'\r', &b[i..]).unwrap_or(n - i);
                if i > q + 1 {
                    fl |= 4; // text after the closing quote
                    e = i;
                }
            } else {
                s = i;
                i += memchr3(d, b'\n', b'\r', &b[i..]).unwrap_or(n - i);
                e = i;
                fl = 0;
                q = 0;
            }
            if i >= n && !eof {
                return None;
            }
            self.fields.push(Field { s, e, fl, q });
            if i >= n {
                return Some(n);
            }
            let c = b[i];
            if c == d {
                i += 1;
                if i >= n {
                    if !eof {
                        return None;
                    }
                    self.fields.push(Field { s: i, e: i, fl: 0, q: 0 });
                    return Some(n);
                }
                continue;
            }
            if c == b'\r' {
                if i + 1 < n {
                    i += if b[i + 1] == b'\n' { 2 } else { 1 };
                } else if !eof {
                    return None;
                } else {
                    i += 1;
                }
            } else {
                i += 1;
            }
            return Some(i);
        }
    }
}

/// A field as text, with doubled quotes unescaped (v0 `fieldStr`).
fn field_str<'a>(b: &'a [u8], f: &Field) -> Cow<'a, str> {
    let e = if f.fl & 4 != 0 { f.q } else { f.e };
    let mut s = String::from_utf8_lossy(&b[f.s..e]);
    if f.fl & 2 != 0 {
        s = Cow::Owned(s.replace("\"\"", "\""));
    }
    if f.fl & 4 != 0 {
        let mut o = s.into_owned();
        o.push_str(&String::from_utf8_lossy(&b[f.q + 1..f.e]));
        s = Cow::Owned(o);
    }
    s
}

/// v0 `detectDelimiter`: the candidate whose count is most consistent across the first 30 lines.
fn detect_delimiter(b: &[u8], s: usize, e: usize) -> u8 {
    let mut lines: Vec<[u32; 4]> = Vec::new();
    let mut cur = [0u32; 4];
    let mut in_q = false;
    let mut i = s;
    while i < e && lines.len() < 30 {
        let ch = b[i];
        if ch == b'"' {
            in_q = !in_q;
        } else if !in_q && (ch == b'\n' || ch == b'\r') {
            if ch == b'\r' && b.get(i + 1) == Some(&b'\n') {
                i += 1;
            }
            lines.push(cur);
            cur = [0; 4];
        } else if !in_q {
            if let Some(k) = DELIMS.iter().position(|&x| x == ch) {
                cur[k] += 1;
            }
        }
        i += 1;
    }
    if lines.len() < 30 {
        lines.push(cur);
    }
    let (mut best, mut best_score) = (b',', 0u64);
    for d in 0..4 {
        let first = lines[0][d];
        if first == 0 {
            continue;
        }
        let consistent = lines.iter().filter(|l| l[d] == first).count() as u64;
        let score = consistent * 1000 + u64::from(first.min(999));
        if score > best_score {
            best_score = score;
            best = DELIMS[d];
        }
    }
    best
}

// ------------------------------------------------------------------------------------------------
// Typing (port of v0 typeField)

const POW10: [f64; 16] = [1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15];

/// What a field becomes; `fmt` is the number format the input implies.
enum Typed {
    Cell(Cell),
    Num(f64, Cow<'static, str>),
}

#[derive(Clone)]
enum Memo {
    Num(f64, Option<Cow<'static, str>>),
    Text(String),
    Bool(bool),
    Err(u8),
}

struct Typer {
    year: i32,
    memo: FxHashMap<String, Memo>,
}

impl Typer {
    fn new(year: i32) -> Self {
        Self { year, memo: FxHashMap::default() }
    }

    fn type_field(&mut self, b: &[u8], f: &Field, col: &mut ColBuilder) -> Typed {
        let (s, e, fl) = (f.s, f.e, f.fl);
        if s == e && fl & 4 == 0 {
            return Typed::Cell(Cell::Blank);
        }
        if fl == 0 {
            if let Some(v) = fast_number(&b[s..e]) {
                return Typed::Cell(Cell::Num(v));
            }
            if let Some(v) = fast_iso_date(&b[s..e]) {
                return Typed::Num(v, Cow::Borrowed("m/d/yyyy"));
            }
            // anything parse_input could turn into a non-text value contains a digit or is
            // TRUE/FALSE/#ERR/'... (the v0 shortcut, kept byte for byte)
            let c0 = b[s];
            let need = matches!(c0, b'\'' | b'#' | b' ' | b'\t')
                || b[e - 1] == b' '
                || (matches!(c0 | 32, b't' | b'f') && e - s <= 5)
                || b[s..e].iter().any(u8::is_ascii_digit);
            if !need {
                return Typed::Cell(Cell::Text(col.dict.intern(&b[s..e])));
            }
        }
        let str = if fl <= 1 { String::from_utf8_lossy(&b[s..e]) } else { field_str(b, f) };
        if str.is_empty() {
            return Typed::Cell(Cell::Blank);
        }
        let memo = if let Some(m) = self.memo.get(str.as_ref()) {
            m.clone()
        } else {
            let m = match parse_input(&str, self.year) {
                Input::Number(v, fmt) => Memo::Num(v, fmt),
                Input::Bool(v) => Memo::Bool(v),
                Input::Error(i) => Memo::Err(i),
                Input::Text { value, .. } => Memo::Text(value.to_string()),
                Input::Formula(_) | Input::Empty => Memo::Text(str.to_string()),
            };
            if self.memo.len() > 50_000 {
                self.memo.clear();
            }
            self.memo.insert(str.to_string(), m.clone());
            m
        };
        match memo {
            Memo::Num(v, Some(fmt)) => Typed::Num(v, fmt),
            Memo::Num(v, None) => Typed::Cell(Cell::Num(v)),
            Memo::Bool(v) => Typed::Cell(Cell::Bool(v)),
            Memo::Err(i) => Typed::Cell(Cell::Err(i)),
            Memo::Text(t) => Typed::Cell(Cell::Text(col.dict.intern(t.as_bytes()))),
        }
    }
}

/// `-?\d+(\.\d*)?` with at most 15 digits, computed as v0 does (exact: correctly rounded). -0 becomes 0.
fn fast_number(b: &[u8]) -> Option<f64> {
    let (neg, digits) = match b.first() {
        Some(b'-') => (true, &b[1..]),
        _ => (false, b),
    };
    if digits.is_empty() {
        return None;
    }
    let (mut mant, mut nd, mut dot) = (0f64, 0usize, None);
    for (k, &c) in digits.iter().enumerate() {
        if c.is_ascii_digit() {
            mant = mant * 10.0 + f64::from(c - b'0');
            nd += 1;
        } else if c == b'.' && dot.is_none() {
            dot = Some(k);
        } else {
            return None;
        }
    }
    if nd == 0 || nd > 15 {
        return None;
    }
    let fd = dot.map_or(0, |d| digits.len() - d - 1);
    let mut v = if fd > 0 { mant / POW10[fd] } else { mant };
    if neg {
        v = -v;
    }
    Some(if v == 0.0 { 0.0 } else { v })
}

/// `yyyy-mm-dd` (exactly 10 bytes), as v0's fast path; equal to what `parse_input` gives.
fn fast_iso_date(b: &[u8]) -> Option<f64> {
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let (mut y, mut mo, mut d) = (0i32, 0u32, 0u32);
    for (q, &c) in b.iter().enumerate() {
        if q == 4 || q == 7 {
            continue;
        }
        if !c.is_ascii_digit() {
            return None;
        }
        let x = c - b'0';
        if q < 4 {
            y = y * 10 + i32::from(x);
        } else if q < 7 {
            mo = mo * 10 + u32::from(x);
        } else {
            d = d * 10 + u32::from(x);
        }
    }
    if (1..=12).contains(&mo) && d >= 1 && (1900..=9999).contains(&y) && d <= numfmt::dates::days_in_month(y, mo) {
        Some(numfmt::dates::date_to_serial(y, mo, d))
    } else {
        None
    }
}

fn tag_of(c: &Cell) -> u8 {
    match c {
        Cell::Blank => T_BLANK,
        Cell::Num(_) => T_NUM,
        Cell::Text(_) => T_TEXT,
        Cell::Bool(_) => T_BOOL,
        Cell::Err(_) => T_ERR,
    }
}

// ------------------------------------------------------------------------------------------------
// Pieces

/// Per-column format statistics: format -> (count, first row it appeared on, piece-local).
type FmtCounts = FxHashMap<Cow<'static, str>, (u64, u64)>;

struct PieceResult {
    /// Where parsing started and stopped (absolute offsets).
    start: u64,
    end: u64,
    rows: u64,
    blocks: Vec<BlockMeta>,
    masks: Vec<u8>,
    fmts: Vec<FmtCounts>,
    nums: Vec<u64>,
}

struct Ctx<'a> {
    file: &'a File,
    dir: &'a Path,
    total: u64,
    delim: u8,
    year: i32,
    cancel: &'a AtomicBool,
    bytes_done: &'a AtomicU64,
    rows_done: &'a AtomicU64,
}

fn read_at(f: &File, buf: &mut [u8], off: u64) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::FileExt;
        f.read_exact_at(buf, off)
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileExt;
        let mut done = 0;
        while done < buf.len() {
            let n = f.seek_read(&mut buf[done..], off + done as u64)?;
            if n == 0 {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
            done += n;
        }
        Ok(())
    }
}

fn to_usize(x: u64) -> usize {
    usize::try_from(x).expect("offset fits in memory")
}

/// The first record boundary at or after `p`, assuming `p` is not inside a quoted field: just after the
/// first line break (`\n`, `\r\n` or a lone `\r`) that ends at or after `p`.
fn guess_boundary(f: &File, p: u64, total: u64) -> io::Result<u64> {
    let mut off = p - 1;
    let mut buf = vec![0u8; 1 << 16];
    while off < total {
        let n = to_usize((total - off).min(buf.len() as u64));
        read_at(f, &mut buf[..n], off)?;
        if let Some(k) = memchr2(b'\n', b'\r', &buf[..n]) {
            let x = off + k as u64;
            if buf[k] == b'\r' {
                let next = if k + 1 < n {
                    Some(buf[k + 1])
                } else if x + 1 < total {
                    let mut one = [0u8; 1];
                    read_at(f, &mut one, x + 1)?;
                    Some(one[0])
                } else {
                    None
                };
                return Ok(if next == Some(b'\n') { x + 2 } else { x + 1 });
            }
            return Ok(x + 1);
        }
        off += n as u64;
    }
    Ok(total)
}

/// Parses the records that start in `[start, limit)` into segment file `idx`.
fn parse_piece(ctx: &Ctx, idx: u32, start: u64, limit: u64, skip_first: bool) -> io::Result<PieceResult> {
    let mut seg = SegmentWriter::create(ctx.dir, idx)?;
    let mut res = PieceResult {
        start,
        end: start,
        rows: 0,
        blocks: Vec::new(),
        masks: Vec::new(),
        fmts: Vec::new(),
        nums: Vec::new(),
    };
    if start >= limit || start >= ctx.total {
        seg.finish()?;
        return Ok(res);
    }
    let mut buf_off = start;
    let first_len = (limit + (256 << 10)).min(ctx.total) - start;
    let mut buf = vec![0u8; to_usize(first_len)];
    read_at(ctx.file, &mut buf, start)?;
    let mut scanner = Scanner::new(ctx.delim);
    let mut typer = Typer::new(ctx.year);
    let mut cols: Vec<ColBuilder> = Vec::new();
    let (mut block_rows, mut i, mut skip, mut reported) = (0usize, 0usize, skip_first, start);
    loop {
        let abs = buf_off + i as u64;
        if abs >= limit || abs >= ctx.total {
            break;
        }
        let eof = buf_off + buf.len() as u64 >= ctx.total;
        let Some(next) = (if i < buf.len() { scanner.next_record(&buf, i, eof) } else { None }) else {
            // the record runs past the buffer: drop what's done and read more
            buf.drain(..i);
            buf_off += i as u64;
            i = 0;
            let more = ((buf.len() as u64).max(1 << 20)).min(ctx.total - (buf_off + buf.len() as u64));
            let old = buf.len();
            buf.resize(old + to_usize(more), 0);
            read_at(ctx.file, &mut buf[old..], buf_off + old as u64)?;
            continue;
        };
        if skip {
            skip = false;
            i = next;
            continue;
        }
        let nf = scanner.fields.len();
        while cols.len() < nf {
            let mut c = ColBuilder::default();
            c.cells.resize(block_rows, Cell::Blank);
            cols.push(c);
            res.masks.push(0);
            res.fmts.push(FmtCounts::default());
            res.nums.push(0);
        }
        for (k, col) in cols.iter_mut().enumerate() {
            let cell = if k < nf {
                match typer.type_field(&buf, &scanner.fields[k], col) {
                    Typed::Cell(c) => c,
                    Typed::Num(v, fmt) => {
                        let e = res.fmts[k].entry(fmt).or_insert((0, res.rows));
                        e.0 += 1;
                        Cell::Num(v)
                    }
                }
            } else {
                Cell::Blank
            };
            if let Cell::Num(_) = cell {
                res.nums[k] += 1;
            }
            res.masks[k] |= 1 << tag_of(&cell);
            col.cells.push(cell);
        }
        block_rows += 1;
        res.rows += 1;
        i = next;
        if block_rows == BLOCK_ROWS {
            res.blocks.push(seg.write_block(&mut cols, block_rows)?);
            block_rows = 0;
            if ctx.cancel.load(Ordering::Relaxed) {
                return Err(io::Error::new(io::ErrorKind::Interrupted, "import cancelled"));
            }
        }
        let abs = buf_off + i as u64;
        if abs - reported >= 1 << 20 {
            ctx.bytes_done.fetch_add(abs - reported, Ordering::Relaxed);
            reported = abs;
        }
        if res.rows % 4096 == 0 {
            ctx.rows_done.fetch_add(4096, Ordering::Relaxed);
        }
    }
    if block_rows > 0 {
        res.blocks.push(seg.write_block(&mut cols, block_rows)?);
    }
    seg.finish()?;
    res.end = buf_off + i as u64;
    ctx.bytes_done.fetch_add(res.end.saturating_sub(reported), Ordering::Relaxed);
    ctx.rows_done.fetch_add(res.rows % 4096, Ordering::Relaxed);
    Ok(res)
}

// ------------------------------------------------------------------------------------------------
// Driver

struct Detected {
    delim: u8,
    pos: u64,
    header: bool,
    names: Vec<String>,
}

/// Delimiter, BOM, header and initial columns, from the first chunk (v0 rules).
fn detect(f: &File, total: u64, opts: &ImportOptions) -> io::Result<Detected> {
    let n = to_usize(total.min(FIRST_CHUNK as u64));
    let mut buf = vec![0u8; n];
    read_at(f, &mut buf, 0)?;
    let eof = total <= FIRST_CHUNK as u64;
    let pos = if buf.starts_with(&[0xEF, 0xBB, 0xBF]) { 3 } else { 0 };
    let delim = opts.delimiter.unwrap_or_else(|| detect_delimiter(&buf, pos, n.min(pos + 65_536)));
    // sample the first records to decide on the header row and the initial column count
    let lim = n.min(pos + (1 << 20));
    let window = &buf[..lim];
    let mut sc = Scanner::new(delim);
    let mut sample: Vec<Vec<String>> = Vec::new();
    let mut i = pos;
    while i < lim && sample.len() < 50 {
        let Some(next) = sc.next_record(window, i, eof && n <= pos + (1 << 20)) else { break };
        sample.push(sc.fields.iter().map(|fl| field_str(window, fl).into_owned()).collect());
        i = next;
    }
    let header = opts.header.unwrap_or_else(|| {
        let h = sample.first().cloned().unwrap_or_default();
        let mut seen = std::collections::HashSet::new();
        sample.len() > 1
            && !h.is_empty()
            && h.iter().any(|s| !js_trim(s).is_empty())
            && h.iter().enumerate().all(|(k, s)| {
                let t = js_trim(s);
                if t.is_empty() {
                    return k == 0; // an unnamed index column
                }
                seen.insert(t.to_lowercase()) && matches!(parse_input(t, opts.current_year), Input::Text { .. })
            })
    });
    let ncols = sample.iter().map(Vec::len).max().unwrap_or(0);
    let mut names: Vec<String> = (1..=ncols).map(|k| format!("Column{k}")).collect();
    if header {
        if let Some(h) = sample.first() {
            for (k, s) in h.iter().enumerate().take(ncols) {
                let t = js_trim(s);
                if !t.is_empty() {
                    names[k] = t.to_string();
                }
            }
        }
    }
    Ok(Detected { delim, pos: pos as u64, header, names })
}

/// Imports `src` into a new table in the empty directory `dir`. `progress` is called from a background
/// thread about every 100 ms; setting `cancel` stops the import with an `Interrupted` error.
///
/// # Errors
/// I/O errors reading the file or writing the table, or `Interrupted` when cancelled.
pub fn import_csv(
    src: &Path,
    dir: &Path,
    opts: &ImportOptions,
    progress: &(dyn Fn(Progress) + Sync),
    cancel: &AtomicBool,
) -> io::Result<TableMeta> {
    let file = File::open(src)?;
    let md = file.metadata()?;
    let total = md.len();
    let det = detect(&file, total, opts)?;
    let piece = opts.piece_bytes.max(1 << 16);
    let body = total - det.pos;
    let npieces = body.div_ceil(piece).max(1);
    let bounds: Vec<u64> = (0..=npieces).map(|k| (det.pos + k * piece).min(total)).collect();
    let (bytes_done, rows_done) = (AtomicU64::new(det.pos), AtomicU64::new(0));
    let ctx = Ctx {
        file: &file,
        dir,
        total,
        delim: det.delim,
        year: opts.current_year,
        cancel,
        bytes_done: &bytes_done,
        rows_done: &rows_done,
    };
    let finished = AtomicBool::new(false);
    let mut results: Vec<PieceResult> = std::thread::scope(|scope| -> io::Result<Vec<PieceResult>> {
        scope.spawn(|| {
            while !finished.load(Ordering::Relaxed) {
                progress(Progress {
                    bytes: bytes_done.load(Ordering::Relaxed).min(total),
                    total,
                    rows: rows_done.load(Ordering::Relaxed),
                });
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
        });
        let r = (0..npieces)
            .into_par_iter()
            .map(|k| {
                let k_idx = to_usize(k);
                let start = if k == 0 { det.pos } else { guess_boundary(&file, bounds[k_idx], total)? };
                parse_piece(&ctx, u32::try_from(k).unwrap_or(u32::MAX), start, bounds[k_idx + 1], k == 0 && det.header)
            })
            .collect::<io::Result<Vec<_>>>();
        finished.store(true, Ordering::Relaxed);
        r
    })?;
    // check each piece started where the previous one stopped; re-parse from the true start if not
    for k in 1..results.len() {
        let prev_end = results[k - 1].end;
        if results[k].start != prev_end {
            results[k] = parse_piece(&ctx, u32::try_from(k).unwrap_or(u32::MAX), prev_end, bounds[k + 1], false)?;
        }
    }
    progress(Progress { bytes: total, total, rows: results.iter().map(|r| r.rows).sum() });
    let meta = assemble(src, &md, opts, &det, results);
    meta.save(dir)?;
    Ok(meta)
}

/// Format totals per column: format -> (count, (piece, row) where it first appeared).
type FmtTotals = FxHashMap<Cow<'static, str>, (u64, (usize, u64))>;

fn assemble(
    src: &Path,
    md: &std::fs::Metadata,
    opts: &ImportOptions,
    det: &Detected,
    results: Vec<PieceResult>,
) -> TableMeta {
    let ncols = results.iter().map(|r| r.masks.len()).max().unwrap_or(0).max(det.names.len());
    let mut cols: Vec<ColumnMeta> = (0..ncols)
        .map(|k| ColumnMeta {
            name: det.names.get(k).cloned().unwrap_or_else(|| format!("Column{}", k + 1)),
            ..ColumnMeta::default()
        })
        .collect();
    // number format: the most common one, if it covers more than half the column's numbers; ties go to the
    // one seen first (v0 Map order)
    let mut fmt_tot: Vec<FmtTotals> = vec![FxHashMap::default(); ncols];
    let mut nums = vec![0u64; ncols];
    let mut blocks = Vec::new();
    let mut row0 = 0u64;
    for (p, r) in results.into_iter().enumerate() {
        for k in 0..r.masks.len() {
            cols[k].mask |= r.masks[k];
            nums[k] += r.nums[k];
            for (f, (n, first)) in &r.fmts[k] {
                let e = fmt_tot[k].entry(f.clone()).or_insert((0, (p, *first)));
                e.0 += n;
            }
        }
        for mut b in r.blocks {
            b.row0 = row0;
            row0 += u64::from(b.rows);
            blocks.push(b);
        }
    }
    for k in 0..ncols {
        let best = fmt_tot[k].iter().max_by(|a, b| a.1 .0.cmp(&b.1 .0).then(b.1 .1.cmp(&a.1 .1)));
        if let Some((f, (n, _))) = best {
            if n * 2 > nums[k] {
                cols[k].nf = Some(f.to_string());
            }
        }
    }
    let mtime_ns = md
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| u64::try_from(d.as_nanos()).unwrap_or(u64::MAX));
    TableMeta {
        format: FORMAT.into(),
        version: VERSION,
        name: opts.name.clone(),
        rows: row0,
        cols,
        blocks,
        source: Some(SourceInfo {
            path: std::fs::canonicalize(src).map_or_else(|_| src.display().to_string(), |p| p.display().to_string()),
            size: md.len(),
            mtime_ns,
        }),
        ..TableMeta::default()
    }
}

#[cfg(test)]
mod tests;
