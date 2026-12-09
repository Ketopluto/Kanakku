// SPDX-License-Identifier: MIT OR Apache-2.0
//! The page's workbook as the .osheet document holds it: sheets with their cells, styles and layout, the
//! defined names, the document properties.
//!
//! [`Book::emit`] writes exactly what `OX.Native.serializeBytes` writes for the same workbook (the page's
//! v0 `Workbook`): the same keys in the same order, styles numbered in the order the page meets them, cells
//! in chunks of 20,000 per line. [`Book::parse`] reads a document the page wrote, keeping what the file
//! writers need; [`Computed`] carries the values the page calculated (formula results and spilled cells),
//! which a document doesn't hold.

use std::collections::HashMap;

use indexmap::{IndexMap, IndexSet};

use crate::json::{self, write_num, write_str, J};

/// A cell key: `row * 16384 + col`.
pub type Key = u64;

/// Fast hashing for cell keys (integers).
pub type FxBuild = std::hash::BuildHasherDefault<rustc_hash::FxHasher>;
/// A sheet's cells by key, in insertion order (a JavaScript Map).
pub type CellMap = IndexMap<Key, Cell, FxBuild>;
/// Values by cell key.
pub type KeyMap<V> = HashMap<Key, V, FxBuild>;
/// Values by cell key, in insertion order.
pub type KeyIndexMap<V> = IndexMap<Key, V, FxBuild>;

/// The key of (`r`, `c`).
pub const fn key(r: u32, c: u32) -> Key {
    r as u64 * 16384 + c as u64
}

/// The row and column of a key.
#[allow(clippy::cast_possible_truncation)]
pub const fn rc(k: Key) -> (u32, u32) {
    ((k / 16384) as u32, (k % 16384) as u32)
}

/// Rows a sheet holds.
pub const MAX_ROWS: u32 = 1_048_576;
/// Columns a sheet holds.
pub const MAX_COLS: u32 = 16_384;

/// A cell value (a formula's last value is not part of a document).
#[derive(Debug, Clone, PartialEq)]
pub enum Value {
    /// A number (`Infinity` and `NaN` are written as `{"num": ...}`).
    Num(f64),
    /// Text.
    Str(String),
    /// TRUE / FALSE.
    Bool(bool),
    /// An error value, by its code (`#N/A`).
    Err(String),
}

impl Value {
    fn write(&self, out: &mut String) {
        match self {
            Value::Num(n) if n.is_finite() => write_num(out, *n),
            Value::Num(n) => {
                out.push_str("{\"num\":");
                write_str(out, &numfmt::jsnum::js_string(*n));
                out.push('}');
            }
            Value::Str(s) => write_str(out, s),
            Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
            Value::Err(e) => {
                out.push_str("{\"e\":");
                write_str(out, e);
                out.push('}');
            }
        }
    }
    /// A value as a document stores it (`decValue`); `None` for `null`.
    pub fn from_json(j: &J) -> Option<Value> {
        match j {
            J::Null => None,
            J::Num(n) => Some(Value::Num(*n)),
            J::Str(s) => Some(Value::Str(s.clone())),
            J::Bool(b) => Some(Value::Bool(*b)),
            J::Obj(_) => {
                if let Some(e) = j.get("e") {
                    return Some(Value::Err(e.str().unwrap_or("").to_string()));
                }
                if let Some(n) = j.get("num") {
                    return Some(Value::Num(js_number(n.str().unwrap_or(""))));
                }
                None
            }
            J::Arr(_) => None,
        }
    }
}

/// `Number(s)` for the texts a document writes for numbers that aren't finite.
fn js_number(s: &str) -> f64 {
    match s {
        "Infinity" => f64::INFINITY,
        "-Infinity" => f64::NEG_INFINITY,
        _ => s.trim().parse().unwrap_or(f64::NAN),
    }
}

/// A style: its properties with sorted keys, as `OX.Style.intern` keeps them.
pub type Style = Vec<(String, J)>;

/// An index into [`Book::styles`].
pub type StyleId = usize;

/// A style reference on a cell: none, `null` (explicitly no style), or a style.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum CellStyle {
    /// The cell has no `s` field.
    #[default]
    Absent,
    /// `s: null`.
    Null,
    /// A style.
    Id(StyleId),
}

/// A stored cell.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Cell {
    /// Formula text without `=` (as `OX.Formula.toString` writes it).
    pub f: Option<String>,
    /// The value (ignored when `f` is set).
    pub v: Option<Value>,
    /// Style.
    pub s: CellStyle,
    /// Note text.
    pub n: Option<String>,
    /// Text that would read as something else when typed (the apostrophe flag).
    pub q: bool,
}

impl Cell {
    /// Has a formula or a value (`OX.cellHasContent`).
    pub fn has_content(&self) -> bool {
        self.f.is_some() || self.v.is_some()
    }
}

/// A merged range: rows and columns, inclusive. Numbers as the page holds them (a file the page read may give
/// a span past the sheet's edge or backwards; the page keeps it as it is).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rect {
    /// Top row.
    pub r1: f64,
    /// Left column.
    pub c1: f64,
    /// Bottom row.
    pub r2: f64,
    /// Right column.
    pub c2: f64,
}

