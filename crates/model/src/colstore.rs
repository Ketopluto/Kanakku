// SPDX-License-Identifier: MIT OR Apache-2.0
//! On-disk column store for data tables (tens of millions of rows).
//!
//! A table is a directory:
//! - `table.json`: the [`TableMeta`] (columns, row count, and where every block lives);
//! - `seg-<n>.bin`: segment files of blocks. Each block holds up to [`BLOCK_ROWS`] rows, stored column by
//!   column, so any screen of rows is a handful of small positional reads and never needs the whole table.
//!
//! Cell tags and the payload of [`Table::get_rows`] match the v0 data-table protocol
//! (legacy/docs/bigtable-api.md), so the v0 grid can display a native table unchanged.
//!
//! Column segment encodings (little-endian), chosen per block and column:
//! - `0` all blank: no bytes;
//! - `1` numbers and blanks: `f64` per row, blank = [`BLANK_F64`];
//! - `2` integers and blanks: `w`-byte unsigned offsets from `base`, blank = all ones;
//! - `3` text and blanks: `w`-byte dictionary indexes + 1 (0 = blank), then the block dictionary;
//! - `4` mixed: one tag byte per row, then a `u64` per row (number bits, dictionary index, 0/1 or error
//!   index), then the block dictionary.
//!
//! A block dictionary is `u32 count`, `u32 offsets[count + 1]` (relative to the start of the bytes), bytes.

// Byte-level encoders and readers use short index names (i, n, w, b) by convention.
#![allow(clippy::many_single_char_names, clippy::similar_names)]

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};

/// Blank cell.
pub const T_BLANK: u8 = 0;
/// Number.
pub const T_NUM: u8 = 1;
/// Text.
pub const T_TEXT: u8 = 2;
/// Boolean.
pub const T_BOOL: u8 = 3;
/// Error value.
pub const T_ERR: u8 = 4;

/// Segment files a [`Table`] keeps open at once.
pub const MAX_OPEN_SEGMENTS: usize = 32;

/// Rows per block.
pub const BLOCK_ROWS: usize = 65_536;
/// The NaN bit pattern that marks a blank in a number segment (imports never produce NaN).
pub const BLANK_F64: u64 = 0x7FF8_00B1_A2C3_D4E5;
/// The `format` field of `table.json`.
pub const FORMAT: &str = "colstore";
/// The current `version` of `table.json`.
pub const VERSION: u32 = 1;

/// A column: name, number format and which kinds of value it holds.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct ColumnMeta {
    /// Header text, or `Column<n>`.
    pub name: String,
    /// The column's number format, if one applies to most of its numbers.
    pub nf: Option<String>,
    /// Bit `1 << tag` is set for every tag that occurs in the column.
    pub mask: u8,
    /// Column width in pixels, when the user has set one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<f64>,
    /// Column style (the UI's style object: bold, fill, alignment...), when set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub style: Option<serde_json::Value>,
    /// Storage index of the column in the blocks (stable when columns are inserted or deleted); `None` means
    /// the same as its display position (no column was ever inserted or deleted).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub store: Option<usize>,
    /// Stable identity, given when a formula of the table first refers to columns (formulas name the columns
    /// they use by id, which survives columns being inserted, deleted or recomputed).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<u64>,
    /// The formula of a calculated column (see [`crate::colcalc`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub formula: Option<crate::colcalc::StoredFormula>,
}

impl ColumnMeta {
    /// The column kind shown by the UI: `empty`, `number`, `date`, `text`, `bool` or `mixed`.
    pub fn kind(&self) -> &'static str {
        let m = self.mask & !((1 << T_BLANK) | (1 << T_ERR));
        if m == 0 {
            return if self.mask & (1 << T_ERR) == 0 { "empty" } else { "mixed" };
        }
        match m {
            x if x == 1 << T_NUM => {
                if self.nf.as_deref().is_some_and(numfmt::input::is_date_format) {
                    "date"
                } else {
                    "number"
                }
            }
            x if x == 1 << T_TEXT => "text",
            x if x == 1 << T_BOOL => "bool",
            _ => "mixed",
        }
    }
}

/// Where one column of one block is stored.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct SegMeta {
    /// Encoding (see the module docs).
    pub k: u8,
    /// Byte offset of the segment in its file.
    pub o: u64,
    /// Width in bytes of integers / dictionary indexes (encodings 2 and 3).
    #[serde(default, skip_serializing_if = "is_zero_u8")]
    pub w: u8,
    /// Base value (encoding 2).
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub base: i64,
    /// Byte offset of the block dictionary (encodings 3 and 4; 0 = none).
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub d: u64,
    /// Segment file of this segment when it isn't the block's (the results of a calculated column).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub f: Option<u32>,
}

impl SegMeta {
    /// The segment file holding this segment of block `b`.
    pub fn file_of(&self, b: &BlockMeta) -> u32 {
        self.f.unwrap_or(b.file)
    }
}

