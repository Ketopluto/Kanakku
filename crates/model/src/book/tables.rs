// SPDX-License-Identifier: MIT OR Apache-2.0
//! Excel tables (ListObjects) on normal sheets (v0 `js/core/tables.js`): the model, structured-reference
//! resolution, creating, resizing and converting tables, header and total rows, calculated columns,
//! auto-expansion, table rows and columns inserted and deleted, and how tables follow rows, columns and
//! cells inserted or deleted around them. Filters are in `filter.rs`, table styles in `tstyle.rs`.
//!
//! Structured references are resolved by name when a formula is calculated, so inserting rows never
//! rewrites them; renaming a table or a column does. Every change to a table asks for a full recalculation,
//! as v0's recorded operations do.

// v0's short names (r, c, t, g, ...) are kept so the port reads side by side with tables.js
#![allow(clippy::many_single_char_names)]
// table columns and rows are sheet indices (< 2^20) and offsets within them; totals codes and names compare
// exactly as v0's ===; name searches end (finitely many names are taken); v0's style flags
#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_possible_wrap,
    clippy::cast_sign_loss,
    clippy::float_cmp,
    clippy::maybe_infinite_iter,
    clippy::struct_excessive_bools
)]

use std::collections::BTreeMap;
use std::sync::Arc;

use calc::{Ctx, ErrCode, Value};
use formula::{adjust, Node, Ref, RefKind, StructRef};
use serde_json::{json, Map, Value as Json};

use super::{
    key, overlaps, rc, shift_rect, walk, Axis, Book, Cell, Computed, Content, Direction, InputError, Rect, Style,
    MAX_COLS, MAX_ROWS,
};

/// Rewrites a formula node (node, host sheet, row, column; -1 for defined names), or `None` to keep it.
type Mapper<'a> = dyn Fn(&Node, Option<usize>, i64, i64) -> Option<Node> + 'a;
/// A cell with its calculated state, while it moves.
type Held = (Cell, Option<Computed>);

/// The style a new table gets.
pub const STYLE_DEFAULT: &str = "TableStyleMedium2";

/// SUBTOTAL codes of the totals functions (v0 `TOTALS`, in its order).
const TOTALS: [(&str, f64); 8] = [
    ("average", 101.0),
    ("count", 103.0),
    ("countNums", 102.0),
    ("max", 104.0),
    ("min", 105.0),
    ("sum", 109.0),
    ("stdDev", 107.0),
    ("var", 110.0),
];

/// A table column.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct TableCol {
    /// Its header (unique in the table, case-insensitively).
    pub name: String,
    /// The calculated column's formula as entered in the first data row (`=...`).
    pub calc_formula: Option<String>,
    /// The totals function (`sum`, `average`, ..., or `custom`).
    pub totals_fn: Option<String>,
    /// A label in the totals row.
    pub totals_label: Option<String>,
    /// A custom totals formula (`=...`).
    pub totals_formula: Option<String>,
}

impl TableCol {
    fn named(name: String) -> Self {
        Self { name, ..Self::default() }
    }
}

/// A table.
#[derive(Debug, Clone, PartialEq)]
pub struct Table {
    /// Unique in the workbook.
    pub id: u32,
    /// Unique among tables and defined names, case-insensitively.
    pub name: String,
    /// Header, data and totals rows.
    pub rect: Rect,
    /// It has a header row.
    pub header_row: bool,
    /// It has a totals row.
    pub totals_row: bool,
    /// One per column of `rect`.
    pub columns: Vec<TableCol>,
    /// Column filters by column offset (v0's filter objects).
    pub filters: BTreeMap<u32, Json>,
    /// The table style's name.
    pub style: String,
    /// Banded rows.
    pub banded_rows: bool,
    /// Banded columns.
    pub banded_cols: bool,
    /// The first column stands out.
    pub first_col: bool,
    /// The last column stands out.
    pub last_col: bool,
    /// Filter buttons in the header.
    pub filter_button: bool,
}

/// A table cell's part.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Part {
    /// The header row.
    Header,
    /// The totals row.
    Totals,
    /// The data body.
    Data,
}

/// What a table becomes when cells are inserted or deleted beside or inside it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Plan {
    Move,
    Grow,
    Shrink,
}

fn jbool(v: &Json, default: bool) -> bool {
    v.as_bool().unwrap_or(default)
}

fn jtext(v: &Json) -> Option<String> {
    v.as_str().map(str::to_string)
}

fn jnum(v: &Json) -> u32 {
    v.as_u64().and_then(|x| u32::try_from(x).ok()).unwrap_or(0)
}

/// A rectangle from v0's `{r1, c1, r2, c2}`.
pub(crate) fn rect_json(v: &Json) -> Rect {
    (jnum(&v["r1"]), jnum(&v["c1"]), jnum(&v["r2"]), jnum(&v["c2"]))
}

/// Filters from v0's `{offset: filter}`.
pub(crate) fn filters_json(v: &Json) -> BTreeMap<u32, Json> {
    v.as_object()
        .map(|m| m.iter().filter_map(|(k, f)| k.parse::<u32>().ok().map(|o| (o, f.clone()))).collect())
        .unwrap_or_default()
}

/// Filters as v0 keeps them (keys are text).
pub(crate) fn filters_to_json(f: &BTreeMap<u32, Json>) -> Json {
    Json::Object(f.iter().map(|(k, v)| (k.to_string(), v.clone())).collect::<Map<String, Json>>())
}

impl Table {
    /// A table from v0's object.
    #[must_use]
    pub fn from_json(v: &Json) -> Self {
        let columns = v["columns"]
            .as_array()
            .map(|cs| {
                cs.iter()
                    .map(|c| TableCol {
                        name: jtext(&c["name"]).unwrap_or_default(),
                        calc_formula: jtext(&c["calcFormula"]),
                        totals_fn: jtext(&c["totalsFn"]),
                        totals_label: c["totalsLabel"].as_str().map(str::to_string).or_else(|| {
                            c["totalsLabel"].as_f64().map(numfmt::jsnum::js_string)
                        }),
                        totals_formula: jtext(&c["totalsFormula"]),
                    })
                    .collect()
            })
            .unwrap_or_default();
        Self {
            id: jnum(&v["id"]),
            name: jtext(&v["name"]).unwrap_or_default(),
            rect: rect_json(&v["ref"]),
            header_row: jbool(&v["headerRow"], true),
            totals_row: jbool(&v["totalsRow"], false),
            columns,
            filters: filters_json(&v["filters"]),
            style: jtext(&v["style"]).unwrap_or_else(|| STYLE_DEFAULT.into()),
            banded_rows: jbool(&v["showBandedRows"], false),
            banded_cols: jbool(&v["showBandedColumns"], false),
            first_col: jbool(&v["showFirstColumn"], false),
            last_col: jbool(&v["showLastColumn"], false),
            filter_button: jbool(&v["showFilterButton"], false),
        }
    }

    /// v0's object.
    #[must_use]
    pub fn to_json(&self) -> Json {
        let cols: Vec<Json> = self
            .columns
            .iter()
            .map(|c| {
                json!({ "name": c.name, "calcFormula": c.calc_formula, "totalsFn": c.totals_fn,
                        "totalsLabel": c.totals_label, "totalsFormula": c.totals_formula })
            })
            .collect();
        let (r1, c1, r2, c2) = self.rect;
        json!({
            "id": self.id, "name": self.name, "ref": { "r1": r1, "c1": c1, "r2": r2, "c2": c2 },
            "headerRow": self.header_row, "totalsRow": self.totals_row, "columns": cols, "style": self.style,
            "showBandedRows": self.banded_rows, "showBandedColumns": self.banded_cols,
            "showFirstColumn": self.first_col, "showLastColumn": self.last_col,
            "showFilterButton": self.filter_button, "filters": filters_to_json(&self.filters),
        })
    }

    /// The first and last data rows (v0 `dataRows`; the last is below the first when there are none).
    #[must_use]
    pub fn data_rows(&self) -> (u32, u32) {
        (self.rect.0 + u32::from(self.header_row), self.rect.2.saturating_sub(u32::from(self.totals_row)))
    }

    /// The column called `name` (case-insensitive).
    #[must_use]
    pub fn col_index(&self, name: &str) -> Option<usize> {
        let lo = name.to_lowercase();
        self.columns.iter().position(|c| c.name.to_lowercase() == lo)
    }

    /// The part of the table row `r` is in (v0 `role`).
    #[must_use]
    pub fn part(&self, r: u32) -> Part {
        if self.header_row && r == self.rect.0 {
            Part::Header
        } else if self.totals_row && r == self.rect.2 {
            Part::Totals
        } else {
            Part::Data
        }
    }

    fn contains(&self, r: i64, c: i64) -> bool {
        let (r1, c1, r2, c2) = self.rect;
        r >= i64::from(r1) && r <= i64::from(r2) && c >= i64::from(c1) && c <= i64::from(c2)
    }

    fn names(&self) -> Vec<Option<String>> {
        self.columns.iter().map(|c| Some(c.name.clone())).collect()
    }
}

/// A sheet's AutoFilter: its range (the header row first) and its column filters.
#[derive(Debug, Clone, PartialEq)]
pub struct AutoFilter {
    /// The range, header row included.
    pub rect: Rect,
    /// Column filters by offset.
    pub filters: BTreeMap<u32, Json>,
}

/// v0 `uniqueColName`: `base` if no other column (but `skip`) has it, else `base2`, `base3`, ...; without a
/// base, `Column1`, `Column2`, ...
fn unique_col_name(cols: &[Option<String>], base: Option<&str>, skip: Option<usize>) -> String {
    let taken = |nm: &str| {
        let lo = nm.to_lowercase();
        cols.iter().enumerate().any(|(i, c)| Some(i) != skip && c.as_ref().is_some_and(|c| c.to_lowercase() == lo))
    };
    match base.filter(|b| !b.is_empty()) {
        Some(b) if !taken(b) => b.to_string(),
        Some(b) => (2..).map(|k| format!("{b}{k}")).find(|x| !taken(x)).unwrap_or_default(),
        None => (1..).map(|k| format!("Column{k}")).find(|x| !taken(x)).unwrap_or_default(),
    }
}

/// v0 `textOf(...).trim()` with line breaks as spaces, for a column name.
fn clean_name(s: &str) -> String {
    let mut out = String::new();
    let mut brk = false;
    for ch in s.chars() {
        if ch == '\r' || ch == '\n' {
            if !brk {
                out.push(' ');
            }
            brk = true;
        } else {
            out.push(ch);
            brk = false;
        }
    }
    out.trim().to_string()
}

fn has_sref(ast: &Node) -> bool {
    let mut y = false;
    walk(ast, &mut |n| {
        if matches!(n, Node::SRef(_) | Node::Name(..)) {
            y = true;
        }
    });
    y
}

fn parse_eq(text: &str) -> Option<Node> {
    formula::parse(text.strip_prefix('=').unwrap_or(text)).ok()
}

/// A formula entered at row `from` as if entered at row `to` (v0 `moved`).
fn moved(ast: &Node, from: u32, to: u32) -> String {
    ast.translate(i64::from(to) - i64::from(from), 0).to_string()
}