/// A sheet. The fields are those of the page's `OX.Sheet`, in its order.
#[derive(Debug, Clone)]
pub struct Sheet {
    /// Name.
    pub name: String,
    /// Column widths in pixels.
    pub col_widths: IndexMap<u32, f64>,
    /// Row heights in pixels.
    pub row_heights: IndexMap<u32, f64>,
    /// Rows hidden by hand.
    pub hidden_rows: IndexSet<u32>,
    /// Columns hidden by hand.
    pub hidden_cols: IndexSet<u32>,
    /// Rows hidden by a filter.
    pub filter_hidden: IndexSet<u32>,
    /// Whole-column styles.
    pub col_styles: IndexMap<u32, StyleId>,
    /// Whole-row styles.
    pub row_styles: IndexMap<u32, StyleId>,
    /// Merged ranges.
    pub merges: Vec<Rect>,
    /// Frozen rows.
    pub freeze_rows: f64,
    /// Frozen columns.
    pub freeze_cols: f64,
    /// Default column width.
    pub default_col_width: f64,
    /// Default row height.
    pub default_row_height: f64,
    /// Tab color `#RRGGBB`.
    pub tab_color: Option<String>,
    /// Gridlines shown.
    pub show_grid: bool,
    /// Zoom (1 = 100%).
    pub zoom: f64,
    /// Hidden sheet (set after construction, so written after the constructor's fields).
    pub hidden: Option<bool>,
    /// Page setup (written after `hidden`).
    pub page_setup: Option<J>,
    /// Other properties read from a document, in order (not written by [`Book::emit`]).
    pub other: Vec<(String, J)>,
    /// Cells by key, in the order they were added.
    pub cells: CellMap,
}

impl Sheet {
    /// A new empty sheet, as `new OX.Sheet(wb, name)`.
    pub fn new(name: &str) -> Sheet {
        Sheet {
            name: name.to_string(),
            col_widths: IndexMap::new(),
            row_heights: IndexMap::new(),
            hidden_rows: IndexSet::new(),
            hidden_cols: IndexSet::new(),
            filter_hidden: IndexSet::new(),
            col_styles: IndexMap::new(),
            row_styles: IndexMap::new(),
            merges: Vec::new(),
            freeze_rows: 0.0,
            freeze_cols: 0.0,
            default_col_width: 64.0,
            default_row_height: 20.0,
            tab_color: None,
            show_grid: true,
            zoom: 1.0,
            hidden: None,
            page_setup: None,
            other: Vec::new(),
            cells: CellMap::default(),
        }
    }

    /// The style shown at (r, c): the cell's, else the row's, else the column's (`styleAt`).
    pub fn style_at(&self, r: u32, c: u32) -> Option<StyleId> {
        if let Some(cell) = self.cells.get(&key(r, c)) {
            match cell.s {
                CellStyle::Id(s) => return Some(s),
                CellStyle::Null => return None,
                CellStyle::Absent => {}
            }
        }
        if let Some(&s) = self.row_styles.get(&r) {
            return Some(s);
        }
        self.col_styles.get(&c).copied()
    }
}

/// A defined name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Name {
    /// The name as written.
    pub name: String,
    /// Its formula without `=`.
    pub formula: String,
    /// The sheet it's scoped to.
    pub sheet: Option<String>,
}

/// A workbook.
#[derive(Debug, Clone)]
pub struct Book {
    /// Document properties (`title`, `author`, ...), in order.
    pub props: Vec<(String, J)>,
    /// The active sheet's index.
    pub active_sheet: f64,
    /// `auto` or `manual`.
    pub calc_mode: String,
    /// Other workbook properties read from a document.
    pub other: Vec<(String, J)>,
    /// Styles, by id.
    pub styles: Vec<Style>,
    style_ids: HashMap<String, StyleId>,
    /// Defined names, by key (`scope!NAME`), in the order defined.
    pub names: IndexMap<String, Name>,
    /// Sheets.
    pub sheets: Vec<Sheet>,
}

impl Default for Book {
    fn default() -> Self {
        Book::new()
    }
}

/// A style property kept by `OX.Style.intern` (not null, false or empty text).
fn kept(v: &J) -> bool {
    !matches!(v, J::Null | J::Bool(false)) && !matches!(v, J::Str(s) if s.is_empty())
}

impl Book {
    /// An empty workbook (`new OX.Workbook()`: no sheets).
    pub fn new() -> Book {
        Book {
            props: vec![("title".into(), J::Str(String::new())), ("author".into(), J::Str(String::new()))],
            active_sheet: 0.0,
            calc_mode: "auto".into(),
            other: Vec::new(),
            styles: Vec::new(),
            style_ids: HashMap::new(),
            names: IndexMap::new(),
            sheets: Vec::new(),
        }
    }

    /// Sets a document property.
    pub fn set_prop(&mut self, k: &str, v: J) {
        if let Some(e) = self.props.iter_mut().find(|(x, _)| x == k) {
            e.1 = v;
        } else {
            self.props.push((k.to_string(), v));
        }
    }