#[allow(clippy::trivially_copy_pass_by_ref)]
fn is_zero_u8(x: &u8) -> bool {
    *x == 0
}
#[allow(clippy::trivially_copy_pass_by_ref)]
fn is_zero_i64(x: &i64) -> bool {
    *x == 0
}
#[allow(clippy::trivially_copy_pass_by_ref)]
fn is_zero_u64(x: &u64) -> bool {
    *x == 0
}

/// One block: a run of rows stored in one segment file.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct BlockMeta {
    /// First row of the block in the table.
    pub row0: u64,
    /// Rows in the block.
    pub rows: u32,
    /// Segment file number (`seg-<file>.bin`).
    pub file: u32,
    /// One entry per column present in the block; later columns are blank.
    pub cols: Vec<SegMeta>,
}

/// The file a table was imported from, to reuse the table when the file hasn't changed.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct SourceInfo {
    /// Absolute path.
    pub path: String,
    /// Size in bytes.
    pub size: u64,
    /// Modification time, nanoseconds since the Unix epoch.
    pub mtime_ns: u64,
}

/// `table.json`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct TableMeta {
    /// Always [`FORMAT`].
    pub format: String,
    /// Always [`VERSION`].
    pub version: u32,
    /// Table name.
    pub name: String,
    /// Total rows.
    pub rows: u64,
    /// Columns.
    pub cols: Vec<ColumnMeta>,
    /// Blocks in row order.
    pub blocks: Vec<BlockMeta>,
    /// Where the data came from.
    pub source: Option<SourceInfo>,
    /// Active sort keys (the display order is in `order.u32`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sort: Option<Vec<crate::colview::SortKey>>,
    /// Active filters by column index (the visible rows are in `view.u32`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filters: Option<std::collections::BTreeMap<usize, serde_json::Value>>,
    /// Rows passing the filters, when filters are active.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub view_rows: Option<u64>,
    /// `order.u32` holds the display order even without a sort (rows were inserted or deleted).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub order: bool,
    /// Rows in the display order (`order.u32`) when rows were deleted; `rows` counts stored rows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live: Option<u64>,
    /// The next column id to give ([`ColumnMeta::id`]); ids are never reused.
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub next_id: u64,
}

impl TableMeta {
    /// Writes `table.json` atomically (temporary file, then rename).
    ///
    /// # Errors
    /// I/O errors from writing or renaming.
    pub fn save(&self, dir: &Path) -> io::Result<()> {
        let tmp = dir.join("table.json.tmp");
        fs::write(&tmp, serde_json::to_vec(self).map_err(io::Error::other)?)?;
        fs::rename(tmp, dir.join("table.json"))
    }

    /// Reads `table.json`.
    ///
    /// # Errors
    /// I/O errors, malformed JSON, or an unknown format/version.
    pub fn load(dir: &Path) -> io::Result<Self> {
        let m: Self = serde_json::from_slice(&fs::read(dir.join("table.json"))?).map_err(io::Error::other)?;
        if m.format != FORMAT || m.version != VERSION {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "unsupported table format"));
        }
        Ok(m)
    }
}

/// Path of segment file `n`.
pub fn segment_path(dir: &Path, n: u32) -> PathBuf {
    dir.join(format!("seg-{n}.bin"))
}

// ------------------------------------------------------------------------------------------------
// Writing

/// A cell while a block is being built.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Cell {
    /// Blank.
    Blank,
    /// Number.
    Num(f64),
    /// Text: index into the block dictionary.
    Text(u32),
    /// Boolean.
    Bool(bool),
    /// Error: index into the error list.
    Err(u8),
}

/// A block dictionary: each distinct text once.
#[derive(Debug, Default)]
pub struct Dict {
    map: FxHashMap<Box<[u8]>, u32>,
    offsets: Vec<u32>,
    bytes: Vec<u8>,
}

impl Dict {
    /// The index of `text`, adding it if new.
    ///
    /// # Panics
    /// If one block's dictionary exceeds 4 GB, which [`BLOCK_ROWS`] rows of text cannot reach in practice.
    pub fn intern(&mut self, text: &[u8]) -> u32 {
        if let Some(&i) = self.map.get(text) {
            return i;
        }
        let i = u32::try_from(self.offsets.len()).expect("block dictionary under 4G entries");
        self.offsets.push(u32::try_from(self.bytes.len()).expect("block dictionary under 4 GB"));
        self.bytes.extend_from_slice(text);
        self.map.insert(text.into(), i);
        i
    }
    fn len(&self) -> usize {
        self.offsets.len()
    }
    /// Makes room for `n` more distinct texts.
    pub fn reserve(&mut self, n: usize) {
        self.map.reserve(n);
        self.offsets.reserve(n);
    }
    fn clear(&mut self) {
        self.map.clear();
        self.offsets.clear();
        self.bytes.clear();
    }
    fn write(&self, out: &mut Vec<u8>) {
        out.extend_from_slice(&u32::try_from(self.offsets.len()).unwrap_or(u32::MAX).to_le_bytes());
        for o in &self.offsets {
            out.extend_from_slice(&o.to_le_bytes());
        }
        out.extend_from_slice(&u32::try_from(self.bytes.len()).unwrap_or(u32::MAX).to_le_bytes());
        out.extend_from_slice(&self.bytes);
    }
}