fn totals_ast(t: &Table, idx: usize, func: &str) -> Option<Node> {
    let code = TOTALS.iter().find(|x| x.0 == func)?.1;
    Some(Node::Fn(
        "SUBTOTAL".into(),
        vec![
            Node::Num(code),
            Node::SRef(StructRef { table: None, items: Vec::new(), c1: Some(t.columns[idx].name.clone()), c2: None }),
        ],
    ))
}

/// The totals function a totals formula is (v0 `totalsFnOf`).
fn totals_fn_of(ast: &Node) -> String {
    if let Node::Fn(name, args) = ast {
        if name == "SUBTOTAL" && args.len() == 2 && matches!(args[1], Node::SRef(_)) {
            if let Node::Num(code) = args[0] {
                if let Some(x) = TOTALS.iter().find(|x| x.1 == code || x.1 == code + 100.0) {
                    return x.0.to_string();
                }
            }
        }
    }
    "custom".into()
}

/// A reference node for a resolved structured reference (v0 `refNode`).
fn ref_node(sheet_name: &str, same_sheet: bool, g: Rect, rel_row: bool) -> Node {
    let (r1, c1, r2, c2) = g;
    Node::Ref(Ref {
        sheet: (!same_sheet).then(|| sheet_name.to_string()),
        r1: i64::from(r1),
        c1: i64::from(c1),
        r2: i64::from(r2),
        c2: i64::from(c2),
        abs: [!rel_row, true, !rel_row, true],
        kind: if r1 == r2 && c1 == c2 { RefKind::Cell } else { RefKind::Range },
    })
}

/// Does structured reference `n` (in a formula at `host`!(r, c)) refer to table `t` on sheet `ts`, whose
/// tables are `all` (an unqualified one means the first table there, v0 `Tables.at`)?
fn targets(n: &StructRef, t: &Table, ts: usize, all: &[Table], host: Option<usize>, r: i64, c: i64) -> bool {
    match &n.table {
        Some(name) => name.to_lowercase() == t.name.to_lowercase(),
        None => host == Some(ts) && all.iter().find(|x| x.contains(r, c)).is_some_and(|x| x.id == t.id),
    }
}

/// Resolves a structured reference against its table (v0 `Tables.resolve` once the table is found).
fn resolve_in(
    t: &Table,
    ts: usize,
    n: &StructRef,
    host: Option<usize>,
    row: Option<u32>,
    loose: bool,
) -> Result<Rect, ErrCode> {
    let (g1, gc1, g2, gc2) = t.rect;
    let (mut c1, mut c2) = (gc1, gc2);
    if let Some(a) = &n.c1 {
        let i = t.col_index(a).ok_or(ErrCode::Ref)?;
        c1 = gc1 + i as u32;
        c2 = c1;
        if let Some(b) = &n.c2 {
            let j = t.col_index(b).ok_or(ErrCode::Ref)?;
            c2 = gc1 + j as u32;
            if c2 < c1 {
                std::mem::swap(&mut c1, &mut c2);
            }
        }
    }
    let (d1, d2) = (i64::from(g1) + i64::from(t.header_row), i64::from(g2) - i64::from(t.totals_row));
    let mut items: Vec<&str> = n.items.clone();
    items.sort_unstable();
    let (r1, r2): (i64, i64) = match items.join(",").as_str() {
        "" | "#Data" => (d1, d2),
        "#All" => (i64::from(g1), i64::from(g2)),
        "#Headers" => {
            if !t.header_row {
                return Err(ErrCode::Ref);
            }
            (i64::from(g1), i64::from(g1))
        }
        "#Totals" => {
            if !t.totals_row {
                return Err(ErrCode::Ref);
            }
            (i64::from(g2), i64::from(g2))
        }
        "#Data,#Headers" => (if t.header_row { i64::from(g1) } else { d1 }, d2),
        "#Data,#Totals" => (d1, if t.totals_row { i64::from(g2) } else { d2 }),
        "#This Row" => {
            if loose {
                (d1, d2)
            } else {
                match row {
                    Some(r) if i64::from(r) >= d1 && i64::from(r) <= d2 && host == Some(ts) => {
                        (i64::from(r), i64::from(r))
                    }
                    _ => return Err(ErrCode::Value),
                }
            }
        }
        _ => return Err(ErrCode::Ref),
    };
    if r2 < r1 || r1 < 0 {
        return Err(ErrCode::Ref);
    }
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)] // rows of the sheet
    Ok((r1 as u32, c1, r2 as u32, c2))
}

impl Book {
    // ----- lookup -----

    /// The table called `name` (case-insensitive): (sheet, index in its tables).
    #[must_use]
    pub fn table_by_name(&self, name: &str) -> Option<(usize, usize)> {
        let lo = name.to_lowercase();
        self.sheets.iter().enumerate().find_map(|(s, sh)| {
            sh.tables.iter().position(|t| t.name.to_lowercase() == lo).map(|i| (s, i))
        })
    }

    /// The table containing (r, c), by index in the sheet's tables (v0 `Tables.at`).
    #[must_use]
    pub fn table_at(&self, sheet: usize, r: u32, c: u32) -> Option<usize> {
        self.sheets[sheet].tables.iter().position(|t| t.contains(i64::from(r), i64::from(c)))
    }

    fn table_index(&self, sheet: usize, id: u32) -> Option<usize> {
        self.sheets[sheet].tables.iter().position(|t| t.id == id)
    }

    /// A structured reference in a formula at `host`!(row, col): the sheet and range it covers (v0
    /// `Tables.resolve`). `loose` reads `#This Row` as the whole data body (precedents of a whole column).
    pub(crate) fn resolve_sref(
        &self,
        n: &StructRef,
        host: Option<usize>,
        row: Option<u32>,
        col: Option<u32>,
        loose: bool,
    ) -> Result<(usize, Rect), ErrCode> {
        let (ts, ti) = match &n.table {
            Some(name) => self.table_by_name(name).ok_or(ErrCode::Ref)?,
            None => match (host, row, col) {
                (Some(h), Some(r), Some(c)) => (h, self.table_at(h, r, c).ok_or(ErrCode::Ref)?),
                _ => return Err(ErrCode::Ref),
            },
        };
        let t = &self.sheets[ts].tables[ti];
        resolve_in(t, ts, n, host, row, loose).map(|g| (ts, g))
    }

    /// The precedent range of a structured reference in a formula at `at` (v0 `Tables.depRange`).
    pub(crate) fn sref_dep(&self, n: &StructRef, host: Option<usize>, at: Option<(u32, u32)>) -> Option<(usize, Rect)> {
        if n.table.is_none() && at.is_none() {
            return None;
        }
        let (row, col) = (at.map(|x| x.0), at.map(|x| x.1));
        match self.resolve_sref(n, host, row, col, at.is_none()) {
            Ok(g) => Some(g),
            Err(ErrCode::Value) => self.resolve_sref(n, host, row, col, true).ok(),
            Err(_) => None,
        }
    }

    /// A table name used as a reference: its data body (v0 `Tables.nameRef`).
    pub(crate) fn table_body(&self, name: &str) -> Option<(usize, Rect)> {
        let (s, i) = self.table_by_name(name)?;
        let t = &self.sheets[s].tables[i];
        let (d1, d2) = t.data_rows();
        Some((s, (d1, t.rect.1, d2, t.rect.3)))
    }

    // ----- names -----

    /// v0 `Tables.isValidName`.
    #[must_use]
    pub fn is_valid_table_name(name: &str) -> bool {
        if name.is_empty() || name.chars().count() > 255 {
            return false;
        }
        let wide = |ch: char| ('\u{C0}'..='\u{FFFF}').contains(&ch);
        let mut chars = name.chars();
        let first_ok = chars.next().is_some_and(|f| f.is_ascii_alphabetic() || f == '_' || f == '\\' || wide(f));
        if !first_ok || !chars.all(|x| x.is_ascii_alphanumeric() || x == '_' || x == '.' || x == '\\' || wide(x)) {
            return false;
        }
        let up = name.to_uppercase();
        if matches!(up.as_str(), "R" | "C" | "TRUE" | "FALSE") {
            return false;
        }
        let r1c1 = up.strip_prefix('R').is_some_and(|rest| {
            let after = rest.trim_start_matches(|x: char| x.is_ascii_digit());
            after.strip_prefix('C').is_some_and(|cols| cols.bytes().all(|x| x.is_ascii_digit()))
        });
        let cellish = {
            let letters = name.bytes().take_while(u8::is_ascii_alphabetic).count();
            (1..=3).contains(&letters)
                && name.len() > letters
                && name.as_bytes()[letters..].iter().all(u8::is_ascii_digit)
        };
        !(r1c1 || cellish || formula::refs::parse_range(name).is_some())
    }

    /// Is `name` a table's (other than table `except`) or a defined name's (v0 `Tables.nameTaken`)?
    fn table_name_taken(&self, name: &str, except: Option<u32>) -> bool {
        if let Some((s, i)) = self.table_by_name(name) {
            if Some(self.sheets[s].tables[i].id) != except {
                return true;
            }
        }
        let up = name.to_uppercase();
        self.defined_names().any(|(_, d)| d.name.to_uppercase() == up)
    }

    fn unique_table_name(&self, base: &str) -> String {
        (1..).map(|n| format!("{base}{n}")).find(|x| !self.table_name_taken(x, None)).unwrap_or_default()
    }

    fn next_table_id(&self) -> u32 {
        self.sheets.iter().flat_map(|s| s.tables.iter().map(|t| t.id)).max().unwrap_or(0) + 1
    }

    // ----- writing -----

    /// Writes what a cell holds keeping its style and note, without inheriting a row or column style (v0
    /// `dput`, inside a structural operation).
    fn dput(&mut self, sheet: usize, r: u32, c: u32, content: Content) {
        let old = self.sheets[sheet].cell(r, c).cloned();
        let (style, unstyled, note) = old.map_or((None, false, None), |o| (o.style, o.unstyled, o.note));
        self.put(sheet, r, c, Some(Cell { content, style, quoted: false, unstyled, note }));
    }

    /// Sets only a cell's style (v0 `dstyle`).
    fn dstyle(&mut self, sheet: usize, r: u32, c: u32, style: Option<Arc<Style>>) {
        let k = key(r, c);
        let comp = self.sheets[sheet].computed.borrow().get(&k).cloned();
        let mut cell = self.sheets[sheet].cell(r, c).cloned().unwrap_or_default();
        cell.style = style;
        cell.unstyled = false;
        self.put(sheet, r, c, Some(cell));
        if let Some(comp) = comp {
            self.sheets[sheet].computed.borrow_mut().insert(k, comp);
        }
    }

    /// Writes a formula or constant, as v0's `putCell` (`direct`: as `dput`).
    fn write(&mut self, sheet: usize, r: u32, c: u32, content: Content, direct: bool) {
        if direct {
            self.dput(sheet, r, c, content);
        } else {
            self.put_content(sheet, r, c, content);
        }
    }

    /// Puts a cell at a key as is, with its calculated state (v0 `sheet.cells.set` of a moved cell).
    fn place(&mut self, sheet: usize, k: u64, cell: Cell, comp: Option<Computed>) {
        let (r, c) = rc(k);
        self.put(sheet, r, c, Some(cell));
        if let Some(x) = comp {
            self.sheets[sheet].computed.borrow_mut().insert(k, x);
        }
    }