    /// `OX.Style.intern`: the shared id of a style with these properties (sorted, empty ones dropped,
    /// `nf: "General"` dropped), or `None` when nothing is left.
    pub fn intern(&mut self, props: Vec<(String, J)>) -> Option<StyleId> {
        let mut clean: Vec<(String, J)> = Vec::with_capacity(props.len());
        for (k, v) in props {
            if let Some(e) = clean.iter_mut().find(|(x, _)| *x == k) {
                e.1 = v;
            } else {
                clean.push((k, v));
            }
        }
        clean.retain(|(k, v)| kept(v) && !(k == "nf" && v.str() == Some("General")));
        if clean.is_empty() {
            return None;
        }
        clean.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
        let k = J::Obj(clean.clone()).to_json();
        if let Some(&id) = self.style_ids.get(&k) {
            return Some(id);
        }
        let id = self.styles.len();
        self.styles.push(clean);
        self.style_ids.insert(k, id);
        Some(id)
    }

    /// `OX.Style.merge(base, patch)`: the base's properties with the patch's set (or removed, for null).
    pub fn merge(&mut self, base: Option<StyleId>, patch: &[(&str, J)]) -> Option<StyleId> {
        let mut o: Vec<(String, J)> = base.map(|b| self.styles[b].clone()).unwrap_or_default();
        for (k, v) in patch {
            if matches!(v, J::Null) {
                o.retain(|(x, _)| x != k);
            } else if let Some(e) = o.iter_mut().find(|(x, _)| x == k) {
                e.1 = v.clone();
            } else {
                o.push(((*k).to_string(), v.clone()));
            }
        }
        self.intern(o)
    }

    /// A style property.
    pub fn style_prop(&self, s: Option<StyleId>, k: &str) -> Option<&J> {
        s.and_then(|s| self.styles[s].iter().find(|(x, _)| x == k).map(|(_, v)| v))
    }

    /// The number format of a style.
    pub fn nf(&self, s: Option<StyleId>) -> Option<&str> {
        self.style_prop(s, "nf").and_then(J::str)
    }

    /// The sheet with this name (any case).
    pub fn sheet_index(&self, name: &str) -> Option<usize> {
        let lo = name.to_lowercase();
        self.sheets.iter().position(|s| s.name.to_lowercase() == lo)
    }

    /// `uniqueSheetName`: `base`, or `base (2)`, `base (3)`... when taken.
    pub fn unique_sheet_name(&self, base: &str) -> String {
        let mut n = 1;
        let mut name = base.to_string();
        while self.sheet_index(&name).is_some() {
            n += 1;
            name = format!("{base} ({n})");
        }
        name
    }

    /// `defineName`: checks the name, parses its formula and stores the name (replacing one with the same
    /// key in place).
    ///
    /// # Errors
    /// The message the page throws (`Invalid name: ...`, or the parser's).
    pub fn define_name(&mut self, name: &str, formula: &str, scope: Option<&str>) -> Result<(), String> {
        let up = name.to_uppercase();
        let valid = {
            let mut cs = name.chars();
            cs.next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_' || c == '\\')
                && cs.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.')
        };
        if !valid || formula::refs::parse_range(name).is_some() || up == "TRUE" || up == "FALSE" || is_r1c1(name) {
            return Err(format!("Invalid name: {name}"));
        }
        let text = formula.strip_prefix('=').unwrap_or(formula);
        let ast = formula::parse(&format!("={text}")).map_err(|e| e.0)?;
        let key = match scope {
            Some(s) => format!("{}!{up}", s.to_lowercase()),
            None => up,
        };
        self.names.insert(
            key,
            Name { name: name.to_string(), formula: ast.to_string(), sheet: scope.map(str::to_string) },
        );
        Ok(())
    }