/// One column of the block being built.
#[derive(Debug, Default)]
pub struct ColBuilder {
    /// Cells of the current block, in row order.
    pub cells: Vec<Cell>,
    /// The block dictionary for text cells.
    pub dict: Dict,
}

/// Appends blocks to one segment file.
pub struct SegmentWriter {
    out: BufWriter<File>,
    pos: u64,
    file: u32,
    buf: Vec<u8>,
}

impl SegmentWriter {
    /// Creates (or truncates) segment file `n` in `dir`.
    ///
    /// # Errors
    /// I/O errors from creating the file.
    pub fn create(dir: &Path, n: u32) -> io::Result<Self> {
        let f = File::create(segment_path(dir, n))?;
        Ok(Self { out: BufWriter::with_capacity(1 << 20, f), pos: 0, file: n, buf: Vec::new() })
    }

    /// Writes one block from `cols` (the first `rows` cells of each) and clears the builders.
    /// Returns the block's metadata with `row0` = 0; the caller assigns the final row numbers.
    ///
    /// # Errors
    /// I/O errors from writing.
    pub fn write_block(&mut self, cols: &mut [ColBuilder], rows: usize) -> io::Result<BlockMeta> {
        let mut metas = Vec::with_capacity(cols.len());
        for c in cols.iter_mut() {
            self.buf.clear();
            let mut seg = encode(&c.cells[..rows.min(c.cells.len())], rows, &c.dict, &mut self.buf);
            if self.buf.is_empty() {
                seg.o = self.pos;
            } else {
                seg.o += self.pos;
                if seg.d != 0 {
                    seg.d += self.pos;
                }
                self.out.write_all(&self.buf)?;
                self.pos += self.buf.len() as u64;
            }
            metas.push(seg);
            c.cells.clear();
            c.dict.clear();
        }
        Ok(BlockMeta { row0: 0, rows: u32::try_from(rows).unwrap_or(u32::MAX), file: self.file, cols: metas })
    }

    /// Appends one column segment already encoded by [`encode_segment`] (encoding can then run in parallel);
    /// returns its metadata with offsets into this file.
    ///
    /// # Errors
    /// I/O errors from writing.
    pub fn write_encoded(&mut self, mut seg: SegMeta, bytes: &[u8]) -> io::Result<SegMeta> {
        if bytes.is_empty() {
            seg.o = self.pos;
        } else {
            seg.o += self.pos;
            if seg.d != 0 {
                seg.d += self.pos;
            }
            self.out.write_all(bytes)?;
            self.pos += bytes.len() as u64;
        }
        Ok(seg)
    }

    /// The segment file being written.
    pub fn file(&self) -> u32 {
        self.file
    }

    /// Flushes and closes the file.
    ///
    /// # Errors
    /// I/O errors from flushing.
    pub fn finish(mut self) -> io::Result<()> {
        self.out.flush()?;
        self.out.get_ref().sync_data()
    }
}

/// Encodes the first `rows` cells of a column builder as one segment, for [`SegmentWriter::write_encoded`]:
/// the metadata (offsets relative to the bytes) and the bytes.
pub fn encode_segment(c: &ColBuilder, rows: usize) -> (SegMeta, Vec<u8>) {
    let mut buf = Vec::new();
    let seg = encode(&c.cells[..rows.min(c.cells.len())], rows, &c.dict, &mut buf);
    (seg, buf)
}

/// True for numbers stored exactly as integers (excludes -0 so its sign survives).
fn as_int(v: f64) -> Option<i64> {
    const LIMIT: f64 = 9_007_199_254_740_992.0; // 2^53
    if v.fract() == 0.0 && v.abs() <= LIMIT && !(v == 0.0 && v.is_sign_negative()) {
        // Exact: |v| <= 2^53 and integral.
        #[allow(clippy::cast_possible_truncation)]
        Some(v as i64)
    } else {
        None
    }
}

fn width_for(max_value: u64) -> u8 {
    // the all-ones value of each width is reserved for blank
    if max_value < 0xFF {
        1
    } else if max_value < 0xFFFF {
        2
    } else {
        4
    }
}

fn put_uint(out: &mut Vec<u8>, w: u8, v: u64) {
    out.extend_from_slice(&v.to_le_bytes()[..usize::from(w)]);
}