    /// Replaces a table (by id) with `t`.
    fn set_table(&mut self, sheet: usize, t: Table) {
        self.structure_changed();
        if let Some(i) = self.table_index(sheet, t.id) {
            self.sheets[sheet].tables[i] = t;
        }
    }

    /// Applies `mapper(node, host sheet, row, col)` to every formula and defined name using a structured
    /// reference or a name (v0 `rewriteFormulas`).
    fn rewrite_formulas(&mut self, mapper: &Mapper<'_>) {
        for s in 0..self.sheets.len() {
            let mut upd: Vec<(u64, u64, Cell)> = Vec::new();
            for (k, (seq, cell)) in &self.sheets[s].cells {
                let Content::Formula(ast) = &cell.content else { continue };
                if !has_sref(ast) {
                    continue;
                }
                let (r, c) = rc(*k);
                let changed = std::cell::Cell::new(false);
                let out = ast.map(&|n| {
                    let m = mapper(n, Some(s), i64::from(r), i64::from(c));
                    if m.is_some() {
                        changed.set(true);
                    }
                    m
                });
                if changed.get() {
                    let mut nc = cell.clone();
                    nc.content = Content::Formula(Arc::new(out));
                    upd.push((*seq, *k, nc));
                }
            }
            upd.sort_unstable_by_key(|x| x.0);
            for (_, k, cell) in upd {
                let (r, c) = rc(k);
                self.put(s, r, c, Some(cell));
            }
        }
        let keys: Vec<String> = self.names.keys().cloned().collect();
        for k in keys {
            let def = &self.names[&k];
            if !has_sref(&def.ast) {
                continue;
            }
            let host = def.sheet.as_deref().and_then(|n| self.sheet_by_name(n));
            let changed = std::cell::Cell::new(false);
            let out = def.ast.map(&|n| {
                let m = mapper(n, host, -1, -1);
                if m.is_some() {
                    changed.set(true);
                }
                m
            });
            if changed.get() {
                if let Some(d) = self.names.get_mut(&k) {
                    d.ast = Arc::new(out);
                }
            }
        }
        self.structure_changed();
    }

    /// Moves the cells of columns `c1..=c2` at rows from `r` down by `n`, references following (v0
    /// `shiftBlockDown`, inside a structural operation).
    fn shift_block_down(&mut self, sheet: usize, r: u32, c1: u32, c2: u32, n: u32) {
        let mut moving: Vec<(u64, u64)> = self.sheets[sheet]
            .cells
            .iter()
            .filter(|(k, _)| {
                let (rr, cc) = rc(**k);
                cc >= c1 && cc <= c2 && rr >= r
            })
            .map(|(k, (seq, _))| (*seq, *k))
            .collect();
        moving.sort_unstable();
        let mut taken = Vec::with_capacity(moving.len());
        for (_, k) in &moving {
            let sh = &mut self.sheets[sheet];
            let cell = sh.cells.remove(k).map(|x| x.1);
            let comp = sh.computed.borrow_mut().remove(k);
            taken.push((*k, cell, comp));
        }
        for (k, cell, comp) in taken {
            let (rr, cc) = rc(k);
            if rr + n < MAX_ROWS {
                if let Some(cell) = cell {
                    self.place(sheet, key(rr + n, cc), cell, comp);
                }
            }
        }
        let name = self.sheets[sheet].name.clone();
        let mv = adjust::Move {
            sheet: &name,
            rect: (i64::from(r), i64::from(c1), i64::from(MAX_ROWS - 1 - n), i64::from(c2)),
            dr: i64::from(n),
            dc: 0,
            to_sheet: None,
        };
        self.move_refs(&mv);
        self.structure_changed();
    }

    /// Rewrites every formula's references inside a moved block (v0 `adjustForMove` over all sheets).
    fn move_refs(&mut self, mv: &adjust::Move<'_>) {
        for other in &mut self.sheets {
            let host = other.name.clone();
            for (_, cell) in other.cells.values_mut() {
                let Content::Formula(ast) = &cell.content else { continue };
                let (g, changed) = adjust::for_move(ast, &host, mv);
                if changed {
                    cell.content = Content::Formula(Arc::new(g));
                }
            }
        }
    }

    fn table_formula_at(&self, sheet: usize, r: u32, c: u32) -> Option<Arc<Node>> {
        match &self.sheets[sheet].cell(r, c)?.content {
            Content::Formula(a) => Some(Arc::clone(a)),
            _ => None,
        }
    }

    // ----- creating -----

    /// Creates a table over `rect` (v0 `Tables.create`); without headers the data moves down a row for a
    /// header row. Returns its id.
    ///
    /// # Errors
    /// Overlapping another table or merged cells, too large, or a name that isn't available.
    pub fn create_table(
        &mut self,
        sheet: usize,
        rect: Rect,
        has_headers: bool,
        name: Option<&str>,
        style: Option<&str>,
    ) -> Result<u32, InputError> {
        self.structural(|b| b.create_table_inner(sheet, rect, has_headers, name, style))
    }

    fn create_table_inner(
        &mut self,
        sheet: usize,
        rect: Rect,
        has_headers: bool,
        name: Option<&str>,
        style: Option<&str>,
    ) -> Result<u32, InputError> {
        let (r1, c1, mut r2, c2) = rect;
        if c2 - c1 > MAX_COLS - 1 || r2 >= MAX_ROWS {
            return Err(InputError("The table range is too large.".into()));
        }
        if self.sheets[sheet].tables.iter().any(|t| overlaps(t.rect, rect)) {
            return Err(InputError("A table can't overlap another table.".into()));
        }
        if self.sheets[sheet].merges.iter().any(|m| overlaps(*m, rect)) {
            return Err(InputError("A table can't contain merged cells. Unmerge the cells first.".into()));
        }
        if !has_headers && r2 + 1 >= MAX_ROWS {
            return Err(InputError("There is no room to add a header row.".into()));
        }
        let name = name.filter(|n| !n.is_empty()).map_or_else(|| self.unique_table_name("Table"), str::to_string);
        if !Self::is_valid_table_name(&name) || self.table_name_taken(&name, None) {
            return Err(InputError(format!("The name \"{name}\" is not available.")));
        }
        self.structure_changed();
        if !has_headers {
            self.shift_block_down(sheet, r1, c1, c2, 1);
            r2 += 1;
        }
        if r2 == r1 {
            r2 += 1;
        }
        let mut cols: Vec<Option<String>> = Vec::new();
        for c in c1..=c2 {
            let txt = if has_headers { clean_name(self.display_text(sheet, r1, c).trim()) } else { String::new() };
            let nm = unique_col_name(&cols, Some(&txt), None);
            cols.push(Some(nm.clone()));
            self.dput(sheet, r1, c, Content::Value(Value::text(&nm)));
        }
        let rect = (r1, c1, r2, c2);
        if self.sheets[sheet].auto_filter.as_ref().is_some_and(|af| overlaps(af.rect, rect)) {
            self.sheets[sheet].auto_filter = None;
            self.sheets[sheet].filtered_rows.clear();
        }
        let id = self.next_table_id();
        self.sheets[sheet].tables.push(Table {
            id,
            name,
            rect,
            header_row: true,
            totals_row: false,
            columns: cols.into_iter().map(|c| TableCol::named(c.unwrap_or_default())).collect(),
            filters: BTreeMap::new(),
            style: style.unwrap_or(STYLE_DEFAULT).to_string(),
            banded_rows: true,
            banded_cols: false,
            first_col: false,
            last_col: false,
            filter_button: true,
        });
        Ok(id)
    }

    /// Renames table `id` on `sheet`; formulas and names using the old name follow (v0 `Tables.rename`).
    ///
    /// # Errors
    /// An invalid or taken name.
    pub fn rename_table(&mut self, sheet: usize, id: u32, new_name: &str) -> Result<(), InputError> {
        let Some(ti) = self.table_index(sheet, id) else { return Ok(()) };
        let new_name = new_name.trim().to_string();
        let old = self.sheets[sheet].tables[ti].name.clone();
        if new_name == old {
            return Ok(());
        }
        if !Self::is_valid_table_name(&new_name) {
            return Err(InputError(format!("\"{new_name}\" is not a valid table name. Names start with a letter or underscore and contain no spaces or special characters, and can't look like a cell reference.")));
        }
        if self.table_name_taken(&new_name, Some(id)) {
            return Err(InputError(format!("The name \"{new_name}\" is already in use. Enter a unique name.")));
        }
        let lo = old.to_lowercase();
        self.rewrite_formulas(&|n, _, _, _| match n {
            Node::SRef(s) if s.table.as_ref().is_some_and(|t| t.to_lowercase() == lo) => {
                Some(Node::SRef(StructRef { table: Some(new_name.clone()), ..s.clone() }))
            }
            Node::Name(nm, None) if nm.to_lowercase() == lo => Some(Node::Name(new_name.clone(), None)),
            _ => None,
        });
        let mut t = self.sheets[sheet].tables[ti].clone();
        t.name = new_name;
        self.set_table(sheet, t);
        Ok(())
    }

    /// Renames column `idx` of table `t`, rewriting references to it; returns the table's new columns (v0
    /// `renameColumn`).
    fn rename_column(&mut self, sheet: usize, t: &Table, idx: usize, new_name: &str) -> Vec<TableCol> {
        let lo = t.columns[idx].name.to_lowercase();
        let all = self.sheets[sheet].tables.clone();
        let fix = |n: &Node, host: Option<usize>, r: i64, c: i64| -> Option<Node> {
            let Node::SRef(s) = n else { return None };
            if !targets(s, t, sheet, &all, host, r, c) {
                return None;
            }
            let hit = |x: &Option<String>| x.as_ref().is_some_and(|x| x.to_lowercase() == lo);
            if !hit(&s.c1) && !hit(&s.c2) {
                return None;
            }
            let mut m = s.clone();
            if hit(&s.c1) {
                m.c1 = Some(new_name.to_string());
            }
            if hit(&s.c2) {
                m.c2 = Some(new_name.to_string());
            }
            Some(Node::SRef(m))
        };
        self.rewrite_formulas(&fix);
        let (d1, _) = t.data_rows();
        t.columns
            .iter()
            .enumerate()
            .map(|(i, col)| {
                if i == idx {
                    return TableCol { name: new_name.to_string(), ..col.clone() };
                }
                let Some(cf) = &col.calc_formula else { return col.clone() };
                let Some(ast) = parse_eq(cf) else { return col.clone() };
                let changed = std::cell::Cell::new(false);
                let out = ast.map(&|n| {
                    let m = fix(n, Some(sheet), i64::from(d1), i64::from(t.rect.1) + i as i64);
                    if m.is_some() {
                        changed.set(true);
                    }
                    m
                });
                if changed.get() {
                    TableCol { calc_formula: Some(format!("={out}")), ..col.clone() }
                } else {
                    col.clone()
                }
            })
            .collect()
    }

    // ----- calculated columns -----