    /// The document `OX.Native.serializeBytes` writes for this workbook.
    pub fn emit(&self) -> Vec<u8> {
        let mut out = String::with_capacity(1 << 16);
        let mut order: Vec<StyleId> = Vec::new();
        let mut num: Vec<usize> = vec![usize::MAX; self.styles.len()];
        let mut sid = |s: StyleId, order: &mut Vec<StyleId>| -> usize {
            let slot = &mut num[s];
            if *slot == usize::MAX {
                order.push(s);
                *slot = order.len() - 1;
            }
            *slot
        };
        // sheets first: their style maps number styles before the cells do
        let mut sheets = String::new();
        for (i, sh) in self.sheets.iter().enumerate() {
            if i > 0 {
                sheets.push(',');
            }
            sheets.push_str("{\"name\":");
            write_str(&mut sheets, &sh.name);
            sheets.push_str(",\"colWidths\":");
            write_num_map(&mut sheets, &sh.col_widths);
            sheets.push_str(",\"rowHeights\":");
            write_num_map(&mut sheets, &sh.row_heights);
            sheets.push_str(",\"autoRows\":{\"$set\":[]},\"rowLevels\":{\"$map\":[]},\"colLevels\":{\"$map\":[]}");
            sheets.push_str(",\"hiddenRows\":");
            write_set(&mut sheets, &sh.hidden_rows);
            sheets.push_str(",\"hiddenCols\":");
            write_set(&mut sheets, &sh.hidden_cols);
            sheets.push_str(",\"filterHidden\":");
            write_set(&mut sheets, &sh.filter_hidden);
            for (name, m) in [("colStyles", &sh.col_styles), ("rowStyles", &sh.row_styles)] {
                sheets.push_str(",\"");
                sheets.push_str(name);
                sheets.push_str("\":{\"$styles\":[");
                for (j, (k, s)) in m.iter().enumerate() {
                    if j > 0 {
                        sheets.push(',');
                    }
                    sheets.push('[');
                    sheets.push_str(&k.to_string());
                    sheets.push(',');
                    sheets.push_str(&sid(*s, &mut order).to_string());
                    sheets.push(']');
                }
                sheets.push_str("]}");
            }
            sheets.push_str(",\"merges\":[");
            for (j, m) in sh.merges.iter().enumerate() {
                if j > 0 {
                    sheets.push(',');
                }
                sheets.push_str("{\"r1\":");
                write_num(&mut sheets, m.r1);
                sheets.push_str(",\"c1\":");
                write_num(&mut sheets, m.c1);
                sheets.push_str(",\"r2\":");
                write_num(&mut sheets, m.r2);
                sheets.push_str(",\"c2\":");
                write_num(&mut sheets, m.c2);
                sheets.push('}');
            }
            sheets.push_str("],\"freezeRows\":");
            write_num(&mut sheets, sh.freeze_rows);
            sheets.push_str(",\"freezeCols\":");
            write_num(&mut sheets, sh.freeze_cols);
            sheets.push_str(
                ",\"condFormats\":[],\"validations\":[],\"autoFilter\":null,\"tables\":[],\"charts\":[],\"defaultColWidth\":",
            );
            write_num(&mut sheets, sh.default_col_width);
            sheets.push_str(",\"defaultRowHeight\":");
            write_num(&mut sheets, sh.default_row_height);
            sheets.push_str(",\"tabColor\":");
            match &sh.tab_color {
                Some(t) => write_str(&mut sheets, t),
                None => sheets.push_str("null"),
            }
            sheets.push_str(if sh.show_grid { ",\"showGrid\":true" } else { ",\"showGrid\":false" });
            sheets.push_str(",\"zoom\":");
            write_num(&mut sheets, sh.zoom);
            if let Some(h) = sh.hidden {
                sheets.push_str(if h { ",\"hidden\":true" } else { ",\"hidden\":false" });
            }
            if let Some(ps) = &sh.page_setup {
                sheets.push_str(",\"pageSetup\":");
                json::write_enc(&mut sheets, ps);
            }
            sheets.push('}');
        }
        // pass 1: every style a cell uses
        for sh in &self.sheets {
            for c in sh.cells.values() {
                if let CellStyle::Id(s) = c.s {
                    sid(s, &mut order);
                }
            }
        }
        out.push_str("{\"format\":\"opensheet\",\"version\":1,\"props\":");
        json::write_enc(&mut out, &J::Obj(self.props.clone()));
        out.push_str(",\"workbook\":{\"activeSheet\":");
        write_num(&mut out, self.active_sheet);
        out.push_str(",\"calcMode\":");
        write_str(&mut out, &self.calc_mode);
        for (k, v) in &self.other {
            out.push(',');
            write_str(&mut out, k);
            out.push(':');
            json::write_enc(&mut out, v);
        }
        out.push_str("},\"styles\":[");
        for (i, s) in order.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            json::write_enc(&mut out, &J::Obj(self.styles[*s].clone()));
        }
        out.push_str("],\"names\":[");
        for (i, n) in self.names.values().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str("{\"name\":");
            write_str(&mut out, &n.name);
            out.push_str(",\"formula\":");
            write_str(&mut out, &n.formula);
            out.push_str(",\"sheet\":");
            match &n.sheet {
                Some(s) => write_str(&mut out, s),
                None => out.push_str("null"),
            }
            out.push('}');
        }
        out.push_str("],\"sheets\":[");
        out.push_str(&sheets);
        out.push_str("],\"chunks\":[");
        out.reserve(self.sheets.iter().map(|sh| sh.cells.len() * 28).sum());
        let mut first = true;
        for (si, sh) in self.sheets.iter().enumerate() {
            let mut keys: Vec<Key> = sh.cells.keys().copied().collect();
            keys.sort_unstable();
            for part in keys.chunks(20_000) {
                out.push_str(if first { "\n" } else { "\n," });
                first = false;
                out.push_str("{\"s\":");
                out.push_str(&si.to_string());
                out.push_str(",\"cells\":[");
                for (i, k) in part.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    let cell = &sh.cells[k];
                    let (r, c) = rc(*k);
                    out.push('[');
                    json::push_uint(&mut out, u64::from(r));
                    out.push(',');
                    json::push_uint(&mut out, u64::from(c));
                    out.push_str(",{");
                    let mut any = false;
                    let mut sep = |out: &mut String| {
                        if any {
                            out.push(',');
                        }
                        any = true;
                    };
                    if let Some(f) = &cell.f {
                        sep(&mut out);
                        out.push_str("\"f\":");
                        write_str(&mut out, f);
                    } else if let Some(v) = &cell.v {
                        sep(&mut out);
                        out.push_str("\"v\":");
                        v.write(&mut out);
                    }
                    match cell.s {
                        CellStyle::Absent => {}
                        CellStyle::Null => {
                            sep(&mut out);
                            out.push_str("\"s\":-1");
                        }
                        CellStyle::Id(s) => {
                            sep(&mut out);
                            out.push_str("\"s\":");
                            json::push_uint(&mut out, num[s] as u64);
                        }
                    }
                    if let Some(n) = cell.n.as_ref().filter(|n| !n.is_empty()) {
                        sep(&mut out);
                        out.push_str("\"n\":");
                        write_str(&mut out, n);
                    }
                    if cell.q {
                        sep(&mut out);
                        out.push_str("\"q\":1");
                    }
                    out.push_str("}]");
                }
                out.push_str("]}");
            }
        }
        out.push_str("\n]}");
        out.into_bytes()
    }

    /// Reads a document the page wrote (`OX.Native.serializeBytes`).
    ///
    /// # Errors
    /// When it isn't one.
    pub fn parse(bytes: &[u8]) -> Result<Book, String> {
        let b = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes);
        let text = std::str::from_utf8(b).map_err(|e| format!("not UTF-8: {e}"))?;
        let nl = text.find('\n');
        let (header, chunks): (J, Vec<Chunk>) = match nl {
            Some(n) if text[..n].trim_end_matches('\r').ends_with("\"chunks\":[") => {
                let first = text[..n].trim_end_matches('\r');
                let header = json::parse(&format!("{first}]}}")).map_err(|e| e.to_string())?;
                let mut chunks = Vec::new();
                for line in text[n + 1..].split('\n') {
                    let line = line.trim_end_matches('\r');
                    let line = line.strip_prefix(',').unwrap_or(line);
                    if line.is_empty() || line == "]}" {
                        continue;
                    }
                    chunks.push(match fast_chunk(line) {
                        Some((si, cells)) => Chunk::Fast(si, cells),
                        None => Chunk::Tree(json::parse(line).map_err(|e| e.to_string())?),
                    });
                }
                (header, chunks)
            }
            _ => {
                let doc = json::parse(text).map_err(|e| e.to_string())?;
                let chunks = doc.get("chunks").and_then(J::arr).map(<[J]>::to_vec).unwrap_or_default();
                let chunks = chunks.into_iter().map(Chunk::Tree).collect();
                (doc, chunks)
            }
        };
        if header.get("format").and_then(J::str) != Some("opensheet") {
            return Err("Not an Kanakku file".into());
        }
        let mut book = Book::new();
        let mut style_map: Vec<StyleId> = Vec::new();
        for s in header.get("styles").and_then(J::arr).unwrap_or(&[]) {
            let props = if let J::Obj(kv) = s { kv.clone() } else { Vec::new() };
            // a style the page wrote is already interned; an empty one can't be referenced usefully
            let id = book.intern(props).unwrap_or(usize::MAX);
            style_map.push(id);
        }
        let style_of = |j: &J| -> Option<StyleId> {
            let i = j.num()?;
            if i < 0.0 {
                return None;
            }
            #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
            style_map.get(i as usize).copied().filter(|&s| s != usize::MAX)
        };
        for so in header.get("sheets").and_then(J::arr).unwrap_or(&[]) {
            let J::Obj(kv) = so else { continue };
            let mut sh = Sheet::new(so.get("name").and_then(J::str).unwrap_or(""));
            for (k, v) in kv {
                match k.as_str() {
                    "name" => {}
                    "colWidths" => sh.col_widths = num_map(v),
                    "rowHeights" => sh.row_heights = num_map(v),
                    "hiddenRows" => sh.hidden_rows = num_set(v),
                    "hiddenCols" => sh.hidden_cols = num_set(v),
                    "filterHidden" => sh.filter_hidden = num_set(v),
                    "colStyles" | "rowStyles" => {
                        let mut m = IndexMap::new();
                        for p in v.get("$styles").and_then(J::arr).unwrap_or(&[]) {
                            let p = p.arr().unwrap_or(&[]);
                            if let (Some(c), Some(s)) = (p.first().and_then(as_index), p.get(1).and_then(&style_of)) {
                                m.insert(c, s);
                            }
                        }
                        if k == "colStyles" {
                            sh.col_styles = m;
                        } else {
                            sh.row_styles = m;
                        }
                    }
                    "merges" => {
                        sh.merges = v
                            .arr()
                            .unwrap_or(&[])
                            .iter()
                            .filter_map(|m| {
                                Some(Rect {
                                    r1: m.get("r1").and_then(J::num)?,
                                    c1: m.get("c1").and_then(J::num)?,
                                    r2: m.get("r2").and_then(J::num)?,
                                    c2: m.get("c2").and_then(J::num)?,
                                })
                            })
                            .collect();
                    }
                    "freezeRows" => sh.freeze_rows = v.num().unwrap_or(0.0),
                    "freezeCols" => sh.freeze_cols = v.num().unwrap_or(0.0),
                    "defaultColWidth" => sh.default_col_width = v.num().unwrap_or(64.0),
                    "defaultRowHeight" => sh.default_row_height = v.num().unwrap_or(20.0),
                    "tabColor" => sh.tab_color = v.str().map(str::to_string),
                    "showGrid" => sh.show_grid = !matches!(v, J::Bool(false)),
                    "zoom" => sh.zoom = v.num().unwrap_or(1.0),
                    "hidden" => sh.hidden = Some(v.truthy()),
                    "pageSetup" => sh.page_setup = Some(v.clone()),
                    _ => sh.other.push((k.clone(), v.clone())),
                }
            }
            book.sheets.push(sh);
        }
        if book.sheets.is_empty() {
            book.sheets.push(Sheet::new("Sheet1"));
        }
        if let Some(J::Obj(kv)) = header.get("workbook") {
            for (k, v) in kv {
                match k.as_str() {
                    "activeSheet" => book.active_sheet = v.num().unwrap_or(0.0),
                    "calcMode" => book.calc_mode = v.str().unwrap_or("auto").to_string(),
                    _ => book.other.push((k.clone(), v.clone())),
                }
            }
        }
        if let Some(J::Obj(kv)) = header.get("props") {
            for (k, v) in kv {
                book.set_prop(k, v.clone());
            }
        }
        #[allow(clippy::cast_precision_loss)]
        let nsheets = book.sheets.len() as f64;
        if !(book.active_sheet >= 0.0 && book.active_sheet < nsheets) {
            book.active_sheet = 0.0;
        }
        for ch in chunks {
            let ch = match ch {
                Chunk::Fast(si, cells) => {
                    let Some(sh) = book.sheets.get_mut(si) else { continue };
                    sh.cells.reserve(cells.len());
                    for (k, mut cell, s) in cells {
                        if let Some(s) = s {
                            cell.s = match style_of(&J::Num(s)) {
                                Some(id) => CellStyle::Id(id),
                                None => CellStyle::Null,
                            };
                        }
                        sh.cells.insert(k, cell);
                    }
                    continue;
                }
                Chunk::Tree(j) => j,
            };
            let Some(si) = ch.get("s").and_then(as_index) else { continue };
            let Some(sh) = book.sheets.get_mut(si as usize) else { continue };
            for c in ch.get("cells").and_then(J::arr).unwrap_or(&[]) {
                let a = c.arr().unwrap_or(&[]);
                let (Some(r), Some(col), Some(o)) = (a.first().and_then(as_index), a.get(1).and_then(as_index), a.get(2))
                else {
                    continue;
                };
                let mut cell = Cell::default();
                if let Some(f) = o.get("f").and_then(J::str) {
                    cell.f = Some(f.to_string());
                } else if let Some(v) = o.get("v") {
                    cell.v = Value::from_json(v);
                }
                if let Some(s) = o.get("s") {
                    cell.s = match style_of(s) {
                        Some(id) => CellStyle::Id(id),
                        None => CellStyle::Null,
                    };
                }
                if let Some(n) = o.get("n").and_then(J::str).filter(|n| !n.is_empty()) {
                    cell.n = Some(n.to_string());
                }
                cell.q = o.get("q").is_some_and(J::truthy);
                sh.cells.insert(key(r, col), cell);
            }
        }
        for n in header.get("names").and_then(J::arr).unwrap_or(&[]) {
            let (Some(name), Some(f)) = (n.get("name").and_then(J::str), n.get("formula").and_then(J::str)) else {
                continue;
            };
            let sheet = n.get("sheet").and_then(J::str).filter(|s| !s.is_empty());
            let key = match sheet {
                Some(s) => format!("{}!{}", s.to_lowercase(), name.to_uppercase()),
                None => name.to_uppercase(),
            };
            book.names.insert(
                key,
                Name { name: name.to_string(), formula: f.to_string(), sheet: sheet.map(str::to_string) },
            );
        }
        Ok(book)
    }
}