/// Encodes `cells` (padded with blanks to `rows`) into `out`. Offsets in the result are relative to `out`.
fn encode(cells: &[Cell], rows: usize, dict: &Dict, out: &mut Vec<u8>) -> SegMeta {
    let (mut num, mut text, mut other, mut ints) = (false, false, false, true);
    let (mut lo, mut hi) = (i64::MAX, i64::MIN);
    for c in cells {
        match *c {
            Cell::Blank => {}
            Cell::Num(v) => {
                num = true;
                if v.is_nan() {
                    other = true;
                }
                match as_int(v) {
                    Some(i) if ints => {
                        lo = lo.min(i);
                        hi = hi.max(i);
                    }
                    _ => ints = false,
                }
            }
            Cell::Text(_) => text = true,
            Cell::Bool(_) | Cell::Err(_) => other = true,
        }
    }
    let pad = rows - cells.len();
    if !num && !text && !other {
        return SegMeta::default();
    }
    if num && !text && !other {
        let range = hi.abs_diff(lo);
        if ints && range < 0xFFFF_FFFF {
            let w = width_for(range);
            let blank = (1u64 << (8 * u32::from(w))) - 1;
            for c in cells {
                let v = match *c {
                    Cell::Num(v) => as_int(v).map_or(blank, |i| i.abs_diff(lo)),
                    _ => blank,
                };
                put_uint(out, w, v);
            }
            for _ in 0..pad {
                put_uint(out, w, blank);
            }
            return SegMeta { k: 2, o: 0, w, base: lo, d: 0, f: None };
        }
        for c in cells {
            let bits = if let Cell::Num(v) = *c { v.to_bits() } else { BLANK_F64 };
            out.extend_from_slice(&bits.to_le_bytes());
        }
        for _ in 0..pad {
            out.extend_from_slice(&BLANK_F64.to_le_bytes());
        }
        return SegMeta { k: 1, ..SegMeta::default() };
    }
    if text && !num && !other {
        let w = width_for(dict.len() as u64 + 1);
        for c in cells {
            put_uint(out, w, if let Cell::Text(i) = *c { u64::from(i) + 1 } else { 0 });
        }
        for _ in 0..pad {
            put_uint(out, w, 0);
        }
        let d = out.len() as u64;
        dict.write(out);
        return SegMeta { k: 3, o: 0, w, base: 0, d, f: None };
    }
    for c in cells {
        out.push(match c {
            Cell::Blank => T_BLANK,
            Cell::Num(_) => T_NUM,
            Cell::Text(_) => T_TEXT,
            Cell::Bool(_) => T_BOOL,
            Cell::Err(_) => T_ERR,
        });
    }
    out.resize(out.len() + pad, T_BLANK);
    for c in cells {
        let x = match *c {
            Cell::Blank => 0,
            Cell::Num(v) => v.to_bits(),
            Cell::Text(i) => u64::from(i),
            Cell::Bool(b) => u64::from(b),
            Cell::Err(e) => u64::from(e),
        };
        out.extend_from_slice(&x.to_le_bytes());
    }
    out.resize(out.len() + pad * 8, 0);
    let d = if dict.len() > 0 {
        let d = out.len() as u64;
        dict.write(out);
        d
    } else {
        0
    };
    SegMeta { k: 4, o: 0, w: 0, base: 0, d, f: None }
}

// ------------------------------------------------------------------------------------------------
// Reading

/// Rows read from a table, in the v0 protocol's shape.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct RowsPayload {
    /// First row returned.
    pub row0: u64,
    /// Rows returned.
    pub count: usize,
    /// First column returned.
    pub col0: usize,
    /// One entry per returned column.
    pub cols: Vec<ColPayload>,
}

/// One column of [`RowsPayload`].
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct ColPayload {
    /// Tag per row.
    pub t: Vec<u8>,
    /// Number, 0/1 for booleans or the error index; 0 otherwise.
    pub v: Vec<f64>,
    /// Text per row (`None` where the cell isn't text); omitted when the column slice has no text.
    pub s: Option<Vec<Option<String>>>,
}

/// Result of [`Table::aggregate`].
#[derive(Debug, Clone, Copy, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Aggregate {
    /// Compensated sum of the numbers.
    pub sum: f64,
    /// Non-blank cells.
    pub count: u64,
    /// Numbers.
    pub num_count: u64,
    /// Smallest number.
    pub min: Option<f64>,
    /// Largest number.
    pub max: Option<f64>,
}

pub(crate) struct DictData {
    pub(crate) offsets: Vec<u32>,
    pub(crate) bytes: Vec<u8>,
}

impl DictData {
    pub(crate) fn len(&self) -> usize {
        self.offsets.len().saturating_sub(1)
    }
    pub(crate) fn bytes_of(&self, i: usize) -> &[u8] {
        match (self.offsets.get(i), self.offsets.get(i + 1)) {
            (Some(&a), Some(&b)) => &self.bytes[a as usize..b as usize],
            _ => &[],
        }
    }
    pub(crate) fn get(&self, i: u64) -> String {
        let i = usize::try_from(i).unwrap_or(usize::MAX);
        match (self.offsets.get(i), self.offsets.get(i + 1)) {
            (Some(&a), Some(&b)) => String::from_utf8_lossy(&self.bytes[a as usize..b as usize]).into_owned(),
            _ => String::new(),
        }
    }
}

/// An open table, for reading.
pub struct Table {
    /// Its metadata.
    pub meta: TableMeta,
    pub(crate) dir: PathBuf,
    /// Recently used segment files, most recent last. Bounded: a large import has hundreds of segment files,
    /// and apps started from Finder may only have 256 descriptors in all.
    handles: Mutex<Vec<(u32, Arc<File>)>>,
    /// Block dictionaries by (block, column), with their total size; cleared when it passes [`DICT_CACHE_BYTES`].
    dicts: Mutex<(DictCache, usize)>,
    /// Per-column match bitsets of the last search (see `colview`), keyed by the query.
    pub(crate) find_cache: Mutex<Option<(String, FindBits)>>,
    /// Cell edits over the stored blocks (`edits.jsonl`).
    pub(crate) edits: crate::coledit::Edits,
}