    /// The formula a calculated column copies: the nearest formula in its data body, else the stored one
    /// (v0 `calcTemplate`).
    fn calc_template(&self, sheet: usize, t: &Table, idx: usize, near: i64) -> Option<(Node, u32)> {
        let cf = t.columns.get(idx)?.calc_formula.as_ref()?;
        let (d1, d2) = t.data_rows();
        let c = t.rect.1 + idx as u32;
        let (lo, hi) = (i64::from(d1), i64::from(d2));
        for dist in 0..=(hi - lo + 1).max(0) {
            for x in [near - dist, near + dist] {
                if x >= lo && x <= hi {
                    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)] // a data row
                    let row = x as u32;
                    if let Some(f) = self.table_formula_at(sheet, row, c) {
                        return Some(((*f).clone(), row));
                    }
                }
            }
        }
        parse_eq(cf).map(|a| (a, d1))
    }

    /// Fills calculated columns into the empty cells of rows `r1..=r2` (v0 `fillCalcRows`).
    fn fill_calc_rows(&mut self, sheet: usize, t: &Table, r1: u32, r2: u32, direct: bool) {
        for i in 0..t.columns.len() {
            if t.columns[i].calc_formula.is_none() {
                continue;
            }
            let Some((ast, row)) = self.calc_template(sheet, t, i, i64::from(r1) - 1) else { continue };
            let c = t.rect.1 + i as u32;
            for r in r1..=r2 {
                if r == row || self.sheets[sheet].cell(r, c).is_some_and(Cell::has_content) {
                    continue;
                }
                let f = ast.translate(i64::from(r) - i64::from(row), 0);
                self.write(sheet, r, c, Content::Formula(Arc::new(f)), direct);
            }
        }
    }

    /// After a formula was typed at (r, c) of a table column whose other data cells are empty (or hold its
    /// calculated formula): fills the whole column (v0 `Tables.applyCalculatedColumn`). Returns whether it
    /// did.
    pub fn apply_calculated_column(&mut self, sheet: usize, r: u32, c: u32) -> bool {
        let Some(ti) = self.table_at(sheet, r, c) else { return false };
        let t = self.sheets[sheet].tables[ti].clone();
        if t.part(r) != Part::Data {
            return false;
        }
        let Some(ast) = self.table_formula_at(sheet, r, c) else { return false };
        let idx = (c - t.rect.1) as usize;
        let col = &t.columns[idx];
        let (d1, d2) = t.data_rows();
        let typed = ast.to_string();
        let (mut fill, mut needed) = (true, false);
        for rr in d1..=d2 {
            if rr == r {
                continue;
            }
            let cell = self.sheets[sheet].cell(rr, c);
            let Some(cell) = cell.filter(|x| x.has_content()) else {
                needed = true;
                continue;
            };
            let Content::Formula(f) = &cell.content else {
                fill = false;
                break;
            };
            if col.calc_formula.is_none() {
                fill = false;
                break;
            }
            if moved(f, rr, r) != typed {
                needed = true;
            }
        }
        if !fill {
            return false;
        }
        let text = format!("={}", moved(&ast, r, d1));
        if !needed && col.calc_formula.as_deref() == Some(text.as_str()) {
            return false;
        }
        for rr in d1..=d2 {
            if rr != r {
                let f = ast.translate(i64::from(rr) - i64::from(r), 0);
                self.put_content(sheet, rr, c, Content::Formula(Arc::new(f)));
            }
        }
        let mut nt = t;
        nt.columns[idx].calc_formula = Some(text);
        self.set_table(sheet, nt);
        true
    }

    /// Typing directly below or right of a table extends it (v0 `Tables.autoExpand`). Returns whether it did.
    pub fn auto_expand(&mut self, sheet: usize, r: u32, c: u32) -> bool {
        if self.sheets[sheet].tables.is_empty() {
            return false;
        }
        if matches!(self.value(sheet, r, c), Value::Blank) && self.table_formula_at(sheet, r, c).is_none() {
            return false;
        }
        if self.table_at(sheet, r, c).is_some() {
            return false;
        }
        let tables = self.sheets[sheet].tables.clone();
        for t in &tables {
            let g = t.rect;
            let (nref, down) = if r == g.2 + 1 && c >= g.1 && c <= g.3 && !t.totals_row {
                ((g.0, g.1, g.2 + 1, g.3), true)
            } else if c == g.3 + 1 && r >= g.0 && r <= g.2 - u32::from(t.totals_row) && c < MAX_COLS {
                ((g.0, g.1, g.2, g.3 + 1), false)
            } else {
                continue;
            };
            if tables.iter().any(|o| o.id != t.id && overlaps(o.rect, nref)) {
                continue;
            }
            if self.sheets[sheet].merges.iter().any(|m| overlaps(*m, nref) && !overlaps(*m, g)) {
                continue;
            }
            let mut nt = t.clone();
            nt.rect = nref;
            if down {
                for cc in g.1..=g.3 {
                    let above = self.sheets[sheet].cell(g.2, cc).and_then(|x| x.style.clone());
                    let cur = self.sheets[sheet].cell(r, cc).is_some_and(|x| x.style.is_some());
                    if let (Some(st), false) = (above, cur) {
                        self.set_style(sheet, r, cc, Some(st));
                    }
                }
                self.fill_calc_rows(sheet, &nt, r, r, false);
            } else {
                let nm = if t.header_row { clean_name(self.display_text(sheet, g.0, c).trim()) } else { String::new() };
                let nm = unique_col_name(&t.names(), Some(&nm), None);
                nt.columns.push(TableCol::named(nm.clone()));
                if t.header_row {
                    self.put_content(sheet, g.0, c, Content::Value(Value::text(&nm)));
                }
            }
            self.set_table(sheet, nt);
            return true;
        }
        false
    }

    /// What Excel does after a value is typed into one cell (v0's typing hook): auto-expansion, then a
    /// calculated column, each its own step. Recalculate before (values decide) and after.
    pub fn after_typing(&mut self, sheet: usize, r: u32, c: u32) {
        if self.sheets[sheet].tables.is_empty() {
            return;
        }
        if self.auto_expand(sheet, r, c) {
            self.commit();
        }
        if self.apply_calculated_column(sheet, r, c) {
            self.commit();
        }
    }

    // ----- header and totals cells -----

    /// v0's table pre-commit hook: a header cell edited renames its column (formulas follow), a totals cell
    /// edited is remembered as the column's totals function or label.
    pub(crate) fn table_edits(&mut self, cells: &[(usize, u64)]) {
        let mut work: Vec<(usize, u32, u32, u32, Part)> = Vec::new();
        for &(s, k) in cells {
            if s >= self.sheets.len() || self.sheets[s].tables.is_empty() {
                continue;
            }
            let (r, c) = rc(k);
            let Some(ti) = self.table_at(s, r, c) else { continue };
            let t = &self.sheets[s].tables[ti];
            let part = t.part(r);
            if part != Part::Data {
                work.push((s, t.id, r, c, part));
            }
        }
        if work.len() > 5000 {
            return;
        }
        for (s, id, r, c, part) in work {
            let Some(ti) = self.table_index(s, id) else { continue };
            let t = self.sheets[s].tables[ti].clone();
            if t.part(r) != part || c < t.rect.1 || c > t.rect.3 {
                continue;
            }
            let idx = (c - t.rect.1) as usize;
            let cell = self.sheets[s].cell(r, c).cloned();
            if part == Part::Header {
                let v = match cell.as_ref().map(|x| &x.content) {
                    Some(Content::Formula(f)) => {
                        let ctx = Ctx::new(self, s, r, c);
                        match ctx.finalize(ctx.eval(f)) {
                            Value::Arr(m) => m.get(0, 0).clone(),
                            v => v,
                        }
                    }
                    Some(Content::Value(v)) => v.clone(),
                    _ => Value::Blank,
                };
                let text = match &v {
                    Value::Blank => String::new(),
                    Value::Err(e) => e.text().to_string(),
                    v => {
                        let nf = cell.as_ref().and_then(|x| x.style.as_ref()).and_then(|s| s.nf()).unwrap_or("General");
                        numfmt::format::format(super::ops::fmt_value(v), nf).text
                    }
                };
                let name = unique_col_name(&t.names(), Some(&clean_name(&text)), Some(idx));
                let same = cell.as_ref().is_some_and(|x| matches!(&x.content, Content::Value(Value::Text(t)) if **t == *name));
                if !same {
                    self.put_content(s, r, c, Content::Value(Value::text(&name)));
                }
                if name != t.columns[idx].name {
                    let cols = self.rename_column(s, &t, idx, &name);
                    let Some(ti) = self.table_index(s, id) else { continue };
                    let mut nt = self.sheets[s].tables[ti].clone();
                    nt.columns = cols;
                    self.set_table(s, nt);
                }
            } else {
                let col = &t.columns[idx];
                // an emptied cell clears the function and label but keeps a custom formula (v0's patch)
                let patch: (Option<String>, Option<String>, Option<String>) = match cell.as_ref() {
                    Some(x) if x.has_content() => match &x.content {
                        Content::Formula(f) => {
                            let func = totals_fn_of(f);
                            let custom = (func == "custom").then(|| format!("={f}"));
                            (Some(func), None, custom)
                        }
                        Content::Value(v) => (None, Some(js_text(v)), None),
                        Content::Empty => (None, None, col.totals_formula.clone()),
                    },
                    _ => (None, None, col.totals_formula.clone()),
                };
                if col.totals_fn != patch.0 || col.totals_label != patch.1 || col.totals_formula != patch.2 {
                    let mut nt = t.clone();
                    nt.columns[idx].totals_fn = patch.0;
                    nt.columns[idx].totals_label = patch.1;
                    nt.columns[idx].totals_formula = patch.2;
                    self.set_table(s, nt);
                }
            }
        }
    }

    // ----- totals and header rows -----

    /// Sets column `idx`'s totals function (`none` clears it) (v0 `Tables.setTotalsFn`).
    pub fn set_totals_fn(&mut self, sheet: usize, id: u32, idx: usize, func: &str) {
        let Some(ti) = self.table_index(sheet, id) else { return };
        let t = self.sheets[sheet].tables[ti].clone();
        if !t.totals_row || idx >= t.columns.len() {
            return;
        }
        let (r, c) = (t.rect.2, t.rect.1 + idx as u32);
        let a = totals_ast(&t, idx, func);
        let has = a.is_some();
        match a {
            Some(a) => self.put_content(sheet, r, c, Content::Formula(Arc::new(a))),
            None => self.put_content(sheet, r, c, Content::Empty),
        }
        let Some(ti) = self.table_index(sheet, id) else { return };
        let mut nt = self.sheets[sheet].tables[ti].clone();
        nt.columns[idx].totals_fn = has.then(|| func.to_string());
        nt.columns[idx].totals_label = None;
        nt.columns[idx].totals_formula = None;
        self.set_table(sheet, nt);
    }

    fn is_numeric_column(&self, sheet: usize, t: &Table, idx: usize) -> bool {
        let (d1, d2) = t.data_rows();
        let c = t.rect.1 + idx as u32;
        let (mut n, mut s) = (0, 0);
        for r in d1..=d2.min(d1 + 500) {
            match self.value(sheet, r, c) {
                Value::Num(_) => n += 1,
                Value::Blank => {}
                Value::Text(t) if t.is_empty() => {}
                _ => s += 1,
            }
        }
        n > 0 && n >= s
    }

    fn write_totals(&mut self, sheet: usize, t: &Table, direct: bool) {
        let r = t.rect.2;
        for (i, col) in t.columns.iter().enumerate() {
            let c = t.rect.1 + i as u32;
            if col.totals_fn.as_deref() == Some("custom") {
                if let Some(a) = col.totals_formula.as_deref().and_then(parse_eq) {
                    self.write(sheet, r, c, Content::Formula(Arc::new(a)), direct);
                    continue;
                }
            }
            let a = col.totals_fn.as_deref().and_then(|f| totals_ast(t, i, f));
            let content = match (a, &col.totals_label) {
                (Some(a), _) => Content::Formula(Arc::new(a)),
                (None, Some(l)) if !l.is_empty() => Content::Value(Value::text(l)),
                _ => Content::Empty,
            };
            self.write(sheet, r, c, content, direct);
        }
    }

    /// Turns the totals row on (taking the row below, whose content moves down) or off (v0
    /// `Tables.setTotalsRow`).
    ///
    /// # Errors
    /// No room below the table.
    pub fn set_totals_row(&mut self, sheet: usize, id: u32, on: bool) -> Result<(), InputError> {
        self.structural(|b| b.set_totals_row_inner(sheet, id, on))
    }

    fn set_totals_row_inner(&mut self, sheet: usize, id: u32, on: bool) -> Result<(), InputError> {
        let Some(ti) = self.table_index(sheet, id) else { return Ok(()) };
        let cur = self.sheets[sheet].tables[ti].clone();
        if cur.totals_row == on {
            return Ok(());
        }
        self.structure_changed();
        let g = cur.rect;
        let mut nt = cur.clone();
        if on {
            if g.2 + 1 >= MAX_ROWS {
                return Err(InputError("There is no room for a total row.".into()));
            }
            let busy = (g.1..=g.3).any(|c| self.sheets[sheet].cell(g.2 + 1, c).is_some_and(Cell::has_content));
            if busy {
                self.shift_block_down(sheet, g.2 + 1, g.1, g.3, 1);
            }
            if !cur.columns.iter().any(|c| c.totals_fn.is_some() || c.totals_label.as_deref().is_some_and(|l| !l.is_empty())) {
                let last = cur.columns.len() - 1;
                nt.columns[last].totals_fn =
                    Some(if self.is_numeric_column(sheet, &cur, last) { "sum" } else { "count" }.into());
                if last > 0 {
                    nt.columns[0].totals_label = Some("Total".into());
                }
            }
            nt.rect = (g.0, g.1, g.2 + 1, g.3);
            nt.totals_row = true;
            self.write_totals(sheet, &nt, true);
            for i in 0..nt.columns.len() {
                let c = g.1 + i as u32;
                let nf = self.sheets[sheet]
                    .cell(g.2, c)
                    .and_then(|x| x.style.as_ref())
                    .and_then(|s| s.get("nf").cloned())
                    .filter(|v| !v.is_null() && v.as_str() != Some(""));
                let has = self.sheets[sheet].cell(g.2 + 1, c).is_some_and(|x| x.style.is_some());
                if let (Some(nf), false) = (nf, has) {
                    self.dstyle(sheet, g.2 + 1, c, Style::one("nf", nf));
                }
            }
        } else {
            for c in g.1..=g.3 {
                self.dput(sheet, g.2, c, Content::Empty);
            }
            nt.rect = (g.0, g.1, g.2 - 1, g.3);
            nt.totals_row = false;
        }
        self.set_table(sheet, nt);
        Ok(())
    }

    /// Turns the header row on (taking the row above, or moving the table down a row when that is used) or
    /// off (v0 `Tables.setHeaderRow`).
    pub fn set_header_row(&mut self, sheet: usize, id: u32, on: bool) {
        self.structural(|b| b.set_header_row_inner(sheet, id, on));
    }

    fn set_header_row_inner(&mut self, sheet: usize, id: u32, on: bool) {
        let Some(ti) = self.table_index(sheet, id) else { return };
        let cur = self.sheets[sheet].tables[ti].clone();
        if cur.header_row == on {
            return;
        }
        self.structure_changed();
        let g = cur.rect;
        let mut nt = cur.clone();
        if on {
            let busy =
                g.0 == 0 || (g.1..=g.3).any(|c| self.sheets[sheet].cell(g.0 - 1, c).is_some_and(Cell::has_content));
            let (r1, r2) = if busy {
                self.shift_block_down(sheet, g.0, g.1, g.3, 1);
                (g.0, g.2 + 1)
            } else {
                (g.0 - 1, g.2)
            };
            nt.rect = (r1, g.1, r2, g.3);
            nt.header_row = true;
            for (i, col) in cur.columns.iter().enumerate() {
                self.dput(sheet, r1, g.1 + i as u32, Content::Value(Value::text(&col.name)));
            }
        } else {
            for c in g.1..=g.3 {
                self.dput(sheet, g.0, c, Content::Empty);
            }
            nt.rect = (g.0 + 1, g.1, g.2, g.3);
            nt.header_row = false;
            nt.filters.clear();
            nt.filter_button = false;
        }
        self.set_table(sheet, nt);
    }

    /// Sets a style option (`showBandedRows`, ..., `showFilterButton`) or the style name (`style`) (v0
    /// `Tables.setOption`); turning filter buttons off clears the filters.
    pub fn set_table_option(&mut self, sheet: usize, id: u32, key_name: &str, value: &Json) {
        let Some(ti) = self.table_index(sheet, id) else { return };
        let mut nt = self.sheets[sheet].tables[ti].clone();
        let had_filters = !nt.filters.is_empty();
        let on = value.as_bool().unwrap_or(false);
        match key_name {
            "style" => nt.style = value.as_str().unwrap_or("").to_string(),
            "showBandedRows" => nt.banded_rows = on,
            "showBandedColumns" => nt.banded_cols = on,
            "showFirstColumn" => nt.first_col = on,
            "showLastColumn" => nt.last_col = on,
            "showFilterButton" => {
                nt.filter_button = on;
                if !on {
                    nt.filters.clear();
                }
            }
            _ => return,
        }
        self.set_table(sheet, nt);
        if key_name == "showFilterButton" && !on && had_filters {
            self.apply_filter(sheet);
        }
    }

    // ----- resize, convert, delete -----

    /// Resizes a table (v0 `Tables.resize`): the header stays in its row; new columns take names from their
    /// header cells, new rows the calculated columns.
    ///
    /// # Errors
    /// The header row moves, the ranges don't overlap, no data row is left, or another table or merged
    /// cells are in the way.
    pub fn resize_table(&mut self, sheet: usize, id: u32, rect: Rect) -> Result<(), InputError> {
        self.structural(|b| b.resize_table_inner(sheet, id, rect))
    }

    fn resize_table_inner(&mut self, sheet: usize, id: u32, rect: Rect) -> Result<(), InputError> {
        let Some(ti) = self.table_index(sheet, id) else { return Ok(()) };
        let cur = self.sheets[sheet].tables[ti].clone();
        let g = cur.rect;
        if rect.0 != g.0 {
            return Err(InputError("The headers must remain in the same row, and the resulting table range must overlap the original table range.".into()));
        }
        if !overlaps(rect, g) {
            return Err(InputError("The resulting table range must overlap the original table range.".into()));
        }
        if rect.2 - rect.0 < u32::from(cur.header_row) + u32::from(cur.totals_row) {
            return Err(InputError("A table must contain at least one data row.".into()));
        }
        if self.sheets[sheet].tables.iter().any(|o| o.id != id && overlaps(o.rect, rect)) {
            return Err(InputError("A table can't overlap another table.".into()));
        }
        if self.sheets[sheet].merges.iter().any(|m| overlaps(*m, rect)) {
            return Err(InputError("A table can't contain merged cells.".into()));
        }
        self.structure_changed();
        let mut cols: Vec<Option<TableCol>> = (rect.1..=rect.3)
            .map(|c| {
                let i = i64::from(c) - i64::from(g.1);
                usize::try_from(i).ok().and_then(|i| cur.columns.get(i).cloned())
            })
            .collect();
        for c in rect.1..=rect.3 {
            let i = (c - rect.1) as usize;
            if cols[i].is_some() {
                continue;
            }
            let txt = if cur.header_row { clean_name(self.display_text(sheet, rect.0, c).trim()) } else { String::new() };
            let names: Vec<Option<String>> = cols.iter().map(|x| x.as_ref().map(|x| x.name.clone())).collect();
            let nm = unique_col_name(&names, Some(&txt), Some(i));
            cols[i] = Some(TableCol::named(nm.clone()));
            if cur.header_row {
                self.dput(sheet, rect.0, c, Content::Value(Value::text(&nm)));
            }
        }
        if cur.totals_row {
            for c in g.1..=g.3 {
                self.dput(sheet, g.2, c, Content::Empty);
            }
        }
        let filters = cur
            .filters
            .iter()
            .filter_map(|(off, f)| {
                let c = g.1 + off;
                (c >= rect.1 && c <= rect.3).then(|| (c - rect.1, f.clone()))
            })
            .collect();
        let mut nt = cur.clone();
        nt.rect = rect;
        nt.columns = cols.into_iter().map(Option::unwrap_or_default).collect();
        nt.filters = filters;
        if cur.totals_row {
            self.write_totals(sheet, &nt, true);
        }
        let (old_d2, d2) = (cur.data_rows().1, nt.data_rows().1);
        if d2 > old_d2 {
            self.fill_calc_rows(sheet, &nt, old_d2 + 1, d2, true);
        }
        self.set_table(sheet, nt);
        self.apply_filter(sheet);
        Ok(())
    }

    /// Converts a table to a normal range (v0 `Tables.convertToRange`): its style is baked into the cells
    /// (their own formatting wins) and structured references become A1 references.
    pub fn convert_to_range(&mut self, sheet: usize, id: u32) {
        self.structural(|b| b.convert_to_range_inner(sheet, id));
    }

    fn convert_to_range_inner(&mut self, sheet: usize, id: u32) {
        let Some(ti) = self.table_index(sheet, id) else { return };
        let cur = self.sheets[sheet].tables[ti].clone();
        self.structure_changed();
        let g = cur.rect;
        let mut patches = Vec::new();
        for r in g.0..=g.2 {
            for c in g.1..=g.3 {
                if let Some(p) = self.table_cell_style(sheet, &cur, r, c) {
                    patches.push((r, c, p));
                }
            }
        }
        for (r, c, mut p) in patches {
            if let Some(base) = self.sheets[sheet].style_at(r, c) {
                for (k, v) in base.iter() {
                    p.insert(k.clone(), v.clone());
                }
            }
            self.dstyle(sheet, r, c, Style::new(p));
        }
        let lo = cur.name.to_lowercase();
        let sheet_name = self.sheets[sheet].name.clone();
        let all = self.sheets[sheet].tables.clone();
        let (d1, d2) = cur.data_rows();
        self.rewrite_formulas(&|n, host, r, c| match n {
            Node::Name(nm, None) if nm.to_lowercase() == lo => {
                Some(ref_node(&sheet_name, host == Some(sheet), (d1, g.1, d2, g.3), false))
            }
            Node::SRef(s) if targets(s, &cur, sheet, &all, host, r, c) => {
                let row = u32::try_from(r).ok();
                Some(match resolve_in(&cur, sheet, s, host, row, false) {
                    Err(_) => Node::RefErr(None),
                    Ok(x) => ref_node(&sheet_name, host == Some(sheet), x, s.items.contains(&"#This Row")),
                })
            }
            _ => None,
        });
        self.sheets[sheet].tables.retain(|t| t.id != id);
        self.apply_filter(sheet);
    }

    /// Deletes a table with its cells (v0 `Tables.remove`).
    pub fn remove_table(&mut self, sheet: usize, id: u32) {
        self.structural(|b| b.remove_table_inner(sheet, id));
    }

    fn remove_table_inner(&mut self, sheet: usize, id: u32) {
        let Some(ti) = self.table_index(sheet, id) else { return };
        let g = self.sheets[sheet].tables[ti].rect;
        self.structure_changed();
        for r in g.0..=g.2 {
            for c in g.1..=g.3 {
                if self.sheets[sheet].cell(r, c).is_some() {
                    self.put(sheet, r, c, None);
                }
            }
        }
        self.sheets[sheet].tables.retain(|t| t.id != id);
        self.apply_filter(sheet);
    }

    // ----- table rows and columns -----

    /// Inserts `n` rows into a table at row `at` (v0 `Tables.insertRows`).
    ///
    /// # Errors
    /// See [`Book::shift_cells`].
    pub fn insert_table_rows(&mut self, sheet: usize, id: u32, at: u32, n: u32) -> Result<(), InputError> {
        let Some(ti) = self.table_index(sheet, id) else { return Ok(()) };
        let t = &self.sheets[sheet].tables[ti];
        let (d1, d2) = t.data_rows();
        let at = at.clamp(d1, d2 + 1);
        let (c1, c2) = (t.rect.1, t.rect.3);
        self.shift_cells(sheet, (at, c1, at + n.max(1) - 1, c2), Direction::Down)
    }

    /// Deletes a table's rows `r1..=r2` (v0 `Tables.deleteRows`); deleting every data row keeps one, empty.
    ///
    /// # Errors
    /// See [`Book::shift_cells`].
    pub fn delete_table_rows(&mut self, sheet: usize, id: u32, r1: u32, r2: u32) -> Result<(), InputError> {
        let Some(ti) = self.table_index(sheet, id) else { return Ok(()) };
        let t = self.sheets[sheet].tables[ti].clone();
        let (d1, d2) = t.data_rows();
        let (r1, r2) = (r1.max(d1), r2.min(d2));
        if r2 < r1 {
            return Ok(());
        }
        if r1 == d1 && r2 == d2 {
            if r2 > r1 {
                self.shift_cells(sheet, (r1 + 1, t.rect.1, r2, t.rect.3), Direction::Up)?;
                self.commit();
            }
            for c in t.rect.1..=t.rect.3 {
                self.put_content(sheet, r1, c, Content::Empty);
            }
            return Ok(());
        }
        self.shift_cells(sheet, (r1, t.rect.1, r2, t.rect.3), Direction::Up)
    }

    /// Inserts `n` columns into a table at column `at` (v0 `Tables.insertCols`).
    ///
    /// # Errors
    /// See [`Book::shift_cells`].
    pub fn insert_table_cols(&mut self, sheet: usize, id: u32, at: u32, n: u32) -> Result<(), InputError> {
        let Some(ti) = self.table_index(sheet, id) else { return Ok(()) };
        let t = &self.sheets[sheet].tables[ti];
        let at = at.clamp(t.rect.1, t.rect.3 + 1);
        let (r1, r2) = (t.rect.0, t.rect.2);
        self.shift_cells(sheet, (r1, at, r2, at + n.max(1) - 1), Direction::Right)
    }

    /// Deletes a table's columns `c1..=c2` (v0 `Tables.deleteCols`); all of them deletes the table.
    ///
    /// # Errors
    /// See [`Book::shift_cells`].
    pub fn delete_table_cols(&mut self, sheet: usize, id: u32, c1: u32, c2: u32) -> Result<(), InputError> {
        let Some(ti) = self.table_index(sheet, id) else { return Ok(()) };
        let t = &self.sheets[sheet].tables[ti];
        let (c1, c2) = (c1.max(t.rect.1), c2.min(t.rect.3));
        if c2 < c1 {
            return Ok(());
        }
        if c1 == t.rect.1 && c2 == t.rect.3 {
            self.remove_table(sheet, id);
            return Ok(());
        }
        let (r1, r2) = (t.rect.0, t.rect.2);
        self.shift_cells(sheet, (r1, c1, r2, c2), Direction::Left)
    }

    /// Columns inserted into a table at offset `off`, named and written to its header (v0 `insertColumns`).
    fn insert_table_columns(&mut self, sheet: usize, t: &Table, off: usize, n: u32, rect: Rect) -> Vec<TableCol> {
        let mut names = t.names();
        let mut added = Vec::new();
        for _ in 0..n {
            let nm = unique_col_name(&names, None, None);
            names.push(Some(nm.clone()));
            added.push(TableCol::named(nm));
        }
        let mut cols = t.columns.clone();
        let off = off.min(cols.len());
        cols.splice(off..off, added.iter().cloned());
        if t.header_row {
            for (i, col) in added.iter().enumerate() {
                self.dput(sheet, rect.0, rect.1 + (off + i) as u32, Content::Value(Value::text(&col.name)));
            }
        }
        cols
    }

    /// Refuses deleting rows that hold a table's header row (but not the whole table) (v0
    /// `Tables.checkShift`).
    pub(crate) fn check_table_shift(&self, sheet: usize, axis: Axis, at: u32, count: i64) -> Result<(), InputError> {
        if count >= 0 || axis != Axis::Rows {
            return Ok(());
        }
        let (at, end) = (i64::from(at), i64::from(at) - count - 1);
        for t in &self.sheets[sheet].tables {
            let (g0, g2) = (i64::from(t.rect.0), i64::from(t.rect.2));
            if g0 >= at && g2 <= end {
                continue;
            }
            if t.header_row && g0 >= at && g0 <= end {
                return Err(InputError(format!("This operation would delete the header row of table \"{}\". Delete the whole table, or convert it to a range first.", t.name)));
            }
        }
        Ok(())
    }

    /// Tables follow rows or columns inserted or deleted (v0 `Tables.onShift`, after the cells moved).
    pub(crate) fn shift_tables(&mut self, sheet: usize, axis: Axis, at: u32, count: i64) {
        if self.sheets[sheet].tables.is_empty() {
            return;
        }
        let rows = axis == Axis::Rows;
        let (at64, del) = (i64::from(at), if count < 0 { -count } else { 0 });
        let end = at64 + del - 1;
        let tables = std::mem::take(&mut self.sheets[sheet].tables);
        let mut out = Vec::new();
        for t0 in tables {
            let mut t = t0.clone();
            let g = t0.rect;
            if rows {
                if count > 0 {
                    let inside = at > g.0 && at <= g.2;
                    let Some(nr) = shift_rect(g, axis, at64, count) else { continue };
                    t.rect = nr;
                    if inside {
                        let hi = (i64::from(at) + count - 1).min(i64::from(t.data_rows().1));
                        if let Ok(hi) = u32::try_from(hi) {
                            if hi >= at {
                                self.fill_calc_rows(sheet, &t, at, hi, true);
                            }
                        }
                    }
                } else {
                    if i64::from(g.0) >= at64 && i64::from(g.2) <= end {
                        continue;
                    }
                    if t.totals_row && i64::from(g.2) >= at64 && i64::from(g.2) <= end {
                        t.totals_row = false;
                    }
                    let Some(mut nr) = shift_rect(g, axis, at64, count) else { continue };
                    if i64::from(nr.2) - i64::from(nr.0) + 1 - i64::from(t.header_row) - i64::from(t.totals_row) < 1 {
                        nr.2 += 1;
                    }
                    t.rect = nr;
                }
            } else if count > 0 {
                let inside = at > g.1 && at <= g.3;
                let Some(nr) = shift_rect(g, axis, at64, count) else { continue };
                if inside {
                    let off = (at - g.1) as usize;
                    t.columns = self.insert_table_columns(sheet, &t, off, nr.3 - g.3, nr);
                    t.filters = remap(&t.filters, |o| Some(if o as usize >= off { o + count as u32 } else { o }));
                }
                t.rect = nr;
            } else {
                if i64::from(g.1) >= at64 && i64::from(g.3) <= end {
                    continue;
                }
                let lo = at64.max(i64::from(g.1)) - i64::from(g.1);
                let hi = end.min(i64::from(g.3)) - i64::from(g.1);
                if hi >= lo {
                    t.columns = t
                        .columns
                        .iter()
                        .enumerate()
                        .filter(|(i, _)| (*i as i64) < lo || (*i as i64) > hi)
                        .map(|x| x.1.clone())
                        .collect();
                    t.filters = remap(&t.filters, |o| {
                        let o = i64::from(o);
                        if o < lo {
                            u32::try_from(o).ok()
                        } else if o > hi {
                            u32::try_from(o - (hi - lo + 1)).ok()
                        } else {
                            None
                        }
                    });
                }
                let Some(nr) = shift_rect(g, axis, at64, count) else { continue };
                t.rect = nr;
            }
            let width = (t.rect.3 - t.rect.1 + 1) as usize;
            t.columns.truncate(width);
            while t.columns.len() < width {
                let nm = unique_col_name(&t.names(), None, None);
                t.columns.push(TableCol::named(nm));
            }
            out.push(t);
        }
        self.sheets[sheet].tables = out;
        self.structure_changed();
    }

    /// How tables take cells inserted or deleted in `rect` (v0 `Tables.planShiftCells`): moved whole,
    /// grown or shrunk; anything else is refused.
    pub(crate) fn plan_table_shift(&self, sheet: usize, rect: Rect, dir: Direction) -> Result<Vec<(u32, Plan)>, InputError> {
        const NOPE: &str =
            "This operation is not allowed. The operation is attempting to shift cells in a table on your worksheet.";
        let (h, w) = (rect.2 - rect.0 + 1, rect.3 - rect.1 + 1);
        let mut plans = Vec::new();
        for t in &self.sheets[sheet].tables {
            let g = t.rect;
            let (d1, d2) = t.data_rows();
            if matches!(dir, Direction::Down | Direction::Up) {
                if g.3 < rect.1 || g.1 > rect.3 || g.2 < rect.0 {
                    continue;
                }
                let full = rect.1 <= g.1 && rect.3 >= g.3;
                let from = if dir == Direction::Down { rect.0 } else { rect.2 + 1 };
                if g.0 >= from && full {
                    plans.push((t.id, Plan::Move));
                    continue;
                }
                if rect.1 == g.1 && rect.3 == g.3 {
                    if dir == Direction::Down
                        && i64::from(rect.0) > i64::from(g.0) - i64::from(!t.header_row)
                        && rect.0 <= g.2
                    {
                        plans.push((t.id, Plan::Grow));
                        continue;
                    }
                    if dir == Direction::Up && rect.0 >= d1 && rect.2 <= d2 && i64::from(h) < i64::from(d2) - i64::from(d1) + 1 {
                        plans.push((t.id, Plan::Shrink));
                        continue;
                    }
                }
            } else {
                if g.2 < rect.0 || g.0 > rect.2 || g.3 < rect.1 {
                    continue;
                }
                let full = rect.0 <= g.0 && rect.2 >= g.2;
                let from = if dir == Direction::Right { rect.1 } else { rect.3 + 1 };
                if g.1 >= from && full {
                    plans.push((t.id, Plan::Move));
                    continue;
                }
                if rect.0 == g.0 && rect.2 == g.2 {
                    if dir == Direction::Right && rect.1 > g.1 && rect.1 <= g.3 {
                        plans.push((t.id, Plan::Grow));
                        continue;
                    }
                    if dir == Direction::Left && rect.1 >= g.1 && rect.3 <= g.3 && w < g.3 - g.1 + 1 {
                        plans.push((t.id, Plan::Shrink));
                        continue;
                    }
                }
            }
            return Err(InputError(NOPE.into()));
        }
        Ok(plans)
    }

    /// Applies a plan from [`Book::plan_table_shift`] after the cells moved.
    pub(crate) fn apply_table_shift(&mut self, sheet: usize, rect: Rect, dir: Direction, plans: &[(u32, Plan)]) {
        let (h, w) = (rect.2 - rect.0 + 1, rect.3 - rect.1 + 1);
        let tables = self.sheets[sheet].tables.clone();
        let mut out = Vec::with_capacity(tables.len());
        for t0 in tables {
            let Some(&(_, plan)) = plans.iter().find(|p| p.0 == t0.id) else {
                out.push(t0);
                continue;
            };
            let mut t = t0.clone();
            let g = t0.rect;
            match (plan, dir) {
                (Plan::Move, Direction::Down) => t.rect = (g.0 + h, g.1, g.2 + h, g.3),
                (Plan::Move, Direction::Up) => t.rect = (g.0 - h, g.1, g.2 - h, g.3),
                (Plan::Move, Direction::Right) => t.rect = (g.0, g.1 + w, g.2, g.3 + w),
                (Plan::Move, Direction::Left) => t.rect = (g.0, g.1 - w, g.2, g.3 - w),
                (_, Direction::Down) => {
                    t.rect = (g.0, g.1, g.2 + h, g.3);
                    self.fill_calc_rows(sheet, &t, rect.0, rect.2, true);
                }
                (_, Direction::Up) => t.rect = (g.0, g.1, g.2 - h, g.3),
                (_, Direction::Right) => {
                    t.rect = (g.0, g.1, g.2, g.3 + w);
                    let off = (rect.1 - g.1) as usize;
                    t.columns = self.insert_table_columns(sheet, &t, off, w, t.rect);
                    t.filters = remap(&t.filters, |o| Some(if o as usize >= off { o + w } else { o }));
                }
                (_, Direction::Left) => {
                    t.rect = (g.0, g.1, g.2, g.3 - w);
                    let (lo, hi) = ((rect.1 - g.1) as usize, (rect.3 - g.1) as usize);
                    t.columns =
                        t.columns.iter().enumerate().filter(|(i, _)| *i < lo || *i > hi).map(|x| x.1.clone()).collect();
                    t.filters = remap(&t.filters, |o| {
                        let o = o as usize;
                        if o < lo {
                            Some(o as u32)
                        } else if o > hi {
                            Some((o as u32) - w)
                        } else {
                            None
                        }
                    });
                }
            }
            out.push(t);
        }
        self.sheets[sheet].tables = out;
        self.structure_changed();
        self.apply_filter(sheet);
    }

    // ----- duplicates, sorting, filters -----

    /// Removes duplicate rows of a table by the columns at `offsets`; the table shrinks and what is below it
    /// in its columns moves up (v0 `Tables.removeDuplicates`). Returns how many rows went.
    pub fn remove_table_duplicates(&mut self, sheet: usize, id: u32, offsets: &[u32]) -> usize {
        self.structural(|b| b.remove_table_duplicates_inner(sheet, id, offsets))
    }

    fn remove_table_duplicates_inner(&mut self, sheet: usize, id: u32, offsets: &[u32]) -> usize {
        let Some(ti) = self.table_index(sheet, id) else { return 0 };
        let t = self.sheets[sheet].tables[ti].clone();
        let (d1, d2) = t.data_rows();
        let g = t.rect;
        let mut seen = rustc_hash::FxHashSet::default();
        let mut keep = Vec::new();
        for r in d1..=d2 {
            let k: Vec<String> = offsets
                .iter()
                .map(|o| match self.value(sheet, r, g.1 + o) {
                    Value::Text(s) => format!("s{}", s.to_lowercase()),
                    Value::Num(n) => format!("number{}", numfmt::jsnum::js_string(n)),
                    Value::Bool(b) => format!("boolean{b}"),
                    Value::Err(e) => format!("object{}", e.text()),
                    _ => "objectnull".into(),
                })
                .collect();
            if seen.insert(k.join("\u{0}")) {
                keep.push(r);
            }
        }
        let removed = (d2 - d1 + 1) as usize - keep.len();
        if removed == 0 {
            return 0;
        }
        self.structure_changed();
        let rows: Vec<(u32, Vec<Option<Held>>)> = keep
            .iter()
            .map(|&r| {
                let sh = &self.sheets[sheet];
                let row = (g.1..=g.3)
                    .map(|c| sh.cell(r, c).cloned().map(|x| (x, sh.computed.borrow().get(&key(r, c)).cloned())))
                    .collect();
                (r, row)
            })
            .collect();
        for r in d1..=d2 {
            for c in g.1..=g.3 {
                let k = key(r, c);
                let sh = &mut self.sheets[sheet];
                sh.cells.remove(&k);
                sh.computed.borrow_mut().remove(&k);
            }
        }
        for (i, (src, row)) in rows.into_iter().enumerate() {
            let dst = d1 + i as u32;
            for (j, x) in row.into_iter().enumerate() {
                let Some((mut cell, comp)) = x else { continue };
                if dst != src {
                    if let Content::Formula(f) = &cell.content {
                        cell.content = Content::Formula(Arc::new(f.translate(i64::from(dst) - i64::from(src), 0)));
                    }
                }
                self.place(sheet, key(dst, g.1 + j as u32), cell, comp);
            }
        }
        // the totals row, and anything below the table in its columns, comes up
        let rm = removed as u32;
        let mut below: Vec<(u64, u64)> = self.sheets[sheet]
            .cells
            .iter()
            .filter(|(k, _)| {
                let (r, c) = rc(**k);
                c >= g.1 && c <= g.3 && r > d2
            })
            .map(|(k, (seq, _))| (*seq, *k))
            .collect();
        below.sort_unstable();
        let mut taken = Vec::new();
        for (_, k) in below {
            let sh = &mut self.sheets[sheet];
            let cell = sh.cells.remove(&k).map(|x| x.1);
            let comp = sh.computed.borrow_mut().remove(&k);
            taken.push((k, cell, comp));
        }
        for (k, cell, comp) in taken {
            let (r, c) = rc(k);
            if let Some(cell) = cell {
                self.place(sheet, key(r - rm, c), cell, comp);
            }
        }
        let name = self.sheets[sheet].name.clone();
        let mv = adjust::Move {
            sheet: &name,
            rect: (i64::from(d2) + 1, i64::from(g.1), i64::from(MAX_ROWS) - 1, i64::from(g.3)),
            dr: -i64::from(rm),
            dc: 0,
            to_sheet: None,
        };
        self.move_refs(&mv);
        let mut nt = t;
        nt.rect = (g.0, g.1, g.2 - rm, g.3);
        self.set_table(sheet, nt);
        self.apply_filter(sheet);
        removed
    }

    /// Sorts a table's data rows (v0 `Tables.sort`). Reads calculated values: recalculate before and after.
    pub fn sort_table(&mut self, sheet: usize, id: u32, keys: &[super::SortKey]) {
        let Some(ti) = self.table_index(sheet, id) else { return };
        let t = &self.sheets[sheet].tables[ti];
        let (d1, d2) = t.data_rows();
        if d2 <= d1 {
            return;
        }
        let rect = (d1, t.rect.1, d2, t.rect.3);
        self.sort(sheet, rect, keys, false);
    }

    /// Sets (or with `None` clears) the filter of a table column (v0 `Tables.setFilter`).
    pub fn set_table_filter(&mut self, sheet: usize, id: u32, off: u32, filter: Option<Json>) {
        let Some(ti) = self.table_index(sheet, id) else { return };
        let mut nt = self.sheets[sheet].tables[ti].clone();
        match filter.filter(|f| !f.is_null()) {
            Some(f) => {
                nt.filters.insert(off, f);
            }
            None => {
                nt.filters.remove(&off);
            }
        }
        nt.filter_button = true;
        self.set_table(sheet, nt);
        self.apply_filter(sheet);
    }

    /// Clears a table's filters (v0 `Tables.clearFilters`).
    pub fn clear_table_filters(&mut self, sheet: usize, id: u32) {
        let Some(ti) = self.table_index(sheet, id) else { return };
        if self.sheets[sheet].tables[ti].filters.is_empty() {
            return;
        }
        let mut nt = self.sheets[sheet].tables[ti].clone();
        nt.filters.clear();
        self.set_table(sheet, nt);
        self.apply_filter(sheet);
    }

    /// The tables and AutoFilter of each sheet, and the rows filters hide, in one line (the differential
    /// test compares it with v0's).
    #[must_use]
    pub fn tables_dump(&self) -> String {
        self.sheets
            .iter()
            .map(|sh| {
                let ts: Vec<String> = sh.tables.iter().map(table_dump).collect();
                let af = sh.auto_filter.as_ref().map_or_else(String::new, |af| {
                    format!("{} {} {} {} {}", af.rect.0, af.rect.1, af.rect.2, af.rect.3, canon(&filters_to_json(&af.filters)))
                });
                let mut hidden: Vec<u32> = sh.filtered_rows.iter().copied().collect();
                hidden.sort_unstable();
                let hidden: Vec<String> = hidden.iter().map(u32::to_string).collect();
                let charts: Vec<&str> = sh.charts.iter().map(|c| c["range"].as_str().unwrap_or("")).collect();
                format!("{}{{{}}}<{af}>({})[{}]", sh.name, ts.join(";"), hidden.join(","), charts.join(","))
            })
            .collect::<Vec<_>>()
            .join("/")
    }
}