fn is_r1c1(name: &str) -> bool {
    let b = name.as_bytes();
    let mut i = 0;
    if !matches!(b.first(), Some(b'R' | b'r')) {
        return false;
    }
    i += 1;
    while b.get(i).is_some_and(u8::is_ascii_digit) {
        i += 1;
    }
    if !matches!(b.get(i), Some(b'C' | b'c')) {
        return false;
    }
    b[i + 1..].iter().all(u8::is_ascii_digit)
}

fn as_index(j: &J) -> Option<u32> {
    let n = j.num()?;
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    (n >= 0.0 && n.fract() == 0.0 && n < 4_294_967_296.0).then_some(n as u32)
}

fn num_map(v: &J) -> IndexMap<u32, f64> {
    let mut m = IndexMap::new();
    for p in v.get("$map").and_then(J::arr).unwrap_or(&[]) {
        let p = p.arr().unwrap_or(&[]);
        if let (Some(k), Some(x)) = (p.first().and_then(as_index), p.get(1).and_then(J::num)) {
            m.insert(k, x);
        }
    }
    m
}

fn num_set(v: &J) -> IndexSet<u32> {
    v.get("$set").and_then(J::arr).unwrap_or(&[]).iter().filter_map(as_index).collect()
}

fn write_num_map(out: &mut String, m: &IndexMap<u32, f64>) {
    out.push_str("{\"$map\":[");
    for (i, (k, v)) in m.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push('[');
        out.push_str(&k.to_string());
        out.push(',');
        write_num(out, *v);
        out.push(']');
    }
    out.push_str("]}");
}