/// Per-column bitsets of matching cells over physical rows.
pub(crate) type FindBits = Arc<Vec<Vec<u64>>>;

/// Cached block dictionaries by (block, column).
type DictCache = HashMap<(usize, usize), Arc<DictData>>;

/// Bytes of block dictionaries a [`Table`] keeps cached.
pub const DICT_CACHE_BYTES: usize = 128 << 20;

/// Reads exactly `buf.len()` bytes at `off`.
pub(crate) fn read_at(f: &File, buf: &mut [u8], off: u64) -> io::Result<()> {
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

pub(crate) fn u32_at(b: &[u8], i: usize) -> u32 {
    u32::from_le_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]])
}

pub(crate) fn uint_at(b: &[u8], i: usize, w: u8) -> u64 {
    let mut x = [0u8; 8];
    let w = usize::from(w);
    x[..w].copy_from_slice(&b[i * w..i * w + w]);
    u64::from_le_bytes(x)
}

pub(crate) fn f64_at(b: &[u8], i: usize) -> u64 {
    let mut x = [0u8; 8];
    x.copy_from_slice(&b[i * 8..i * 8 + 8]);
    u64::from_le_bytes(x)
}

impl Table {
    /// Opens the table in `dir`.
    ///
    /// # Errors
    /// I/O errors, or a malformed `table.json`.
    pub fn open(dir: &Path) -> io::Result<Self> {
        let meta = TableMeta::load(dir)?;
        let edits = crate::coledit::Edits::load(dir)?;
        Ok(Self {
            meta,
            dir: dir.to_path_buf(),
            handles: Mutex::new(Vec::new()),
            dicts: Mutex::new((HashMap::new(), 0)),
            find_cache: Mutex::new(None),
            edits,
        })
    }

    /// Storage index of display column `col`.
    pub(crate) fn sc(&self, col: usize) -> usize {
        self.meta.cols.get(col).and_then(|c| c.store).unwrap_or(col)
    }

    /// Segment file `n`, from the bounded handle cache.
    pub(crate) fn file(&self, n: u32) -> io::Result<Arc<File>> {
        let mut hs = self.handles.lock().map_err(|_| io::Error::other("lock"))?;
        if let Some(i) = hs.iter().position(|(k, _)| *k == n) {
            let h = hs.remove(i);
            let f = Arc::clone(&h.1);
            hs.push(h);
            return Ok(f);
        }
        let f = Arc::new(File::open(segment_path(&self.dir, n)).map_err(|e| {
            io::Error::new(e.kind(), format!("segment {n} of the data table could not be opened: {e}"))
        })?);
        if hs.len() >= MAX_OPEN_SEGMENTS {
            hs.remove(0);
        }
        hs.push((n, Arc::clone(&f)));
        Ok(f)
    }

    /// Empties the block dictionary cache.
    pub(crate) fn clear_dicts(&self) {
        if let Ok(mut d) = self.dicts.lock() {
            d.0.clear();
            d.1 = 0;
        }
    }

    /// Closes segment file `n` if it is open (before it is deleted, as its number may be reused).
    pub(crate) fn forget_file(&self, n: u32) {
        if let Ok(mut hs) = self.handles.lock() {
            hs.retain(|(k, _)| *k != n);
        }
    }

    /// The dictionary of (block, column) if it is cached.
    pub(crate) fn cached_dict(&self, bi: usize, ci: usize) -> Option<Arc<DictData>> {
        self.dicts.lock().ok()?.0.get(&(bi, ci)).cloned()
    }

    pub(crate) fn dict(&self, bi: usize, ci: usize, f: &File, off: u64) -> io::Result<Arc<DictData>> {
        if let Some(d) = self.dicts.lock().map_err(|_| io::Error::other("lock"))?.0.get(&(bi, ci)) {
            return Ok(Arc::clone(d));
        }
        let mut n = [0u8; 4];
        read_at(f, &mut n, off)?;
        let count = u32::from_le_bytes(n) as usize;
        let mut ob = vec![0u8; (count + 1) * 4];
        read_at(f, &mut ob, off + 4)?;
        let offsets: Vec<u32> = (0..=count).map(|i| u32_at(&ob, i * 4)).collect();
        let mut bytes = vec![0u8; offsets[count] as usize];
        read_at(f, &mut bytes, off + 4 + ob.len() as u64)?;
        let size = bytes.len() + offsets.len() * 4;
        let d = Arc::new(DictData { offsets, bytes });
        let mut cache = self.dicts.lock().map_err(|_| io::Error::other("lock"))?;
        if cache.1 + size > DICT_CACHE_BYTES {
            cache.0.clear();
            cache.1 = 0;
        }
        cache.0.insert((bi, ci), Arc::clone(&d));
        cache.1 += size;
        Ok(d)
    }