/// A canonical JSON text: object keys sorted, as the differential test's `canonJSON`.
fn canon(v: &Json) -> String {
    match v {
        Json::Object(m) => {
            let mut keys: Vec<&String> = m.keys().collect();
            keys.sort();
            let parts: Vec<String> =
                keys.iter().map(|k| format!("{}:{}", Json::String((*k).clone()), canon(&m[k.as_str()]))).collect();
            format!("{{{}}}", parts.join(","))
        }
        Json::Array(a) => format!("[{}]", a.iter().map(canon).collect::<Vec<_>>().join(",")),
        other => other.to_string(),
    }
}

fn table_dump(t: &Table) -> String {
    let o = |x: &Option<String>| x.clone().unwrap_or_default();
    let cols: Vec<String> = t
        .columns
        .iter()
        .map(|c| format!("{}~{}~{}~{}~{}", c.name, o(&c.calc_formula), o(&c.totals_fn), o(&c.totals_label), o(&c.totals_formula)))
        .collect();
    let b = |x: bool| u8::from(x).to_string();
    format!(
        "{}@{} {} {} {}|{}{}|{}|{}{}{}{}{}|{}|{}",
        t.name,
        t.rect.0,
        t.rect.1,
        t.rect.2,
        t.rect.3,
        b(t.header_row),
        b(t.totals_row),
        t.style,
        b(t.banded_rows),
        b(t.banded_cols),
        b(t.first_col),
        b(t.last_col),
        b(t.filter_button),
        cols.join("^"),
        canon(&filters_to_json(&t.filters))
    )
}