fn write_set(out: &mut String, s: &IndexSet<u32>) {
    out.push_str("{\"$set\":[");
    for (i, k) in s.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&k.to_string());
    }
    out.push_str("]}");
}

/// Values the page calculated, sent with a document for the file writers: formula results and the cells
/// dynamic arrays spill into (`getValue`), by sheet.
#[derive(Debug, Clone, Default)]
pub struct Computed {
    /// Per sheet: formula cell key -> its value (`None` for no value yet).
    pub formulas: Vec<KeyMap<Option<Value>>>,
    /// Per sheet: spilled cell key -> value.
    pub spills: Vec<KeyIndexMap<Option<Value>>>,
}

impl Computed {
    /// Reads `{"f": [[sheet, key, value], ...], "sp": [[sheet, key, value], ...]}`.
    ///
    /// # Errors
    /// On malformed input.
    pub fn parse(text: &str, sheets: usize) -> Result<Computed, String> {
        let j = json::parse(text).map_err(|e| e.to_string())?;
        let mut c = Computed { formulas: vec![KeyMap::default(); sheets], spills: vec![KeyIndexMap::default(); sheets] };
        for (field, spill) in [("f", false), ("sp", true)] {
            for e in j.get(field).and_then(J::arr).unwrap_or(&[]) {
                let a = e.arr().unwrap_or(&[]);
                let (Some(s), Some(k)) = (a.first().and_then(as_index), a.get(1).and_then(J::num)) else { continue };
                #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
                let k = k as Key;
                let v = a.get(2).and_then(Value::from_json);
                let s = s as usize;
                if s >= sheets {
                    continue;
                }
                if spill {
                    c.spills[s].insert(k, v);
                } else {
                    c.formulas[s].insert(k, v);
                }
            }
        }
        Ok(c)
    }
}