    /// Reads up to `count` physical rows from `row0`, columns `col0..=col1`, clamped to the table (stored
    /// order, ignoring any sort or filter).
    ///
    /// # Errors
    /// I/O errors from the segment files.
    pub fn get_rows_physical(&self, row0: u64, count: usize, col0: usize, col1: usize) -> io::Result<RowsPayload> {
        let total = self.meta.rows;
        let ncols = self.meta.cols.len();
        let row0 = row0.min(total);
        let count = count.min(usize::try_from(total - row0).unwrap_or(usize::MAX));
        let col1 = col1.min(ncols.saturating_sub(1));
        let mut cols: Vec<ColPayload> =
            (col0..=col1).map(|_| ColPayload { t: vec![T_BLANK; count], v: vec![0.0; count], s: None }).collect();
        if count == 0 || ncols == 0 || col0 > col1 {
            return Ok(RowsPayload { row0, count, col0, cols: if ncols == 0 { Vec::new() } else { cols } });
        }
        let end = row0 + count as u64;
        let mut bi = self.meta.blocks.partition_point(|b| b.row0 + u64::from(b.rows) <= row0);
        while bi < self.meta.blocks.len() && self.meta.blocks[bi].row0 < end {
            let b = &self.meta.blocks[bi];
            let a = row0.max(b.row0);
            let z = end.min(b.row0 + u64::from(b.rows));
            let (r0, n) = (usize::try_from(a - b.row0).unwrap_or(0), usize::try_from(z - a).unwrap_or(0));
            let out0 = usize::try_from(a - row0).unwrap_or(0);
            for (j, c) in (col0..=col1).enumerate() {
                if let Some(seg) = b.cols.get(self.sc(c)) {
                    if seg.k == 0 {
                        continue;
                    }
                    let f = self.file(seg.file_of(b))?;
                    self.read_segment(bi, self.sc(c), &f, seg, b.rows as usize, r0, n, &mut cols[j], out0)?;
                }
            }
            bi += 1;
        }
        Ok(RowsPayload { row0, count, col0, cols })
    }