fn remap(f: &BTreeMap<u32, Json>, map: impl Fn(u32) -> Option<u32>) -> BTreeMap<u32, Json> {
    f.iter().filter_map(|(k, v)| map(*k).map(|n| (n, v.clone()))).collect()
}

/// A constant as JavaScript's `String(v)`.
fn js_text(v: &Value) -> String {
    match v {
        Value::Text(s) => s.to_string(),
        Value::Num(n) => numfmt::jsnum::js_string(*n),
        Value::Bool(b) => b.to_string(),
        Value::Err(e) => e.text().to_string(),
        _ => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn num(b: &Book, s: usize, r: u32, c: u32) -> Value {
        b.value(s, r, c)
    }

    fn sales() -> Book {
        let mut b = Book::new(1);
        for (r, row) in [["Item", "Qty", "Price"], ["a", "2", "10"], ["b", "3", "20"], ["c", "5", "1"]].iter().enumerate() {
            for (c, t) in row.iter().enumerate() {
                b.set_input(0, r as u32, c as u32, t).expect("set");
            }
        }
        b.commit();
        b.create_table(0, (0, 0, 3, 2), true, None, None).expect("create");
        b.recalc();
        b
    }

    #[test]
    fn structured_references_calculate() {
        let mut b = sales();
        assert_eq!(b.sheets[0].tables[0].name, "Table1");
        b.set_input(0, 6, 0, "=SUM(Table1[Qty])").expect("set");
        b.set_input(0, 7, 0, "=SUM(Table1)").expect("set");
        b.set_input(0, 8, 0, "=ROWS(Table1[#All])").expect("set");
        b.set_input(0, 9, 0, "=Table1[[#Headers],[Price]]").expect("set");
        b.set_input(0, 10, 0, "=Table1[@Qty]").expect("set");
        b.set_input(0, 11, 0, "=SUM(Table1[[Qty]:[Price]])").expect("set");
        b.set_input(0, 12, 0, "=Nope[Qty]").expect("set");
        b.recalc();
        assert_eq!(num(&b, 0, 6, 0), Value::Num(10.0));
        assert_eq!(num(&b, 0, 7, 0), Value::Num(41.0));
        assert_eq!(num(&b, 0, 8, 0), Value::Num(4.0));
        assert_eq!(num(&b, 0, 9, 0), Value::text("Price"));
        assert_eq!(num(&b, 0, 10, 0), Value::Err(ErrCode::Value), "@ outside the table's rows");
        assert_eq!(num(&b, 0, 11, 0), Value::Num(41.0));
        assert_eq!(num(&b, 0, 12, 0), Value::Err(ErrCode::Ref));
        // a calculated column: typed once, filled down; the total follows edits
        b.set_input(0, 1, 3, "=[@Qty]*[@Price]").expect("set");
        b.commit();
        b.recalc();
        b.after_typing(0, 1, 3);
        b.recalc();
        let t = &b.sheets[0].tables[0];
        assert_eq!((t.rect, t.columns[3].name.as_str()), ((0, 0, 3, 3), "Column1"), "auto-expanded right");
        assert_eq!(t.columns[3].calc_formula.as_deref(), Some("=[@Qty]*[@Price]"));
        assert_eq!(num(&b, 0, 3, 3), Value::Num(5.0));
        b.set_input(0, 2, 1, "4").expect("set");
        b.commit();
        b.recalc();
        assert_eq!(num(&b, 0, 2, 3), Value::Num(80.0));
        assert_eq!(num(&b, 0, 6, 0), Value::Num(11.0));
    }

    #[test]
    fn renames_follow_into_formulas() {
        let mut b = sales();
        b.set_input(0, 6, 0, "=SUM(Table1[Qty])").expect("set");
        b.define_name("Total", "=SUM(Table1[Price])", None).expect("name");
        b.set_input(0, 7, 0, "=Total").expect("set");
        b.commit();
        let id = b.sheets[0].tables[0].id;
        b.rename_table(0, id, "Sales").expect("rename");
        assert!(b.rename_table(0, id, "A1").is_err());
        assert!(b.rename_table(0, id, "Total").is_err(), "a defined name");
        // typing a new header renames the column everywhere
        b.set_input(0, 0, 1, "Units").expect("set");
        b.commit();
        b.recalc();
        assert_eq!(b.input(0, 6, 0), "=SUM(Sales[Units])");
        assert_eq!(b.find_name("Total", None).map(|d| d.ast.to_string()).as_deref(), Some("SUM(Sales[Price])"));
        assert_eq!(num(&b, 0, 6, 0), Value::Num(10.0));
        assert_eq!(num(&b, 0, 7, 0), Value::Num(31.0));
        // a duplicate header gets a number
        b.set_input(0, 0, 2, "units").expect("set");
        b.commit();
        assert_eq!(b.sheets[0].tables[0].columns[2].name, "units2");
        assert_eq!(b.input(0, 0, 2), "units2");
    }

    #[test]
    fn totals_rows_and_conversion() {
        let mut b = sales();
        b.set_input(0, 4, 1, "x").expect("set"); // the row below is in use: it moves down
        b.commit();
        let id = b.sheets[0].tables[0].id;
        b.set_totals_row(0, id, true).expect("totals");
        b.recalc();
        let t = b.sheets[0].tables[0].clone();
        assert_eq!(t.rect, (0, 0, 4, 2));
        assert_eq!(b.input(0, 4, 2), "=SUBTOTAL(109,[Price])");
        assert_eq!(num(&b, 0, 4, 2), Value::Num(31.0));
        assert_eq!(b.input(0, 4, 0), "Total");
        assert_eq!(b.input(0, 5, 1), "x");
        b.set_totals_fn(0, id, 1, "average");
        b.recalc();
        assert_eq!(b.input(0, 4, 1), "=SUBTOTAL(101,[Qty])");
        b.set_input(0, 8, 0, "=Table1[[#Totals],[Qty]]").expect("set");
        b.recalc();
        assert_eq!(num(&b, 0, 8, 0), Value::Num(10.0 / 3.0));
        // to a range: references become A1 references, the style stays as formatting
        b.convert_to_range(0, id);
        b.recalc();
        assert_eq!(b.sheets[0].tables.len(), 0);
        assert_eq!(b.input(0, 8, 0), "=$B$5");
        assert_eq!(b.input(0, 4, 2), "=SUBTOTAL(109,$C$2:$C$4)");
        assert!(b.sheets[0].style_at(0, 0).is_some_and(|s| s.get("fill").is_some()));
    }

    #[test]
    fn filters_hide_rows() {
        let mut b = sales();
        let id = b.sheets[0].tables[0].id;
        b.set_table_filter(0, id, 1, Some(json!({ "cond": { "op": "gt", "v": "2" } })));
        let mut hidden: Vec<u32> = b.sheets[0].filtered_rows.iter().copied().collect();
        hidden.sort_unstable();
        assert_eq!(hidden, [1]);
        b.set_table_filter(0, id, 2, Some(json!({ "top": { "n": 1 } })));
        hidden = b.sheets[0].filtered_rows.iter().copied().collect();
        hidden.sort_unstable();
        assert_eq!(hidden, [1, 3]);
        b.set_input(0, 8, 0, "=SUBTOTAL(109,Table1[Qty])").expect("set");
        b.recalc();
        assert_eq!(num(&b, 0, 8, 0), Value::Num(3.0));
        b.clear_table_filters(0, id);
        assert_eq!(b.sheets[0].filtered_rows.len(), 0);
        // the AutoFilter of a plain range
        let mut p = Book::new(1);
        for (r, t) in ["Name", "apple", "banana", "avocado"].iter().enumerate() {
            p.set_input(0, r as u32, 0, t).expect("set");
        }
        p.set_auto_filter(0, Some((0, 0, 3, 0)));
        p.set_column_filter(0, 0, None, Some(json!({ "op": "begins", "v": "a" })));
        assert_eq!(p.sheets[0].filtered_rows.iter().copied().collect::<Vec<_>>(), [2]);
        p.set_column_filter(0, 0, Some(&["banana".to_string()]), None);
        let mut h: Vec<u32> = p.sheets[0].filtered_rows.iter().copied().collect();
        h.sort_unstable();
        assert_eq!(h, [1, 3]);
        p.set_auto_filter(0, None);
        assert!(p.sheets[0].auto_filter.is_none());
        assert_eq!(p.sheets[0].filtered_rows.len(), 0);
    }

    #[test]
    fn tables_follow_inserted_rows_and_cells() {
        let mut b = sales();
        let id = b.sheets[0].tables[0].id;
        b.set_input(0, 1, 3, "=[@Qty]+1").expect("set");
        b.commit();
        b.recalc();
        b.after_typing(0, 1, 3);
        b.shift(0, Axis::Rows, 2, 1).expect("insert");
        assert_eq!(b.sheets[0].tables[0].rect, (0, 0, 4, 3));
        assert_eq!(b.input(0, 2, 3), "=[@Qty]+1", "the calculated column fills the new row");
        assert!(b.shift(0, Axis::Rows, 0, -1).is_err(), "the header row can't go alone");
        b.shift(0, Axis::Rows, 0, 0).expect("nothing");
        b.insert_table_cols(0, id, 1, 1).expect("insert column");
        let t = &b.sheets[0].tables[0];
        assert_eq!((t.rect.3, t.columns[1].name.as_str()), (4, "Column2"));
        assert_eq!(b.input(0, 0, 1), "Column2");
        assert!(b.shift_cells(0, (1, 0, 1, 1), Direction::Down).is_err(), "part of a table");
        b.delete_table_rows(0, id, 1, 4).expect("delete all rows");
        let t = &b.sheets[0].tables[0];
        assert_eq!(t.rect, (0, 0, 1, 4), "one empty data row stays");
        assert!(!b.sheets[0].cell(1, 0).is_some_and(Cell::has_content));
    }

    #[test]
    fn chart_ranges_follow_rows_and_columns() {
        let mut b = Book::new(1);
        for r in ["A2:B5", "$C$3:$D$4", "B:B", "3:4", "Sheet2!A1:B2", "", "A3"] {
            b.sheets[0].charts.push(json!({ "id": r, "range": r, "title": "kept" }));
        }
        b.shift(0, Axis::Rows, 1, 2).expect("insert rows");
        b.shift(0, Axis::Cols, 0, 1).expect("insert a column");
        let ranges: Vec<&str> = b.sheets[0].charts.iter().map(|c| c["range"].as_str().unwrap_or("?")).collect();
        assert_eq!(ranges, ["B4:C7", "D5:E6", "C:C", "5:6", "Sheet2!A1:B2", "", "B5"], "whole rows stay whole");
        assert_eq!(b.sheets[0].charts[0]["title"], "kept");
        // a range deleted whole stays as it was
        b.shift(0, Axis::Rows, 4, -1).expect("delete a row");
        let ranges: Vec<&str> = b.sheets[0].charts.iter().map(|c| c["range"].as_str().unwrap_or("?")).collect();
        assert_eq!(ranges, ["B4:C6", "D5:E5", "C:C", "5:5", "Sheet2!A1:B2", "", "B5"]);
    }

}