/// A chunk of cells of a document: scanned directly, or (anything unusual) as a JSON tree.
/// A cell as scanned: its key, the cell, and its style number.
type ScannedCell = (Key, Cell, Option<f64>);

enum Chunk {
    Fast(usize, Vec<ScannedCell>),
    Tree(J),
}

/// Scans a chunk line as `OX.Native` writes it (`{"s":i,"cells":[[r,c,{...}],...]}`) without building a tree;
/// `None` for anything else (then the line is read as JSON). The style is left as its number.
fn fast_chunk(line: &str) -> Option<(usize, Vec<ScannedCell>)> {
    let b = line.as_bytes();
    let lit = |i: usize, s: &[u8]| -> Option<usize> { b.get(i..i + s.len()).filter(|x| *x == s).map(|_| i + s.len()) };
    let uint = |mut i: usize| -> Option<(u64, usize)> {
        let start = i;
        let mut n: u64 = 0;
        while i < b.len() && b[i].is_ascii_digit() {
            n = n.checked_mul(10)?.checked_add(u64::from(b[i] - b'0'))?;
            i += 1;
        }
        (i > start && i - start < 16).then_some((n, i))
    };
    let mut i = lit(0, b"{\"s\":")?;
    let (si, j) = uint(i)?;
    i = lit(j, b",\"cells\":[")?;
    let mut cells = Vec::new();
    if b.get(i) == Some(&b']') {
        return (lit(i, b"]}")? == b.len()).then_some((usize::try_from(si).ok()?, cells));
    }
    loop {
        i = lit(i, b"[")?;
        let (r, j) = uint(i)?;
        i = lit(j, b",")?;
        let (c, j) = uint(i)?;
        i = lit(j, b",{")?;
        let mut cell = Cell::default();
        let mut style = None;
        if b.get(i) != Some(&b'}') {
            loop {
                let k = *b.get(i + 1)?;
                i = lit(i + 2, b"\":")?;
                if b.get(i - 4) != Some(&b'"') {
                    return None;
                }
                let (v, j) = json::parse_at(line, i).ok()?;
                i = j;
                match k {
                    b'f' => match v {
                        J::Str(f) => cell.f = Some(f),
                        _ => return None,
                    },
                    b'v' => {
                        cell.v = match v {
                            J::Num(n) => Some(Value::Num(n)),
                            J::Str(t) => Some(Value::Str(t)),
                            J::Bool(x) => Some(Value::Bool(x)),
                            J::Null => None,
                            other => Value::from_json(&other),
                        }
                    }
                    b's' => style = Some(v.num()?),
                    b'n' => cell.n = v.str().filter(|n| !n.is_empty()).map(str::to_string),
                    b'q' => cell.q = v.truthy(),
                    _ => return None,
                }
                match b.get(i) {
                    Some(b',') => i += 1,
                    Some(b'}') => break,
                    _ => return None,
                }
            }
        }
        if cell.f.is_some() {
            cell.v = None;
        }
        i = lit(i, b"}]")?;
        if r >= u64::from(MAX_ROWS) || c >= u64::from(MAX_COLS) {
            return None;
        }
        #[allow(clippy::cast_possible_truncation)]
        cells.push((key(r as u32, c as u32), cell, style));
        match b.get(i) {
            Some(b',') => i += 1,
            Some(b']') => break,
            _ => return None,
        }
    }
    (lit(i, b"]}")? == b.len()).then_some((usize::try_from(si).ok()?, cells))
}

/// Reads what the page sends a file writer (`OX.FilePayload.build`): a document, a NUL byte, then the values
/// it calculated.
///
/// # Errors
/// When either part is malformed.
pub fn parse_payload(bytes: &[u8]) -> Result<(Book, Computed), String> {
    let (doc, rest) = match bytes.iter().position(|&b| b == 0) {
        Some(i) => (&bytes[..i], &bytes[i + 1..]),
        None => (bytes, &b"{}"[..]),
    };
    let book = Book::parse(doc)?;
    let text = std::str::from_utf8(rest).map_err(|e| e.to_string())?;
    let computed = Computed::parse(text, book.sheets.len())?;
    Ok((book, computed))
}