    /// Count, numeric count, compensated sum, min and max of column `col` over rows `row0..=row1` (clamped),
    /// as the status bar shows them. Blank cells are not counted; numbers are summed in row order with
    /// Neumaier compensation, like the v0 engine.
    ///
    /// # Errors
    /// I/O errors from the segment files.
    pub fn aggregate_physical(&self, col: usize, row0: u64, row1: u64) -> io::Result<Aggregate> {
        let mut acc = Aggregate::default();
        let (mut sum, mut comp) = (0f64, 0f64);
        let (mut mn, mut mx) = (f64::INFINITY, f64::NEG_INFINITY);
        let mut add = |v: f64, acc: &mut Aggregate| {
            let t = sum + v;
            comp += if sum.abs() >= v.abs() { (sum - t) + v } else { (v - t) + sum };
            sum = t;
            acc.num_count += 1;
            mn = mn.min(v);
            mx = mx.max(v);
        };
        let total = self.meta.rows;
        if total == 0 || row1 < row0 || row0 >= total {
            return Ok(acc);
        }
        let end = row1.min(total - 1) + 1;
        let mut bi = self.meta.blocks.partition_point(|b| b.row0 + u64::from(b.rows) <= row0);
        while bi < self.meta.blocks.len() && self.meta.blocks[bi].row0 < end {
            let b = &self.meta.blocks[bi];
            bi += 1;
            let Some(seg) = b.cols.get(self.sc(col)) else { continue };
            let a = row0.max(b.row0);
            let z = end.min(b.row0 + u64::from(b.rows));
            let (r0, n) = (usize::try_from(a - b.row0).unwrap_or(0), usize::try_from(z - a).unwrap_or(0));
            if seg.k == 0 {
                continue;
            }
            let f = self.file(seg.file_of(b))?;
            match seg.k {
                1 => {
                    let mut buf = vec![0u8; n * 8];
                    read_at(&f, &mut buf, seg.o + r0 as u64 * 8)?;
                    for i in 0..n {
                        let bits = f64_at(&buf, i);
                        if bits != BLANK_F64 {
                            acc.count += 1;
                            add(f64::from_bits(bits), &mut acc);
                        }
                    }
                }
                2 => {
                    let w = usize::from(seg.w);
                    let blank = (1u64 << (8 * u32::from(seg.w))) - 1;
                    let mut buf = vec![0u8; n * w];
                    read_at(&f, &mut buf, seg.o + (r0 * w) as u64)?;
                    for i in 0..n {
                        let x = uint_at(&buf, i, seg.w);
                        if x != blank {
                            acc.count += 1;
                            #[allow(clippy::cast_precision_loss, clippy::cast_possible_wrap)]
                            add(seg.base.wrapping_add(x as i64) as f64, &mut acc);
                        }
                    }
                }
                3 => {
                    let w = usize::from(seg.w);
                    let mut buf = vec![0u8; n * w];
                    read_at(&f, &mut buf, seg.o + (r0 * w) as u64)?;
                    acc.count += (0..n).filter(|&i| uint_at(&buf, i, seg.w) != 0).count() as u64;
                }
                4 => {
                    let mut tags = vec![0u8; n];
                    read_at(&f, &mut tags, seg.o + r0 as u64)?;
                    let mut vals = vec![0u8; n * 8];
                    read_at(&f, &mut vals, seg.o + u64::from(b.rows) + r0 as u64 * 8)?;
                    for (i, &tag) in tags.iter().enumerate() {
                        match tag {
                            T_BLANK => {}
                            T_NUM => {
                                acc.count += 1;
                                add(f64::from_bits(f64_at(&vals, i)), &mut acc);
                            }
                            _ => acc.count += 1,
                        }
                    }
                }
                _ => {}
            }
        }
        acc.sum = sum + comp;
        if acc.num_count > 0 {
            acc.min = Some(mn);
            acc.max = Some(mx);
        }
        Ok(acc)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn read_segment(
        &self,
        bi: usize,
        ci: usize,
        f: &File,
        seg: &SegMeta,
        block_rows: usize,
        r0: usize,
        n: usize,
        out: &mut ColPayload,
        out0: usize,
    ) -> io::Result<()> {
        let text = |out: &mut ColPayload, i: usize, s: String| {
            out.s.get_or_insert_with(|| vec![None; out.t.len()])[i] = Some(s);
        };
        match seg.k {
            1 => {
                let mut b = vec![0u8; n * 8];
                read_at(f, &mut b, seg.o + r0 as u64 * 8)?;
                for i in 0..n {
                    let bits = f64_at(&b, i);
                    if bits != BLANK_F64 {
                        out.t[out0 + i] = T_NUM;
                        out.v[out0 + i] = f64::from_bits(bits);
                    }
                }
            }
            2 => {
                let w = usize::from(seg.w);
                let blank = (1u64 << (8 * u32::from(seg.w))) - 1;
                let mut b = vec![0u8; n * w];
                read_at(f, &mut b, seg.o + (r0 * w) as u64)?;
                for i in 0..n {
                    let x = uint_at(&b, i, seg.w);
                    if x != blank {
                        out.t[out0 + i] = T_NUM;
                        // Exact: the stored integers are within ±2^53.
                        #[allow(clippy::cast_precision_loss, clippy::cast_possible_wrap)]
                        let v = seg.base.wrapping_add(x as i64) as f64;
                        out.v[out0 + i] = v;
                    }
                }
            }
            3 => {
                let w = usize::from(seg.w);
                let mut b = vec![0u8; n * w];
                read_at(f, &mut b, seg.o + (r0 * w) as u64)?;
                let d = self.dict(bi, ci, f, seg.d)?;
                for i in 0..n {
                    let x = uint_at(&b, i, seg.w);
                    if x != 0 {
                        out.t[out0 + i] = T_TEXT;
                        text(out, out0 + i, d.get(x - 1));
                    }
                }
            }
            4 => {
                let mut tags = vec![0u8; n];
                read_at(f, &mut tags, seg.o + r0 as u64)?;
                let mut vals = vec![0u8; n * 8];
                read_at(f, &mut vals, seg.o + block_rows as u64 + r0 as u64 * 8)?;
                let dict = if seg.d != 0 && tags.contains(&T_TEXT) { Some(self.dict(bi, ci, f, seg.d)?) } else { None };
                for i in 0..n {
                    let x = f64_at(&vals, i);
                    out.t[out0 + i] = tags[i];
                    match tags[i] {
                        T_NUM => out.v[out0 + i] = f64::from_bits(x),
                        // booleans and error indexes are small
                        #[allow(clippy::cast_precision_loss)]
                        T_BOOL | T_ERR => out.v[out0 + i] = x as f64,
                        T_TEXT => text(out, out0 + i, dict.as_ref().map(|d| d.get(x)).unwrap_or_default()),
                        _ => {}
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("colstore-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn round_trips_every_encoding() {
        let dir = tmp("enc");
        let mut w = SegmentWriter::create(&dir, 0).unwrap();
        let mut cols: Vec<ColBuilder> = (0..6).map(|_| ColBuilder::default()).collect();
        let rows: u32 = 1000;
        for r in 0..rows {
            let rf = f64::from(r);
            cols[0].cells.push(Cell::Num(rf * 3.0 - 7.0)); // ints, width 2
            cols[1].cells.push(if r % 5 == 0 { Cell::Blank } else { Cell::Num(rf + 0.25) }); // f64
            let t = cols[2].dict.intern(if r % 2 == 0 { b"YES" } else { b"NO" });
            cols[2].cells.push(if r % 7 == 0 { Cell::Blank } else { Cell::Text(t) }); // text
            let c3 = match r % 4 {
                0 => Cell::Num(-0.0),
                1 => Cell::Text(cols[3].dict.intern("Épée".as_bytes())),
                2 => Cell::Bool(r % 8 == 2),
                _ => Cell::Err(6),
            };
            cols[3].cells.push(c3); // mixed
            cols[4].cells.push(Cell::Blank); // empty
            cols[5].cells.push(Cell::Num(61_126_900_166.0 + rf)); // large ints
        }
        let mut b = w.write_block(&mut cols, rows as usize).unwrap();
        w.finish().unwrap();
        assert_eq!(b.cols.iter().map(|s| s.k).collect::<Vec<_>>(), vec![2, 1, 3, 4, 0, 2]);
        b.row0 = 0;
        let meta = TableMeta {
            format: FORMAT.into(),
            version: VERSION,
            name: "t".into(),
            rows: u64::from(rows),
            cols: (0..6).map(|i| ColumnMeta { name: format!("c{i}"), ..ColumnMeta::default() }).collect(),
            blocks: vec![b],
            source: None,
            ..TableMeta::default()
        };
        meta.save(&dir).unwrap();
        let t = Table::open(&dir).unwrap();
        let p = t.get_rows(995, 50, 0, 5).unwrap();
        assert_eq!(p.count, 5);
        assert_eq!(p.cols[0].v[0], 995.0 * 3.0 - 7.0);
        assert_eq!((p.cols[1].t[0], p.cols[1].t[1]), (T_BLANK, T_NUM));
        assert_eq!(p.cols[1].v[1], 996.25);
        assert_eq!(p.cols[2].s.as_ref().unwrap()[1].as_deref(), Some("YES"));
        let p2 = t.get_rows(994, 1, 2, 2).unwrap();
        assert_eq!(p2.cols[0].t[0], T_BLANK);
        let m = t.get_rows(0, 4, 3, 3).unwrap();
        assert_eq!(m.cols[0].t, vec![T_NUM, T_TEXT, T_BOOL, T_ERR]);
        assert!(m.cols[0].v[0].is_sign_negative());
        assert_eq!(m.cols[0].s.as_ref().unwrap()[1].as_deref(), Some("Épée"));
        assert_eq!(m.cols[0].v[2], 1.0);
        assert_eq!(m.cols[0].v[3], 6.0);
        assert_eq!(t.get_rows(999, 1, 5, 5).unwrap().cols[0].v[0], 61_126_901_165.0);
        assert_eq!(t.get_rows(10, 3, 4, 4).unwrap().cols[0].t, vec![T_BLANK; 3]);
        // aggregate: ints 3r-7 over rows 10..=19, f64 column with blanks, text, mixed
        let a = t.aggregate(0, 10, 19).unwrap();
        assert_eq!((a.count, a.num_count, a.sum, a.min, a.max), (10, 10, 3.0 * 145.0 - 70.0, Some(23.0), Some(50.0)));
        let b = t.aggregate(1, 0, 9).unwrap();
        assert_eq!((b.count, b.num_count), (8, 8)); // rows 0 and 5 are blank
        assert_eq!(t.aggregate(2, 0, 13).unwrap().count, 12); // rows 0 and 7 are blank
        let m = t.aggregate(3, 0, 7).unwrap();
        assert_eq!((m.count, m.num_count, m.sum), (8, 2, 0.0));
        assert_eq!(t.aggregate(4, 0, 999).unwrap(), Aggregate::default());
        fs::remove_dir_all(dir).unwrap();
    }

    /// A table with far more segment files than [`MAX_OPEN_SEGMENTS`] (a big parallel import makes hundreds)
    /// keeps at most that many open, so it works under the 256-descriptor limit of apps started from Finder.
    #[test]
    fn many_segment_files_stay_within_the_handle_cap() {
        let dir = tmp("many");
        let nseg: u32 = 300;
        let mut blocks = Vec::new();
        for n in 0..nseg {
            let mut w = SegmentWriter::create(&dir, n).unwrap();
            let mut cols = vec![ColBuilder::default()];
            cols[0].cells.push(Cell::Num(f64::from(n)));
            let mut b = w.write_block(&mut cols, 1).unwrap();
            w.finish().unwrap();
            b.row0 = u64::from(n);
            blocks.push(b);
        }
        let meta = TableMeta {
            format: FORMAT.into(),
            version: VERSION,
            name: "many".into(),
            rows: u64::from(nseg),
            cols: vec![ColumnMeta { name: "n".into(), ..ColumnMeta::default() }],
            blocks,
            source: None,
            ..TableMeta::default()
        };
        meta.save(&dir).unwrap();
        let t = Table::open(&dir).unwrap();
        let p = t.get_rows(0, nseg as usize, 0, 0).unwrap();
        assert_eq!(p.cols[0].v, (0..nseg).map(f64::from).collect::<Vec<_>>());
        assert!(t.handles.lock().unwrap().len() <= MAX_OPEN_SEGMENTS);
        assert_eq!(t.aggregate(0, 0, u64::from(nseg) - 1).unwrap().sum, f64::from(nseg * (nseg - 1) / 2));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn kinds() {
        let c =
            |mask: u8, nf: Option<&str>| ColumnMeta { nf: nf.map(Into::into), mask, ..ColumnMeta::default() }.kind();
        assert_eq!(c(0, None), "empty");
        assert_eq!(c(1 << T_ERR, None), "mixed");
        assert_eq!(c(1 << T_NUM, None), "number");
        assert_eq!(c(1 << T_NUM, Some("m/d/yyyy")), "date");
        assert_eq!(c((1 << T_TEXT) | 1, None), "text");
        assert_eq!(c((1 << T_TEXT) | (1 << T_NUM), None), "mixed");
    }
}