impl Book {
    /// The view of sheet `i` with the page's values.
    pub fn view<'a>(&'a self, i: usize, computed: &'a Computed) -> View<'a> {
        View { book: self, sheet: &self.sheets[i], formulas: computed.formulas.get(i), spills: computed.spills.get(i) }
    }
}

/// A sheet together with what the page calculated for it: what the page's `getValue`, `usedExtent` and
/// `styleAt` answer.
pub struct View<'a> {
    /// The workbook (for styles).
    pub book: &'a Book,
    /// The sheet.
    pub sheet: &'a Sheet,
    /// Formula values.
    pub formulas: Option<&'a KeyMap<Option<Value>>>,
    /// Spilled values.
    pub spills: Option<&'a KeyIndexMap<Option<Value>>>,
}

impl View<'_> {
    /// `getValue(r, c)`.
    pub fn value(&self, r: u32, c: u32) -> Option<&Value> {
        let k = key(r, c);
        if let Some(cell) = self.sheet.cells.get(&k) {
            if cell.f.is_some() {
                return self.formulas.and_then(|m| m.get(&k)).and_then(Option::as_ref);
            }
            if cell.v.is_some() {
                return cell.v.as_ref();
            }
        }
        self.spills.and_then(|m| m.get(&k)).and_then(Option::as_ref)
    }

    /// `usedExtent()`: the last row and column with content (or spilled values), -1 when none.
    pub fn used_extent(&self) -> (i64, i64) {
        let (mut r2, mut c2) = (-1i64, -1i64);
        let mut see = |k: Key| {
            let (r, c) = rc(k);
            r2 = r2.max(i64::from(r));
            c2 = c2.max(i64::from(c));
        };
        for (k, cell) in &self.sheet.cells {
            if cell.has_content() {
                see(*k);
            }
        }
        if let Some(sp) = self.spills {
            for k in sp.keys() {
                see(*k);
            }
        }
        (r2, c2)
    }

    /// `styleAt(r, c)`.
    pub fn style_at(&self, r: u32, c: u32) -> Option<StyleId> {
        self.sheet.style_at(r, c)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn emits_an_empty_workbook_as_the_page_does() {
        let mut b = Book::new();
        b.sheets.push(Sheet::new("Sheet1"));
        let s = String::from_utf8(b.emit()).unwrap_or_default();
        assert_eq!(
            s,
            "{\"format\":\"opensheet\",\"version\":1,\"props\":{\"title\":\"\",\"author\":\"\"},\"workbook\":{\"activeSheet\":0,\"calcMode\":\"auto\"},\"styles\":[],\"names\":[],\"sheets\":[{\"name\":\"Sheet1\",\"colWidths\":{\"$map\":[]},\"rowHeights\":{\"$map\":[]},\"autoRows\":{\"$set\":[]},\"rowLevels\":{\"$map\":[]},\"colLevels\":{\"$map\":[]},\"hiddenRows\":{\"$set\":[]},\"hiddenCols\":{\"$set\":[]},\"filterHidden\":{\"$set\":[]},\"colStyles\":{\"$styles\":[]},\"rowStyles\":{\"$styles\":[]},\"merges\":[],\"freezeRows\":0,\"freezeCols\":0,\"condFormats\":[],\"validations\":[],\"autoFilter\":null,\"tables\":[],\"charts\":[],\"defaultColWidth\":64,\"defaultRowHeight\":20,\"tabColor\":null,\"showGrid\":true,\"zoom\":1}],\"chunks\":[\n]}"
        );
    }

    #[test]
    fn styles_are_interned_and_numbered_by_first_use() {
        let mut b = Book::new();
        let mut sh = Sheet::new("S");
        let bold = b.intern(vec![("b".into(), J::Bool(true))]);
        let nf = b.intern(vec![("nf".into(), J::Str("0%".into())), ("b".into(), J::Bool(false))]);
        assert_eq!(b.intern(vec![("nf".into(), J::Str("General".into()))]), None);
        assert_eq!(b.merge(None, &[("b", J::Bool(true))]), bold);
        sh.cells.insert(key(1, 0), Cell { v: Some(Value::Num(0.5)), s: CellStyle::Id(nf.unwrap_or(0)), ..Cell::default() });
        sh.cells.insert(key(0, 0), Cell { v: Some(Value::Str("x".into())), s: CellStyle::Id(bold.unwrap_or(0)), ..Cell::default() });
        b.sheets.push(sh);
        let s = String::from_utf8(b.emit()).unwrap_or_default();
        assert!(s.contains("\"styles\":[{\"nf\":\"0%\"},{\"b\":true}]"), "{s}");
        assert!(s.ends_with("{\"s\":0,\"cells\":[[0,0,{\"v\":\"x\",\"s\":1}],[1,0,{\"v\":0.5,\"s\":0}]]}\n]}"), "{s}");
        let back = Book::parse(s.as_bytes()).unwrap_or_default();
        assert_eq!(back.sheets[0].cells.len(), 2);
        assert_eq!(back.nf(back.sheets[0].style_at(1, 0)), Some("0%"));
    }
}
