// SPDX-License-Identifier: MIT OR Apache-2.0
//! The workbook model for normal sheets: cells, defined names and recalculation in dependency order, with
//! dynamic-array spills and circular-reference detection.
//!
//! A port of the v0 engine's `Workbook`/`Sheet` (legacy/js/core/engine.js), checked against it by replaying
//! random edit sequences in both and comparing every value after each step (tests/differential/run_book.sh).
//! The behaviour follows v0 exactly, including the order formulas are calculated in (cells in the order they
//! were first written), which decides which cell of a circular chain reads 0 and which of two overlapping
//! arrays spills.
//!
//! Formula values are computed on demand during a pass (a formula reading another formula calculates it
//! first), so the computed state lives in cells (`RefCell`s): the workbook is the evaluator's [`Host`].

use std::cell::{Cell as Flag, RefCell};
use std::collections::hash_map::Entry;
use std::sync::Arc;

pub use crate::style::Style;
use calc::{CellStyle, Ctx, ErrCode, Host, Matrix, RefV, Value};
use formula::adjust;
pub use formula::adjust::Axis;
use formula::{Node, StructRef};
use numfmt::input::Input;
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::Value as Json;

pub mod external;
mod filter;
mod incr;
pub mod mirror;
mod ops;
mod rules;
mod sheets;
pub mod steps;
mod tables;
mod tstyle;
pub use incr::{FullReason, Recalc, Touched};
pub use ops::{parse_tsv, ColorBy, FindOptions, Hit, LookIn, SortKey};
pub use rules::{CondEval, CondResult, RangeRule};
pub use sheets::Borders;
pub use tables::{AutoFilter, Part, Table, TableCol};

/// Rows in a sheet.
pub const MAX_ROWS: u32 = 1_048_576;
/// Columns in a sheet.
pub const MAX_COLS: u32 = 16_384;

/// A cell's position as one number (as v0: `row * 16384 + column`).
#[must_use]
pub const fn key(r: u32, c: u32) -> u64 {
    (r as u64) * (MAX_COLS as u64) + c as u64
}

/// The row and column of a key.
#[must_use]
#[allow(clippy::cast_possible_truncation)] // keys are below 2^34 by construction
pub const fn rc(k: u64) -> (u32, u32) {
    ((k / MAX_COLS as u64) as u32, (k % MAX_COLS as u64) as u32)
}

/// A rectangle: first row, first column, last row, last column.
pub type Rect = (u32, u32, u32, u32);
/// A formula's place: sheet index and cell key.
type Place = (usize, u64);
/// A depth-first stack frame: the formula, its precedents (once listed), the next one to visit.
type Frame = (Place, Option<Vec<Place>>, usize);

/// What a cell holds.
#[derive(Debug, Clone, PartialEq, Default)]
pub enum Content {
    /// Nothing (the cell exists for its style or note).
    #[default]
    Empty,
    /// A constant.
    Value(Value),
    /// A formula.
    Formula(Arc<Node>),
}

/// A stored cell.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Cell {
    /// Its value or formula.
    pub content: Content,
    /// The style facts the engine needs (number format, alignment, lock).
    pub style: Option<Arc<Style>>,
    /// Text typed with a leading apostrophe.
    pub quoted: bool,
    /// Typed while no style was in effect: it keeps having none rather than taking a style its row or
    /// column gets later (v0 stores `s: null`, which `styleAt` returns as is).
    pub unstyled: bool,
    /// A note.
    pub note: Option<Arc<str>>,
}

impl Cell {
    /// v0 `cellHasContent`: a formula or a non-blank value.
    #[must_use]
    pub fn has_content(&self) -> bool {
        match &self.content {
            Content::Formula(_) => true,
            Content::Value(v) => !matches!(v, Value::Blank),
            Content::Empty => false,
        }
    }
    fn is_formula(&self) -> bool {
        matches!(self.content, Content::Formula(_))
    }
    /// Nothing worth keeping: v0 deletes such cells.
    fn is_empty(&self) -> bool {
        !self.has_content() && self.style.is_none() && self.note.is_none()
    }
}

/// A formula's calculated state.
#[derive(Debug, Clone)]
struct Computed {
    val: Value,
    /// The array it spills (when it does).
    arr: Option<Arc<Matrix>>,
    /// The pass it was last calculated in.
    pass: u64,
    /// Being calculated (a read now is circular).
    busy: bool,
}

impl Default for Computed {
    fn default() -> Self {
        Self { val: Value::Blank, arr: None, pass: 0, busy: false }
    }
}

/// A sheet.
#[derive(Debug, Default, Clone)]
pub struct Sheet {
    /// Its name (renamed through [`Book::rename_sheet`], which rewrites references to it).
    pub(crate) name: String,
    /// Cells by key, with the sequence number of their first write (v0 iterates cells in that order).
    cells: FxHashMap<u64, (u64, Cell)>,
    /// Rows hidden by hand.
    pub(crate) hidden_rows: FxHashSet<u32>,
    /// Rows hidden by a filter.
    pub(crate) filtered_rows: FxHashSet<u32>,
    /// Merged areas (a spill can't cover one).
    pub(crate) merges: Vec<(u32, u32, u32, u32)>,
    /// Column widths in pixels (CELL("width")).
    pub col_widths: FxHashMap<u32, f64>,
    /// Row heights in points.
    pub row_heights: FxHashMap<u32, f64>,
    /// Columns hidden by hand.
    pub(crate) hidden_cols: FxHashSet<u32>,
    /// Frozen rows and columns at the top left.
    pub freeze: (u32, u32),
    /// Conditional formats, in priority order.
    pub cond_formats: Vec<RangeRule>,
    /// Data validations (the last one covering a cell applies).
    pub validations: Vec<RangeRule>,
    /// Styles of whole rows (a cell without its own style takes its row's, then its column's).
    pub(crate) row_styles: BandStyles,
    /// Styles of whole columns.
    pub(crate) col_styles: BandStyles,
    /// Excel tables.
    pub tables: Vec<Table>,
    /// The AutoFilter.
    pub auto_filter: Option<AutoFilter>,
    /// Charts, as v0 keeps them (the UI draws them; the workbook keeps their `range` in step with
    /// inserted and deleted rows and columns).
    pub charts: Vec<Json>,
    /// Calculated formula state by key.
    computed: RefCell<FxHashMap<u64, Computed>>,
    /// Spilled cells: key -> (anchor key, sequence of the write).
    spill: RefCell<FxHashMap<u64, (u64, u64)>>,
    /// The previous pass's spills, while a full pass runs.
    prev_spill: RefCell<Option<FxHashMap<u64, (u64, u64)>>>,
    /// Cells that live elsewhere (a data table shown as this sheet): read from there, the sheet's own empty.
    pub(crate) external: Option<Arc<external::External>>,
}

impl Sheet {
    /// Its name.
    #[must_use]
    pub fn name(&self) -> &str {
        &self.name
    }

    /// Its merged areas.
    #[must_use]
    pub fn merges(&self) -> &[(u32, u32, u32, u32)] {
        &self.merges
    }

    /// Rows hidden by the user (not by a filter).
    #[must_use]
    pub fn hidden_rows(&self) -> &FxHashSet<u32> {
        &self.hidden_rows
    }

    /// Rows a filter hides.
    #[must_use]
    pub fn filtered_rows(&self) -> &FxHashSet<u32> {
        &self.filtered_rows
    }

    fn new(name: &str) -> Self {
        Self { name: name.to_string(), ..Self::default() }
    }

    /// The stored cell at (r, c).
    #[must_use]
    pub fn cell(&self, r: u32, c: u32) -> Option<&Cell> {
        self.cells.get(&key(r, c)).map(|x| &x.1)
    }

    /// The style in effect at (r, c) (v0 `styleAt`): the cell's own, else its row's, else its column's.
    #[must_use]
    pub fn style_at(&self, r: u32, c: u32) -> Option<Arc<Style>> {
        if let Some(cell) = self.cell(r, c) {
            if cell.style.is_some() || cell.unstyled {
                return cell.style.clone();
            }
        }
        self.row_styles.get(&r).or_else(|| self.col_styles.get(&c)).cloned()
    }

    /// Moves row or column properties, hidden and filtered rows and merges for a shift.
    fn shift_bands(&mut self, sh: &Shift) {
        let shift_set = |set: &FxHashSet<u32>| -> FxHashSet<u32> {
            set.iter().filter_map(|&i| sh.moved(i64::from(i)).and_then(|j| u32::try_from(j).ok())).collect()
        };
        let moved = |i| sh.moved(i);
        if sh.axis == Axis::Rows {
            self.hidden_rows = shift_set(&self.hidden_rows);
            self.filtered_rows = shift_set(&self.filtered_rows);
            self.row_heights = shift_map(&self.row_heights, &moved);
            self.row_styles = shift_bands_map(&self.row_styles, &moved);
        } else {
            self.hidden_cols = shift_set(&self.hidden_cols);
            self.col_widths = shift_map(&self.col_widths, &moved);
            self.col_styles = shift_bands_map(&self.col_styles, &moved);
        }
        self.merges = self
            .merges
            .iter()
            .filter_map(|&m| shift_rect(m, sh.axis, sh.at, sh.count))
            .filter(|m| m.0 != m.2 || m.1 != m.3)
            .collect();
        let frozen = if sh.axis == Axis::Rows { &mut self.freeze.0 } else { &mut self.freeze.1 };
        if i64::from(*frozen) > sh.at {
            *frozen = u32::try_from(sh.at.max(i64::from(*frozen) + sh.count)).unwrap_or(0);
        }
        // conditional formats and validations follow their areas (a rule whose areas all go, goes)
        let shift_rules = |list: &[RangeRule]| -> Vec<RangeRule> {
            list.iter()
                .filter_map(|x| {
                    let ranges: Vec<Rect> =
                        x.ranges.iter().filter_map(|&g| shift_rect(g, sh.axis, sh.at, sh.count)).collect();
                    (!ranges.is_empty()).then(|| RangeRule { ranges, rule: x.rule.clone() })
                })
                .collect()
        };
        self.cond_formats = shift_rules(&self.cond_formats);
        self.validations = shift_rules(&self.validations);
    }

    /// Number of stored cells.
    #[must_use]
    pub fn cell_count(&self) -> usize {
        self.cells.len()
    }

    /// The anchor of the array spilling into (r, c), when one does (not the anchor itself).
    #[must_use]
    pub fn spill_anchor(&self, r: u32, c: u32) -> Option<(u32, u32)> {
        self.spill.borrow().get(&key(r, c)).map(|x| rc(x.0))
    }

    /// v0 `usedExtent`: the last row and column holding content or a spilled value (`None` when empty).
    #[must_use]
    pub fn used_extent(&self) -> Option<(u32, u32)> {
        let mut out: Option<(u32, u32)> = None;
        let mut see = |k: u64| {
            let (r, c) = rc(k);
            out = Some(out.map_or((r, c), |(r2, c2)| (r2.max(r), c2.max(c))));
        };
        for (k, (_, cell)) in &self.cells {
            if cell.has_content() {
                see(*k);
            }
        }
        for k in self.spill.borrow().keys() {
            see(*k);
        }
        out
    }

    /// The formula cells in first-write order.
    fn formulas_in_order(&self) -> Vec<u64> {
        let mut v: Vec<(u64, u64)> =
            self.cells.iter().filter(|(_, (_, c))| c.is_formula()).map(|(k, (seq, _))| (*seq, *k)).collect();
        v.sort_unstable();
        v.into_iter().map(|x| x.1).collect()
    }
}

/// A defined name.
#[derive(Debug, Clone)]
pub struct DefinedName {
    /// The name as written.
    pub name: String,
    /// Its formula.
    pub ast: Arc<Node>,
    /// The sheet it is local to (`None`: the workbook).
    pub sheet: Option<String>,
}

/// Why an input was refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InputError(pub String);

/// A copy of a workbook's content ([`Book::save`]).
#[derive(Debug, Clone)]
pub struct Saved {
    sheets: Vec<Sheet>,
    names: FxHashMap<String, DefinedName>,
    seq: u64,
}

/// A workbook.
#[derive(Debug)]
pub struct Book {
    /// Its sheets, in tab order.
    pub sheets: Vec<Sheet>,
    /// Defined names by key (`NAME` or `sheet!NAME`, upper case; sheet names lower case).
    names: FxHashMap<String, DefinedName>,
    /// Cells reported in circular chains by the last calculation (`Sheet1!A1`).
    pub circular: RefCell<Vec<String>>,
    /// The local year (dates typed without one).
    pub(crate) year: i32,
    /// Minutes east of UTC of the user's clock (NOW, TODAY, the date filters, the year above); 0 until the
    /// app says.
    utc_offset: i32,
    /// Sequence for first writes and spills.
    seq: u64,
    /// The calculation pass.
    pass: Flag<u64>,
    spill_seq: Flag<u64>,
    /// Edits since the last recalculation.
    pending: RefCell<incr::Pending>,
    /// What incremental recalculation keeps between calculations.
    incr: incr::State,
    /// Cells written since the last [`Book::commit`], in first-write order (v0's transaction cells).
    edited: Vec<(usize, u64)>,
    edited_set: FxHashSet<(usize, u64)>,
    /// Inside a structural operation: v0 writes its cells directly, outside the transaction's cells.
    quiet: bool,
}

impl Default for Book {
    fn default() -> Self {
        Self::new(1)
    }
}

impl Book {
    /// A workbook with `n` empty sheets named Sheet1, Sheet2, ...
    #[must_use]
    pub fn new(n: usize) -> Self {
        Self {
            sheets: (1..=n.max(1)).map(|i| Sheet::new(&format!("Sheet{i}"))).collect(),
            names: FxHashMap::default(),
            circular: RefCell::new(Vec::new()),
            year: this_year(0),
            utc_offset: 0,
            seq: 0,
            pass: Flag::new(0),
            spill_seq: Flag::new(0),
            pending: RefCell::new(incr::Pending::default()),
            incr: incr::State::default(),
            edited: Vec::new(),
            edited_set: FxHashSet::default(),
            quiet: false,
        }
    }

    /// Sets the user's clock: minutes east of UTC (IST is 330). NOW, TODAY, the date filters and dates typed
    /// without a year follow it (v0 reads the page's local time).
    pub fn set_utc_offset(&mut self, minutes: i32) {
        self.utc_offset = minutes.clamp(-14 * 60, 14 * 60);
        self.year = this_year(self.utc_offset);
    }

    /// The defined names, by key ("NAME", or "sheet!NAME" for a name local to a sheet).
    pub fn defined_names(&self) -> impl Iterator<Item = (&str, &DefinedName)> {
        self.names.iter().map(|(k, d)| (k.as_str(), d))
    }

    /// The index of a sheet by name (case-insensitive).
    #[must_use]
    pub fn sheet_by_name(&self, name: &str) -> Option<usize> {
        self.sheets.iter().position(|s| s.name.to_lowercase() == name.to_lowercase())
    }

    // ----- cells -----

    /// Replaces the cell at (r, c); `None` (or a cell with nothing in it) deletes it.
    pub fn put(&mut self, sheet: usize, r: u32, c: u32, cell: Option<Cell>) {
        let k = key(r, c);
        self.touch(sheet, k);
        let sh = &mut self.sheets[sheet];
        match cell.filter(|c| !c.is_empty()) {
            None => {
                sh.cells.remove(&k);
            }
            Some(cell) => match sh.cells.entry(k) {
                Entry::Occupied(mut e) => e.get_mut().1 = cell,
                Entry::Vacant(e) => {
                    self.seq += 1;
                    e.insert((self.seq, cell));
                }
            },
        }
        sh.computed.borrow_mut().remove(&k);
    }

    /// Puts a cell into a workbook being built (loading a snapshot): not logged as an edit, since the first
    /// recalculation of a workbook is a full one. A cell already there is replaced.
    pub(crate) fn put_loaded(&mut self, sheet: usize, r: u32, c: u32, cell: Cell) {
        if cell.is_empty() {
            return;
        }
        let k = key(r, c);
        match self.sheets[sheet].cells.entry(k) {
            Entry::Occupied(mut e) => e.get_mut().1 = cell,
            Entry::Vacant(e) => {
                self.seq += 1;
                e.insert((self.seq, cell));
            }
        }
    }

    /// Logs a write to a cell for the next recalculation, with the shape of the array it spills now (the
    /// first write of the cell since the last recalculation counts, as in v0's transactions).
    fn touch(&mut self, sheet: usize, k: u64) {
        let shape = self.sheets[sheet]
            .computed
            .get_mut()
            .get(&k)
            .and_then(|x| x.arr.as_ref().map(|m| (dim(m.rows), dim(m.cols))));
        self.pending.get_mut().cells.entry((sheet, k)).or_insert(shape);
        if !self.quiet && self.edited_set.insert((sheet, k)) {
            self.edited.push((sheet, k));
        }
    }

    /// Runs a structural operation: the cells it writes aren't edits (v0's `Ops.structural` and row and
    /// column shifts write cells directly).
    pub(crate) fn structural<T>(&mut self, f: impl FnOnce(&mut Self) -> T) -> T {
        let was = std::mem::replace(&mut self.quiet, true);
        let out = f(self);
        self.quiet = was;
        out
    }

    /// Ends an edit (v0 commits a transaction): edited header cells of tables rename their columns, edited
    /// totals cells set their columns' totals. Each edit applied through [`steps::apply`] ends so.
    pub fn commit(&mut self) {
        let cells = std::mem::take(&mut self.edited);
        if !cells.is_empty() && self.sheets.iter().any(|s| !s.tables.is_empty()) {
            self.table_edits(&cells);
        }
        self.edited.clear();
        self.edited_set.clear();
    }

    /// Makes a sheet show cells that live elsewhere (a data table), or its own again (`None`). Formulas
    /// reading it are calculated again.
    pub fn set_external(&mut self, sheet: usize, rows: Option<Arc<dyn external::Rows>>) {
        if let Some(sh) = self.sheets.get_mut(sheet) {
            sh.external = rows.map(|r| Arc::new(external::External::new(r)));
            self.structure_changed();
        }
    }

    /// The outside cells of a sheet changed (the data table was edited, sorted, filtered): formulas reading
    /// them are calculated again.
    pub fn external_changed(&mut self, sheet: usize) {
        if let Some(x) = self.sheets.get(sheet).and_then(|s| s.external.as_ref()) {
            x.changed();
            self.structure_changed();
        }
    }

    /// Something other than cells changed (v0 records an operation): the next recalculation is a full one.
    pub(crate) fn structure_changed(&mut self) {
        self.pending.get_mut().full = true;
    }

    /// A copy of the workbook's content (cells, sheets and their settings, names), without what calculation
    /// keeps, to go back to (undoing an operation: v0 restores its snapshot of the cells).
    #[must_use]
    pub fn save(&self) -> Saved {
        let sheets = self
            .sheets
            .iter()
            .map(|s| {
                // calculated state isn't copied: a restored workbook is calculated afresh
                let (comp, spill, prev) = (s.computed.take(), s.spill.take(), s.prev_spill.take());
                let copy = s.clone();
                s.computed.replace(comp);
                s.spill.replace(spill);
                s.prev_spill.replace(prev);
                copy
            })
            .collect();
        Saved { sheets, names: self.names.clone(), seq: self.seq }
    }

    /// Goes back to a copy made by [`Book::save`]; the next recalculation is a full one.
    pub fn restore(&mut self, saved: &Saved) {
        self.sheets.clone_from(&saved.sheets);
        self.names.clone_from(&saved.names);
        self.seq = saved.seq;
        self.edited.clear();
        self.edited_set.clear();
        self.structure_changed();
    }

    /// What the user typed into (r, c) (v0 `setInput`): a formula, a number (the format the text implies
    /// becomes the cell's number format when it has none), text, a logical or an error. The cell keeps its
    /// style and note. Recalculate afterwards.
    ///
    /// # Errors
    /// A formula that doesn't parse; nothing changes.
    pub fn set_input(&mut self, sheet: usize, r: u32, c: u32, text: &str) -> Result<(), InputError> {
        let old = self.sheets[sheet].cell(r, c).cloned();
        // the cell's own style, else the row's or column's (v0 `setInput`)
        let style = self.sheets[sheet].style_at(r, c);
        let note = old.as_ref().and_then(|o| o.note.clone());
        let input = numfmt::parse_input(text, self.year);
        let mut cell =
            Cell { content: Content::Empty, style: style.clone(), quoted: false, note, unstyled: style.is_none() };
        match input {
            Input::Formula(src) => {
                let ast = formula::parse(src).map_err(|e| InputError(e.0))?;
                cell.content = Content::Formula(Arc::new(ast));
            }
            _ if style.as_ref().and_then(|s| s.nf()) == Some("@") && !text.is_empty() => {
                cell.content = Content::Value(Value::text(text));
            }
            Input::Empty => {}
            Input::Number(v, fmt) => {
                cell.content = Content::Value(Value::Num(v));
                if let Some(f) = fmt {
                    if style.as_ref().and_then(|s| s.nf()).is_none() {
                        let patch = [("nf".to_string(), Json::String(f.into_owned()))].into();
                        cell.style = Style::merge(style.as_deref(), &patch);
                    }
                }
            }
            Input::Text { value, apostrophe } => {
                cell.content = Content::Value(Value::text(value));
                cell.quoted = apostrophe;
            }
            Input::Bool(b) => cell.content = Content::Value(Value::Bool(b)),
            Input::Error(i) => {
                let name = numfmt::input::ERRORS.get(usize::from(i)).copied().unwrap_or("#VALUE!");
                cell.content = Content::Value(Value::Err(ErrCode::from_text(name).unwrap_or(ErrCode::Value)));
            }
        }
        self.put(sheet, r, c, Some(cell));
        Ok(())
    }

    /// Merges a rectangle (v0 `Ops.merge`, mode "merge"): merges overlapping it are replaced, and every cell
    /// but the top-left loses its content (style and note stay). Recalculate afterwards.
    pub fn merge(&mut self, sheet: usize, rect: Rect) {
        let (r1, c1, r2, c2) = rect;
        if r1 == r2 && c1 == c2 {
            return;
        }
        self.structure_changed();
        let mut keys: Vec<u64> = self.sheets[sheet]
            .cells
            .keys()
            .copied()
            .filter(|&k| {
                let (r, c) = rc(k);
                (r1..=r2).contains(&r) && (c1..=c2).contains(&c) && (r, c) != (r1, c1)
            })
            .collect();
        keys.sort_unstable();
        for k in keys {
            let (r, c) = rc(k);
            if let Some(mut cell) = self.sheets[sheet].cell(r, c).cloned() {
                if cell.has_content() {
                    cell.content = Content::Empty;
                    cell.quoted = false;
                    self.put(sheet, r, c, Some(cell));
                }
            }
        }
        let merges = &mut self.sheets[sheet].merges;
        merges.retain(|m| !overlaps(*m, rect));
        merges.push(rect);
    }

    /// Removes the merges overlapping a rectangle (v0 `Ops.unmerge`).
    pub fn unmerge(&mut self, sheet: usize, rect: Rect) {
        self.structure_changed();
        self.sheets[sheet].merges.retain(|m| !overlaps(*m, rect));
    }

    /// Inserts (`count > 0`) or deletes (`count < 0`) rows or columns at index `at` (v0 `Ops.shift`).
    ///
    /// Cells move; references to the sheet are rewritten in every formula and defined name (a reference
    /// entirely inside deleted rows becomes `#REF!`); inserted rows or columns take the styles of the cells
    /// before them; row and column properties, hidden and filtered rows and merges move too. Recalculate
    /// afterwards.
    ///
    /// # Errors
    /// An insert that would push a cell with content off the sheet; nothing changes.
    pub fn shift(&mut self, sheet: usize, axis: Axis, at: u32, count: i64) -> Result<(), InputError> {
        self.structural(|b| b.shift_inner(sheet, axis, at, count))
    }

    fn shift_inner(&mut self, sheet: usize, axis: Axis, at: u32, count: i64) -> Result<(), InputError> {
        let sh = Shift::new(axis, at, count);
        if count > 0
            && self.sheets[sheet]
                .cells
                .iter()
                .any(|(k, (_, cell))| sh.index(*k) + count >= sh.max && cell.has_content())
        {
            return Err(InputError("Cannot shift nonblank cells off of the worksheet.".into()));
        }
        self.check_table_shift(sheet, axis, at, count)?;
        self.structure_changed();
        let name = self.sheets[sheet].name.clone();
        self.move_cells(sheet, &sh, &name);
        if count > 0 && at > 0 {
            self.inherit_styles(sheet, &sh);
        }
        self.sheets[sheet].shift_bands(&sh);
        if let Some(af) = self.sheets[sheet].auto_filter.take() {
            self.sheets[sheet].auto_filter =
                shift_rect(af.rect, axis, i64::from(at), count).map(|rect| AutoFilter { rect, ..af });
        }
        for ch in &mut self.sheets[sheet].charts {
            shift_chart(ch, axis, i64::from(at), count);
        }
        self.shift_tables(sheet, axis, at, count);
        self.adjust_other_refs(sheet, &sh, &name);
        // rule formulas follow the cells, on every sheet
        self.adjust_rules(&|host, ast| {
            let a = adjust::for_structure(ast, &name, host, sh.axis, sh.at, sh.count);
            (a.ast, a.changed)
        });
        Ok(())
    }

    /// Moves a sheet's cells for a shift, keeping their order. Their calculated state moves with them; a
    /// formula whose references change is calculated afresh.
    fn move_cells(&mut self, sheet: usize, sh: &Shift, name: &str) {
        let s = &mut self.sheets[sheet];
        let old_cells = std::mem::take(&mut s.cells);
        let mut old_comp = std::mem::take(&mut *s.computed.borrow_mut());
        let mut comp = FxHashMap::default();
        for (k, (seq, mut cell)) in old_cells {
            let Some(j) = sh.moved(sh.index(k)) else { continue };
            let nk = sh.rekey(k, j);
            let mut keep = true;
            if let Content::Formula(ast) = &cell.content {
                let adj = adjust::for_structure(ast, name, name, sh.axis, sh.at, sh.count);
                if adj.changed {
                    cell.content = Content::Formula(Arc::new(adj.ast));
                    keep = false;
                }
            }
            if keep {
                if let Some(x) = old_comp.remove(&k) {
                    comp.insert(nk, x);
                }
            }
            s.cells.insert(nk, (seq, cell));
        }
        *s.computed.borrow_mut() = comp;
    }

    /// Inserted rows or columns take the styles of the cells before them (Excel's default).
    fn inherit_styles(&mut self, sheet: usize, sh: &Shift) {
        let src = sh.at - 1;
        let mut add: Vec<(u64, u64, Arc<Style>)> = self.sheets[sheet]
            .cells
            .iter()
            .filter(|(k, _)| sh.index(**k) == src)
            .filter_map(|(k, (seq, cell))| cell.style.clone().map(|st| (*seq, *k, st)))
            .collect();
        add.sort_unstable_by_key(|x| x.0);
        for (_, k, st) in add {
            for n in 0..sh.count {
                let (r, c) = rc(sh.rekey(k, sh.at + n));
                let cell = Cell {
                    content: Content::Empty,
                    style: Some(Arc::clone(&st)),
                    quoted: false,
                    note: None,
                    unstyled: false,
                };
                self.put(sheet, r, c, Some(cell));
            }
        }
    }

    /// Rewrites the formulas of every sheet's conditional formats and validations with `f(host sheet, ast)`.
    pub(crate) fn adjust_rules(&mut self, f: &dyn Fn(&str, &formula::Node) -> (formula::Node, bool)) {
        for sh in &mut self.sheets {
            let host = sh.name.clone();
            for x in &mut sh.cond_formats {
                x.adjust_formulas(false, &|a| f(&host, a));
            }
            for x in &mut sh.validations {
                x.adjust_formulas(true, &|a| f(&host, a));
            }
        }
    }

    /// Rewrites references to a shifted sheet in other sheets' formulas and in defined names.
    fn adjust_other_refs(&mut self, sheet: usize, sh: &Shift, name: &str) {
        for (hs, other) in self.sheets.iter_mut().enumerate() {
            if hs == sheet {
                continue;
            }
            let host = other.name.clone();
            let mut comp = other.computed.borrow_mut();
            for (k, (_, cell)) in &mut other.cells {
                if let Content::Formula(ast) = &cell.content {
                    let adj = adjust::for_structure(ast, name, &host, sh.axis, sh.at, sh.count);
                    if adj.changed {
                        cell.content = Content::Formula(Arc::new(adj.ast));
                        comp.remove(k);
                    }
                }
            }
        }
        for def in self.names.values_mut() {
            let host = def.sheet.clone().unwrap_or_else(|| name.to_string());
            let adj = adjust::for_structure(&def.ast, name, &host, sh.axis, sh.at, sh.count);
            if adj.changed {
                def.ast = Arc::new(adj.ast);
            }
        }
    }

    /// Inserts cells (shifting the cells of `rect`'s columns down, or of its rows right) or deletes them
    /// (shifting the cells below up, or to the right left) (v0 `Ops.shiftCells`). References follow the
    /// moved cells; references entirely inside deleted cells become `#REF!`. Recalculate afterwards.
    ///
    /// # Errors
    /// Cells of a table would shift in a way the table can't follow; nothing changes.
    pub fn shift_cells(&mut self, sheet: usize, rect: Rect, dir: Direction) -> Result<(), InputError> {
        self.structural(|b| b.shift_cells_inner(sheet, rect, dir))
    }

    #[allow(clippy::too_many_lines)] // one pass over the cells, then references, rules and tables, as v0
    fn shift_cells_inner(&mut self, sheet: usize, rect: Rect, dir: Direction) -> Result<(), InputError> {
        let plan = if self.sheets[sheet].tables.is_empty() { None } else { Some(self.plan_table_shift(sheet, rect, dir)?) };
        self.structure_changed();
        let (r1, c1, r2, c2) = rect;
        let (height, width) = (r2 - r1 + 1, c2 - c1 + 1);
        let s = &mut self.sheets[sheet];
        let old: Vec<(u64, u64, Cell)> = {
            let mut v: Vec<(u64, u64, Cell)> =
                std::mem::take(&mut s.cells).into_iter().map(|(k, (seq, c))| (seq, k, c)).collect();
            v.sort_unstable_by_key(|x| x.0);
            v
        };
        let mut old_comp = std::mem::take(&mut *s.computed.borrow_mut());
        let mut comp = FxHashMap::default();
        // unmoved cells keep their place in the order; moved ones go after them (v0 rebuilds its Map so)
        let mut moved = Vec::new();
        for (seq, k, cell) in old {
            let (r, c) = rc(k);
            let (in_cols, in_rows) = ((c1..=c2).contains(&c), (r1..=r2).contains(&r));
            let to = match dir {
                Direction::Down if in_cols && r >= r1 => Some((u64::from(r) + u64::from(height), u64::from(c))),
                Direction::Right if in_rows && c >= c1 => Some((u64::from(r), u64::from(c) + u64::from(width))),
                Direction::Up if in_cols && r >= r1 => {
                    if r <= r2 {
                        continue;
                    }
                    Some((u64::from(r - height), u64::from(c)))
                }
                Direction::Left if in_rows && c >= c1 => {
                    if c <= c2 {
                        continue;
                    }
                    Some((u64::from(r), u64::from(c - width)))
                }
                _ => None,
            };
            match to {
                None => {
                    if let Some(x) = old_comp.remove(&k) {
                        comp.insert(k, x);
                    }
                    s.cells.insert(k, (seq, cell));
                }
                Some((nr, nc)) => {
                    if nr >= u64::from(MAX_ROWS) || nc >= u64::from(MAX_COLS) {
                        continue;
                    }
                    #[allow(clippy::cast_possible_truncation)] // checked above
                    let nk = key(nr as u32, nc as u32);
                    if let Some(x) = old_comp.remove(&k) {
                        comp.insert(nk, x);
                    }
                    moved.push((nk, cell));
                }
            }
        }
        for (nk, cell) in moved {
            self.seq += 1;
            s.cells.insert(nk, (self.seq, cell));
        }
        *s.computed.borrow_mut() = comp;
        // references: those inside deleted cells become #REF!; the rest move with the shifted block
        let (mr, mc) = (i64::from(MAX_ROWS), i64::from(MAX_COLS));
        let (r1, c1, r2, c2, height, width) =
            (i64::from(r1), i64::from(c1), i64::from(r2), i64::from(c2), i64::from(height), i64::from(width));
        let (block, dr, dc) = match dir {
            Direction::Down => ((r1, c1, mr - 1 - height, c2), height, 0),
            Direction::Right => ((r1, c1, r2, mc - 1 - width), 0, width),
            Direction::Up => ((r2 + 1, c1, mr - 1, c2), -height, 0),
            Direction::Left => ((r1, c2 + 1, r2, mc - 1), 0, -width),
        };
        let name = self.sheets[sheet].name.clone();
        let deleting = matches!(dir, Direction::Up | Direction::Left);
        let mv = adjust::Move { sheet: &name, rect: block, dr, dc, to_sheet: None };
        let fix = |ast: &Node, host: &str| -> (Node, bool) {
            let mut f = ast.clone();
            let mut changed = false;
            if deleting {
                let hit = Flag::new(false);
                f = f.map(&|n| {
                    let Node::Ref(x) = n else { return None };
                    let same = x.sheet.as_deref().unwrap_or(host).to_lowercase() == name.to_lowercase();
                    (same && x.r1 >= r1 && x.r2 <= r2 && x.c1 >= c1 && x.c2 <= c2).then(|| {
                        hit.set(true);
                        Node::RefErr(x.sheet.clone())
                    })
                });
                changed = hit.get();
            }
            let (g, moved) = adjust::for_move(&f, host, &mv);
            (g, moved || changed)
        };
        for other in &mut self.sheets {
            let host = other.name.clone();
            for (_, cell) in other.cells.values_mut() {
                let Content::Formula(ast) = &cell.content else { continue };
                let (g, changed) = fix(ast, &host);
                // v0 keeps the value and array of a rewritten formula until the recalculation
                if changed {
                    cell.content = Content::Formula(Arc::new(g));
                }
            }
        }
        // rule formulas follow the cells too; rule areas in the shifted cells move with them
        self.adjust_rules(&|host, a| fix(a, host));
        self.move_rule_areas(sheet, (r1, c1, r2, c2), dir);
        if let Some(plan) = plan.filter(|p| !p.is_empty()) {
            self.apply_table_shift(sheet, rect, dir, &plan);
        }
        Ok(())
    }

    /// Rule areas in cells inserted or deleted by [`Book::shift_cells`] move with them (see `move_area`).
    fn move_rule_areas(&mut self, sheet: usize, rect: (i64, i64, i64, i64), dir: Direction) {
        let (r1, c1, r2, c2) = rect;
        let (height, width) = (r2 - r1 + 1, c2 - c1 + 1);
        let (axis, at, count) = match dir {
            Direction::Down => (Axis::Rows, r1, height),
            Direction::Up => (Axis::Rows, r1, -height),
            Direction::Right => (Axis::Cols, c1, width),
            Direction::Left => (Axis::Cols, c1, -width),
        };
        let band = if axis == Axis::Rows { (c1, c2) } else { (r1, r2) };
        let sh = &mut self.sheets[sheet];
        for list in [&mut sh.cond_formats, &mut sh.validations] {
            *list = std::mem::take(list)
                .into_iter()
                .filter_map(|mut x| {
                    x.ranges = x.ranges.iter().flat_map(|&g| move_area(g, axis, at, count, band)).collect();
                    (!x.ranges.is_empty()).then_some(x)
                })
                .collect();
        }
    }

    /// The keys of stored cells inside a rectangle, in v0's order (`existingKeys`: row by row for a small
    /// area, else the cells' order).
    fn existing_keys(&self, sheet: usize, rect: Rect) -> Vec<u64> {
        let sh = &self.sheets[sheet];
        let (r1, c1, r2, c2) = rect;
        let area = (u64::from(r2 - r1) + 1) * (u64::from(c2 - c1) + 1);
        if area <= sh.cells.len() as u64 * 2 && area < 200_000 {
            let mut out = Vec::new();
            for r in r1..=r2 {
                for c in c1..=c2 {
                    if sh.cells.contains_key(&key(r, c)) {
                        out.push(key(r, c));
                    }
                }
            }
            return out;
        }
        let mut v: Vec<(u64, u64)> = sh
            .cells
            .iter()
            .filter(|(k, _)| {
                let (r, c) = rc(**k);
                (r1..=r2).contains(&r) && (c1..=c2).contains(&c)
            })
            .map(|(k, (seq, _))| (*seq, *k))
            .collect();
        v.sort_unstable();
        v.into_iter().map(|x| x.1).collect()
    }

    /// Merges a style patch into every cell of a rectangle (v0 `Ops.applyStyle`; a null value removes the
    /// attribute). Whole columns or rows set the column or row style and patch the stored cells in them.
    pub fn apply_style(&mut self, sheet: usize, rect: Rect, patch: &std::collections::BTreeMap<String, Json>) {
        let (r1, c1, r2, c2) = rect;
        let full_cols = r1 == 0 && r2 == MAX_ROWS - 1;
        let full_rows = c1 == 0 && c2 == MAX_COLS - 1;
        if full_cols {
            for c in c1..=c2 {
                let st = Style::merge(self.sheets[sheet].col_styles.get(&c).map(|x| &**x), patch);
                self.set_band_style(sheet, Axis::Cols, c, st);
            }
        }
        if full_rows && !full_cols {
            for r in r1..=r2 {
                let st = Style::merge(self.sheets[sheet].row_styles.get(&r).map(|x| &**x), patch);
                self.set_band_style(sheet, Axis::Rows, r, st);
            }
        }
        if full_cols || full_rows {
            for k in self.existing_keys(sheet, rect) {
                let (r, c) = rc(k);
                let own = self.sheets[sheet].cells.get(&k).and_then(|x| x.1.style.clone());
                self.set_style(sheet, r, c, Style::merge(own.as_deref(), patch));
            }
            // cells where a row style crosses the formatted columns get their own style
            if full_cols {
                let rows: Vec<(u32, Arc<Style>)> =
                    self.sheets[sheet].row_styles.iter().map(|(r, s)| (*r, Arc::clone(s))).collect();
                for (r, rs) in rows {
                    for c in c1..=c2 {
                        if !self.sheets[sheet].cells.contains_key(&key(r, c)) {
                            self.set_style(sheet, r, c, Style::merge(Some(&rs), patch));
                        }
                    }
                }
            }
            return;
        }
        for r in r1..=r2 {
            for c in c1..=c2 {
                let at = self.sheets[sheet].style_at(r, c);
                self.set_style(sheet, r, c, Style::merge(at.as_deref(), patch));
            }
        }
    }

    /// Clears a rectangle (v0 `Ops.clear`): contents, formats, notes or everything (with the merges inside).
    pub fn clear(&mut self, sheet: usize, rect: Rect, what: Clear) {
        for k in self.existing_keys(sheet, rect) {
            let (r, c) = rc(k);
            let Some(mut cell) = self.sheets[sheet].cell(r, c).cloned() else { continue };
            match what {
                Clear::Contents => {
                    if !matches!(cell.content, Content::Empty) {
                        cell.content = Content::Empty;
                        cell.quoted = false;
                        self.put(sheet, r, c, Some(cell));
                    }
                }
                Clear::Formats => self.set_style(sheet, r, c, None),
                Clear::Notes => {
                    cell.note = None;
                    let comp = self.sheets[sheet].computed.borrow().get(&k).cloned();
                    self.put(sheet, r, c, Some(cell));
                    if let Some(comp) = comp {
                        self.sheets[sheet].computed.borrow_mut().insert(k, comp);
                    }
                }
                Clear::All => self.put(sheet, r, c, None),
            }
        }
        let (r1, c1, r2, c2) = rect;
        if matches!(what, Clear::Formats | Clear::All) {
            if r1 == 0 && r2 == MAX_ROWS - 1 {
                for c in c1..=c2 {
                    self.set_band_style(sheet, Axis::Cols, c, None);
                }
            }
            if c1 == 0 && c2 == MAX_COLS - 1 {
                for r in r1..=r2 {
                    self.set_band_style(sheet, Axis::Rows, r, None);
                }
            }
        }
        if what == Clear::All {
            let before = self.sheets[sheet].merges.len();
            self.sheets[sheet].merges.retain(|m| !(m.0 >= r1 && m.2 <= r2 && m.1 >= c1 && m.3 <= c2));
            if self.sheets[sheet].merges.len() != before {
                self.structure_changed();
            }
        }
    }

    /// Fills from `src` into `target`, which contains it and extends it one way (v0 `Ops.fill`: the fill
    /// handle, Ctrl+D, Ctrl+R). Each source row or column continues its series, or is copied (formulas
    /// moved) when it has none or `copy_only` (Ctrl-drag).
    pub fn fill(&mut self, sheet: usize, src: Rect, target: Rect, copy_only: bool) {
        let (down, up) = (target.2 > src.2, target.0 < src.0);
        let (right, left) = (target.3 > src.3, target.1 < src.1);
        if down || up {
            for c in src.1..=src.3 {
                let cells: Vec<Option<Cell>> =
                    (src.0..=src.2).map(|r| self.sheets[sheet].cell(r, c).cloned()).collect();
                let series = crate::fill::Series::new(&cells, copy_only);
                let n = i64::try_from(cells.len()).unwrap_or(1);
                let write = |b: &mut Self, r: u32, k: i64| {
                    let si = k.rem_euclid(n);
                    let dr = i64::from(r) - (i64::from(src.0) + si);
                    b.write_fill(
                        sheet,
                        r,
                        c,
                        series.as_ref(),
                        k,
                        cells[usize::try_from(si).unwrap_or(0)].as_ref(),
                        dr,
                        0,
                    );
                };
                if down {
                    for (k, r) in (src.2 + 1..=target.2).enumerate() {
                        write(self, r, i64::try_from(k).unwrap_or(0));
                    }
                }
                if up {
                    for (k, r) in (target.0..src.0).rev().enumerate() {
                        write(self, r, -1 - i64::try_from(k).unwrap_or(0));
                    }
                }
            }
        } else if right || left {
            for r in src.0..=src.2 {
                let cells: Vec<Option<Cell>> =
                    (src.1..=src.3).map(|c| self.sheets[sheet].cell(r, c).cloned()).collect();
                let series = crate::fill::Series::new(&cells, copy_only);
                let n = i64::try_from(cells.len()).unwrap_or(1);
                let write = |b: &mut Self, c: u32, k: i64| {
                    let si = k.rem_euclid(n);
                    let dc = i64::from(c) - (i64::from(src.1) + si);
                    b.write_fill(
                        sheet,
                        r,
                        c,
                        series.as_ref(),
                        k,
                        cells[usize::try_from(si).unwrap_or(0)].as_ref(),
                        0,
                        dc,
                    );
                };
                if right {
                    for (k, c) in (src.3 + 1..=target.3).enumerate() {
                        write(self, c, i64::try_from(k).unwrap_or(0));
                    }
                }
                if left {
                    for (k, c) in (target.1..src.1).rev().enumerate() {
                        write(self, c, -1 - i64::try_from(k).unwrap_or(0));
                    }
                }
            }
        }
    }

    /// One filled cell (v0 `writeFill`): the series' next value with its style, or a copy of the source
    /// cell (its formula moved; not its note).
    #[allow(clippy::too_many_arguments)]
    fn write_fill(
        &mut self,
        sheet: usize,
        r: u32,
        c: u32,
        series: Option<&crate::fill::Series>,
        k: i64,
        src: Option<&Cell>,
        dr: i64,
        dc: i64,
    ) {
        let cell = if let Some(s) = series {
            let (v, style) = s.at(k);
            Some(Cell { content: Content::Value(v), style, ..Cell::default() })
        } else {
            src.and_then(|x| {
                let content = match &x.content {
                    Content::Formula(ast) => Content::Formula(Arc::new(ast.translate(dr, dc))),
                    other => other.clone(),
                };
                let empty = matches!(content, Content::Empty) && x.style.is_none() && !x.quoted;
                (!empty).then(|| Cell { content, style: x.style.clone(), quoted: x.quoted, ..Cell::default() })
            })
        };
        self.put(sheet, r, c, cell);
    }

    /// Replaces what a cell holds, keeping its style and note; a new cell takes its row's or column's style
    /// (v0 `putCell`).
    fn put_content(&mut self, sheet: usize, r: u32, c: u32, content: Content) {
        let old = self.sheets[sheet].cell(r, c).cloned();
        let style = match &old {
            Some(o) if o.style.is_some() || o.unstyled => o.style.clone(),
            Some(_) => None,
            None => self.sheets[sheet].style_at(r, c),
        };
        let unstyled = old.as_ref().is_some_and(|o| o.unstyled);
        let note = old.and_then(|o| o.note);
        self.put(sheet, r, c, Some(Cell { content, style, quoted: false, note, unstyled }));
    }

    /// Types the same input into every cell of a rectangle (v0 `Ops.fillInput`, Ctrl+Enter); a formula is
    /// moved relative to (`r0`, `c0`), the cell it was typed for.
    ///
    /// # Errors
    /// A formula that doesn't parse; nothing changes.
    pub fn fill_input(&mut self, sheet: usize, rect: Rect, text: &str, r0: u32, c0: u32) -> Result<(), InputError> {
        let (r1, c1, r2, c2) = rect;
        if let Input::Formula(src) = numfmt::parse_input(text, self.year) {
            let ast = formula::parse(src).map_err(|e| InputError(e.0))?;
            for r in r1..=r2 {
                for c in c1..=c2 {
                    let f = ast.translate(i64::from(r) - i64::from(r0), i64::from(c) - i64::from(c0));
                    self.put_content(sheet, r, c, Content::Formula(Arc::new(f)));
                }
            }
            return Ok(());
        }
        for r in r1..=r2 {
            for c in c1..=c2 {
                self.set_input(sheet, r, c, text)?;
            }
        }
        Ok(())
    }

    /// Copies (or cuts) a rectangle (v0 `Ops.copy`): what the cells hold, their styles (a cell without one
    /// takes its row's or column's), notes, shown values and the merges inside.
    #[must_use]
    pub fn copy(&self, sheet: usize, rect: Rect, cut: bool) -> Clip {
        let sh = &self.sheets[sheet];
        let (r1, c1, r2, c2) = rect;
        let rows = (r1..=r2)
            .map(|r| {
                (c1..=c2)
                    .map(|c| {
                        let cell = sh.cell(r, c);
                        ClipCell {
                            content: cell.map_or(Content::Empty, |x| x.content.clone()),
                            style: match cell {
                                Some(x) => x.style.clone(),
                                None => sh.style_at(r, c),
                            },
                            note: cell.and_then(|x| x.note.clone()),
                            quoted: cell.is_some_and(|x| x.quoted),
                            shown: self.value(sheet, r, c),
                        }
                    })
                    .collect()
            })
            .collect();
        let merges = sh
            .merges
            .iter()
            .filter(|m| m.0 >= r1 && m.2 <= r2 && m.1 >= c1 && m.3 <= c2)
            .map(|m| (m.0 - r1, m.1 - c1, m.2 - r1, m.3 - c1))
            .collect();
        // conditional formats and validations over the copied cells: the parts inside, relative to its top-left
        let mut rules = Vec::new();
        for (list, validation) in [(&sh.cond_formats, false), (&sh.validations, true)] {
            for x in list {
                let pieces: Vec<Rect> = x
                    .ranges
                    .iter()
                    .filter_map(|g| {
                        let (a, b, c, d) = (g.0.max(r1), g.1.max(c1), g.2.min(r2), g.3.min(c2));
                        (a <= c && b <= d).then(|| (a - r1, b - c1, c - r1, d - c1))
                    })
                    .collect();
                if let (false, Some(first)) = (pieces.is_empty(), x.ranges.first()) {
                    rules.push(ClipRule {
                        validation,
                        anchor: (first.0, first.1),
                        pieces,
                        rule: RangeRule { ranges: Vec::new(), rule: x.rule.clone() },
                    });
                }
            }
        }
        Clip { sheet, rect, rows, merges, cut, rules }
    }

    /// Pastes a clip at `target`'s top-left (v0 `Ops.paste`); a target a whole multiple of the clip's size
    /// is tiled (not when moving). A cut clip moves: its cells leave the source and references to them
    /// follow. Returns the pasted area. Recalculate afterwards.
    ///
    /// # Errors
    /// The paste would go past the sheet's edge; nothing changes.
    pub fn paste(&mut self, sheet: usize, target: Rect, clip: &Clip, mode: PasteMode) -> Result<Rect, InputError> {
        let (sh_rows, sh_cols) = (dim(clip.rows.len()), dim(clip.rows.first().map_or(0, Vec::len)));
        let transpose = mode == PasteMode::Transpose;
        let (bh, bw) = if transpose { (sh_cols, sh_rows) } else { (sh_rows, sh_cols) };
        let (th, tw) = (target.2 - target.0 + 1, target.3 - target.1 + 1);
        let (mut ny, mut nx) = (if th % bh == 0 { th / bh } else { 1 }, if tw % bw == 0 { tw / bw } else { 1 });
        if clip.cut {
            (ny, nx) = (1, 1);
        }
        let (r0, c0) = (target.0, target.1);
        if u64::from(r0) + u64::from(bh) * u64::from(ny) > u64::from(MAX_ROWS)
            || u64::from(c0) + u64::from(bw) * u64::from(nx) > u64::from(MAX_COLS)
        {
            return Err(InputError("The paste area is outside the sheet.".into()));
        }
        let src = clip.rect;
        if clip.cut && clip.sheet < self.sheets.len() {
            for k in self.existing_keys(clip.sheet, src) {
                let (r, c) = rc(k);
                self.put(clip.sheet, r, c, None);
            }
            let before = self.sheets[clip.sheet].merges.len();
            self.sheets[clip.sheet].merges.retain(|m| !(m.0 >= src.0 && m.2 <= src.2 && m.1 >= src.1 && m.3 <= src.3));
            if self.sheets[clip.sheet].merges.len() != before {
                self.structure_changed();
            }
        }
        for ty in 0..ny {
            for tx in 0..nx {
                for (i, row) in clip.rows.iter().enumerate() {
                    for (j, cell) in row.iter().enumerate() {
                        let (i, j) = (dim(i), dim(j));
                        let (di, dj) = if transpose { (j, i) } else { (i, j) };
                        let (r, c) = (r0 + ty * bh + di, c0 + tx * bw + dj);
                        let (dr, dc) = (i64::from(r) - i64::from(src.0 + i), i64::from(c) - i64::from(src.1 + j));
                        self.paste_cell(sheet, r, c, cell, mode, dr, dc, clip.cut);
                    }
                }
                if matches!(mode, PasteMode::All | PasteMode::Formats | PasteMode::Transpose) {
                    let (e_r, e_c) = (r0 + bh * ny - 1, c0 + bw * nx - 1);
                    let mut merges: Vec<Rect> = self.sheets[sheet]
                        .merges
                        .iter()
                        .copied()
                        .filter(|m| !(m.0 <= e_r && m.2 >= r0 && m.1 <= e_c && m.3 >= c0))
                        .collect();
                    for m in &clip.merges {
                        for yy in 0..ny {
                            for xx in 0..nx {
                                let (br, bc) = (r0 + yy * bh, c0 + xx * bw);
                                merges.push(if transpose {
                                    (br + m.1, bc + m.0, br + m.3, bc + m.2)
                                } else {
                                    (br + m.0, bc + m.1, br + m.2, bc + m.3)
                                });
                            }
                        }
                    }
                    if !clip.merges.is_empty() || merges.len() != self.sheets[sheet].merges.len() {
                        self.structure_changed();
                    }
                    self.sheets[sheet].merges = merges;
                }
            }
        }
        if mode != PasteMode::Transpose {
            self.paste_rules(sheet, clip, mode, (r0, c0), (bh, bw), (ny, nx));
        }
        if clip.cut && clip.sheet < self.sheets.len() {
            let from = self.sheets[clip.sheet].name.clone();
            let to = (sheet != clip.sheet).then(|| self.sheets[sheet].name.clone());
            let block = (i64::from(src.0), i64::from(src.1), i64::from(src.2), i64::from(src.3));
            let mv = adjust::Move {
                sheet: &from,
                rect: block,
                dr: i64::from(r0) - i64::from(src.0),
                dc: i64::from(c0) - i64::from(src.1),
                to_sheet: to.as_deref(),
            };
            let mut rewritten = Vec::new();
            for (si, other) in self.sheets.iter_mut().enumerate() {
                let host = other.name.clone();
                for (k, (_, cell)) in &mut other.cells {
                    if let Content::Formula(ast) = &cell.content {
                        let (g, changed) = adjust::for_move(ast, &host, &mv);
                        // v0 keeps the value until the recalculation
                        if changed {
                            cell.content = Content::Formula(Arc::new(g));
                            rewritten.push((si, *k));
                        }
                    }
                }
            }
            for (si, k) in rewritten {
                self.touch(si, k);
            }
            // rule formulas pointing into the cut block follow it too
            self.adjust_rules(&|host, a| adjust::for_move(a, host, &mv));
        }
        Ok((r0, c0, r0 + bh * ny - 1, c0 + bw * nx - 1))
    }

    /// Paste's rules (v0 `pasteRules`): the target area loses its own, then gets the copied ones (conditional
    /// formats with All and Formats, validations with All); a cut takes them from the source.
    fn paste_rules(
        &mut self,
        sheet: usize,
        clip: &Clip,
        mode: PasteMode,
        at: (u32, u32),
        block: (u32, u32),
        tiles: (u32, u32),
    ) {
        fn pick(s: &mut Sheet, validation: bool) -> &mut Vec<RangeRule> {
            if validation {
                &mut s.validations
            } else {
                &mut s.cond_formats
            }
        }
        if !matches!(mode, PasteMode::All | PasteMode::Formats) {
            return;
        }
        let ((r0, c0), (bh, bw), (ny, nx)) = (at, block, tiles);
        let area = (r0, c0, r0 + bh * ny - 1, c0 + bw * nx - 1);
        for validation in [false, true] {
            if validation && mode != PasteMode::All {
                continue;
            }
            if clip.cut && clip.sheet < self.sheets.len() {
                if let Some(l) =
                    rules::rules_without(pick(&mut self.sheets[clip.sheet], validation), clip.rect, validation)
                {
                    *pick(&mut self.sheets[clip.sheet], validation) = l;
                }
            }
            let mut list = rules::rules_without(pick(&mut self.sheets[sheet], validation), area, validation)
                .unwrap_or_else(|| pick(&mut self.sheets[sheet], validation).clone());
            let (dr, dc) = (i64::from(r0) - i64::from(clip.rect.0), i64::from(c0) - i64::from(clip.rect.1));
            for x in clip.rules.iter().filter(|x| x.validation == validation) {
                let mut ranges = Vec::new();
                for ty in 0..ny {
                    for tx in 0..nx {
                        for p in &x.pieces {
                            let (br, bc) = (r0 + ty * bh, c0 + tx * bw);
                            ranges.push((br + p.0, bc + p.1, br + p.2, bc + p.3));
                        }
                    }
                }
                let n = ranges[0];
                let mut y = x.rule.clone();
                // a copy shifts relative references as a copied formula does; a move keeps them
                let (mr, mc) = if clip.cut { (dr, dc) } else { (0, 0) };
                y.translate(
                    validation,
                    i64::from(n.0) - i64::from(x.anchor.0) - mr,
                    i64::from(n.1) - i64::from(x.anchor.1) - mc,
                );
                y.ranges = ranges;
                list.push(y);
            }
            *pick(&mut self.sheets[sheet], validation) = list;
        }
    }

    /// One pasted cell (v0 `pasteCell`).
    #[allow(clippy::too_many_arguments)]
    fn paste_cell(
        &mut self,
        sheet: usize,
        r: u32,
        c: u32,
        src: &ClipCell,
        mode: PasteMode,
        dr: i64,
        dc: i64,
        cut: bool,
    ) {
        if mode == PasteMode::Formats {
            self.set_style(sheet, r, c, src.style.clone());
            return;
        }
        // values and formulas keep the target's style (a new cell takes its row's or column's, or none)
        let (style, unstyled, note) = if let Some(o) = self.sheets[sheet].cell(r, c) {
            (o.style.clone(), o.unstyled, o.note.clone())
        } else {
            let st = self.sheets[sheet].style_at(r, c);
            let none = st.is_none();
            (st, none, None)
        };
        let moved = |ast: &Arc<Node>| if cut { Arc::clone(ast) } else { Arc::new(ast.translate(dr, dc)) };
        let content = match (mode, &src.content) {
            // a formula's result, or what a cell without a constant shows (a spilled value)
            (PasteMode::Values, Content::Formula(_) | Content::Empty) => value_content(&src.shown),
            (PasteMode::Values, Content::Value(v)) => Content::Value(v.clone()),
            (_, Content::Formula(ast)) => Content::Formula(moved(ast)),
            (_, other) => other.clone(),
        };
        let cell = match mode {
            PasteMode::Values => Cell { content, style, quoted: false, note, unstyled },
            PasteMode::Formulas => Cell { content, style, quoted: src.quoted, note, unstyled },
            _ => {
                Cell { content, style: src.style.clone(), quoted: src.quoted, note: src.note.clone(), unstyled: false }
            }
        };
        self.put(sheet, r, c, Some(cell));
    }

    /// Sets the style of whole rows (`Axis::Rows`) or columns; `None` removes it.
    pub fn set_band_style(&mut self, sheet: usize, axis: Axis, i: u32, style: Option<Arc<Style>>) {
        self.structure_changed();
        let sh = &mut self.sheets[sheet];
        let map = if axis == Axis::Rows { &mut sh.row_styles } else { &mut sh.col_styles };
        match style {
            Some(st) => {
                map.insert(i, st);
            }
            None => {
                map.shift_remove(&i);
            }
        }
    }

    /// Sets (or with `None` removes) a cell's own style, keeping its content (v0 `setStyle`).
    pub fn set_style(&mut self, sheet: usize, r: u32, c: u32, style: Option<Arc<Style>>) {
        let mut cell = self.sheets[sheet].cell(r, c).cloned().unwrap_or(Cell {
            content: Content::Empty,
            style: None,
            quoted: false,
            note: None,
            unstyled: false,
        });
        cell.unstyled = false;
        cell.style = style;
        let k = key(r, c);
        let comp = self.sheets[sheet].computed.borrow().get(&k).cloned();
        self.put(sheet, r, c, Some(cell));
        // a style change doesn't invalidate the value
        if let Some(comp) = comp {
            self.sheets[sheet].computed.borrow_mut().insert(k, comp);
        }
    }

    /// The calculated value of (r, c) (v0 `getValue`): a formula's result, a constant, a spilled value, or
    /// blank.
    #[must_use]
    pub fn value(&self, sheet: usize, r: u32, c: u32) -> Value {
        let sh = &self.sheets[sheet];
        let k = key(r, c);
        if let Some((_, cell)) = sh.cells.get(&k) {
            match &cell.content {
                Content::Formula(_) => return sh.computed.borrow().get(&k).map_or(Value::Blank, |x| x.val.clone()),
                Content::Value(v) if !matches!(v, Value::Blank) => return v.clone(),
                _ => {}
            }
        }
        let Some((a, _)) = sh.spill.borrow().get(&k).copied() else { return Value::Blank };
        let (ar, ac) = rc(a);
        sh.computed
            .borrow()
            .get(&a)
            .and_then(|x| x.arr.as_ref().map(|m| m.get((r - ar) as usize, (c - ac) as usize).clone()))
            .unwrap_or(Value::Blank)
    }

    // ----- names -----

    fn name_key(name: &str, scope: Option<&str>) -> String {
        match scope {
            Some(s) => format!("{}!{}", s.to_lowercase(), name.to_uppercase()),
            None => name.to_uppercase(),
        }
    }

    /// Defines (or redefines) a name (v0 `defineName`). Recalculate afterwards.
    ///
    /// # Errors
    /// An invalid name, or a formula that doesn't parse.
    pub fn define_name(&mut self, name: &str, formula_text: &str, scope: Option<&str>) -> Result<(), InputError> {
        let up = name.to_uppercase();
        let valid_chars = {
            let mut ch = name.chars();
            ch.next().is_some_and(|f| f.is_ascii_alphabetic() || f == '_' || f == '\\')
                && ch.all(|x| x.is_ascii_alphanumeric() || x == '_' || x == '.')
        };
        // R1C1-style (v0: /^R\d*C\d*$/i)
        let r1c1 = up.strip_prefix('R').is_some_and(|rest| {
            let after = rest.trim_start_matches(|x: char| x.is_ascii_digit());
            after.strip_prefix('C').is_some_and(|cols| cols.bytes().all(|x| x.is_ascii_digit()))
        });
        if !valid_chars || formula::refs::parse_range(name).is_some() || up == "TRUE" || up == "FALSE" || r1c1 {
            return Err(InputError(format!("Invalid name: {name}")));
        }
        let src = if formula_text.starts_with('=') { formula_text.to_string() } else { format!("={formula_text}") };
        let ast = formula::parse(&src[1..]).map_err(|e| InputError(e.0))?;
        self.structure_changed();
        self.names.insert(
            Self::name_key(name, scope),
            DefinedName { name: name.to_string(), ast: Arc::new(ast), sheet: scope.map(str::to_string) },
        );
        Ok(())
    }

    /// Removes a defined name.
    pub fn delete_name(&mut self, name: &str, scope: Option<&str>) {
        self.structure_changed();
        self.names.remove(&Self::name_key(name, scope));
    }

    /// v0 `lookupName`: the sheet's own name first, then the workbook's.
    #[must_use]
    pub fn find_name(&self, name: &str, sheet: Option<usize>) -> Option<&DefinedName> {
        let up = name.to_uppercase();
        if let Some(s) = sheet {
            if let Some(d) = self.names.get(&format!("{}!{up}", self.sheets[s].name.to_lowercase())) {
                return Some(d);
            }
        }
        self.names.get(&up)
    }

    // ----- calculation -----

    /// Recalculates every formula (v0 `_fullRecalc`), then again while the spill layout changes: cells
    /// calculated before an array that moved were ordered by the old layout. It can take more than one more
    /// pass: an array a stale spill area held back spills only in the next pass, and its readers go after it
    /// only in the one after. At most [`MAX_RESPILL`] more passes (v0 `Workbook.MAX_RESPILL`), so that a
    /// layout that keeps flipping still ends.
    fn full_recalc(&self) {
        for n in 0..=MAX_RESPILL {
            self.full_pass();
            let changed = self.sheets.iter().any(|sh| {
                let prev = sh.prev_spill.borrow();
                let cur = sh.spill.borrow();
                prev.as_ref().map_or(0, FxHashMap::len) != cur.len()
                    || prev.as_ref().is_some_and(|p| p.iter().any(|(k, a)| cur.get(k).map(|x| x.0) != Some(a.0)))
            });
            for sh in &self.sheets {
                *sh.prev_spill.borrow_mut() = None;
            }
            if !changed || n == MAX_RESPILL {
                break;
            }
        }
    }

    fn full_pass(&self) {
        let mut n_formulas = 0;
        self.pass.set(self.pass.get() + 1);
        self.circular.borrow_mut().clear();
        // formulas in first-write order, sheet by sheet; per sheet, formula rows by column (columns in the
        // order v0's Map met them)
        let mut formulas: Vec<(usize, u64)> = Vec::new();
        let mut by_col: Vec<ColIndex> = Vec::with_capacity(self.sheets.len());
        for (s, sh) in self.sheets.iter().enumerate() {
            let prev = std::mem::take(&mut *sh.spill.borrow_mut());
            *sh.prev_spill.borrow_mut() = Some(prev);
            let order = sh.formulas_in_order();
            n_formulas += order.len();
            let mut idx = ColIndex::default();
            for &k in &order {
                let (r, c) = rc(k);
                idx.push(c, r);
                formulas.push((s, k));
            }
            for (_, rows) in &mut idx.cols {
                rows.sort_unstable();
            }
            by_col.push(idx);
        }
        self.incr.full_pass_starts(n_formulas);
        // the previous pass's arrays: readers of their area go after their anchors
        let mut spill_rects: Vec<(usize, u64, Rect)> = Vec::new();
        for (s, sh) in self.sheets.iter().enumerate() {
            let prev = sh.prev_spill.borrow();
            let Some(prev) = prev.as_ref() else { continue };
            let mut anchors: Vec<(u64, u64)> = Vec::new();
            let mut seen = FxHashMap::default();
            for (a, seq) in prev.values() {
                let e = seen.entry(*a).or_insert(*seq);
                if *seq < *e {
                    *e = *seq;
                }
            }
            anchors.extend(seen.into_iter().map(|(a, seq)| (seq, a)));
            anchors.sort_unstable();
            let comp = sh.computed.borrow();
            for (_, a) in anchors {
                let Some((_, cell)) = sh.cells.get(&a) else { continue };
                if !cell.is_formula() {
                    continue;
                }
                let Some(m) = comp.get(&a).and_then(|x| x.arr.clone()) else { continue };
                let (r, c) = rc(a);
                spill_rects.push((s, a, (r, c, r + dim(m.rows) - 1, c + dim(m.cols) - 1)));
            }
        }
        // depth-first topological order over precedents
        let mut state: FxHashMap<(usize, u64), u8> = FxHashMap::default();
        let mut order: Vec<(usize, u64)> = Vec::with_capacity(formulas.len());
        for &f0 in &formulas {
            if state.contains_key(&f0) {
                continue;
            }
            state.insert(f0, 1);
            let mut stack: Vec<Frame> = vec![(f0, None, 0)];
            while let Some(top) = stack.last_mut() {
                if top.1.is_none() {
                    top.1 = Some(self.precedent_formulas(top.0, &by_col, &spill_rects));
                }
                let deps = top.1.as_ref().map_or(&[][..], Vec::as_slice);
                if top.2 < deps.len() {
                    let d = deps[top.2];
                    top.2 += 1;
                    if let Entry::Vacant(e) = state.entry(d) {
                        e.insert(1);
                        stack.push((d, None, 0));
                    }
                } else {
                    let f = top.0;
                    state.insert(f, 2);
                    order.push(f);
                    stack.pop();
                }
            }
        }
        let pass = self.pass.get();
        for (s, k) in order {
            let sh = &self.sheets[s];
            let done = sh.computed.borrow().get(&k).is_some_and(|x| x.pass == pass);
            if !done && sh.cells.get(&k).is_some_and(|x| x.1.is_formula()) {
                self.calc_cell(s, k);
            }
        }
    }

    /// The formulas (and previous arrays) a formula's references cover, in v0's order.
    fn precedent_formulas(
        &self,
        f: (usize, u64),
        by_col: &[ColIndex],
        spill_rects: &[(usize, u64, Rect)],
    ) -> Vec<(usize, u64)> {
        let mut out = Vec::new();
        for d in self.precedents(f.0, f.1) {
            let s = d.0;
            let (r1, c1, r2, c2) = d.1;
            let idx = &by_col[s];
            if !idx.cols.is_empty() {
                if (c2 - c1 + 1) as usize > idx.cols.len() {
                    for (c, rows) in &idx.cols {
                        if *c >= c1 && *c <= c2 {
                            collect_rows(s, rows, *c, r1, r2, &mut out);
                        }
                    }
                } else {
                    for c in c1..=c2 {
                        if let Some(&i) = idx.at.get(&c) {
                            collect_rows(s, &idx.cols[i].1, c, r1, r2, &mut out);
                        }
                    }
                }
            }
            for &(ss, a, (sr1, sc1, sr2, sc2)) in spill_rects {
                if ss == s && sr1 <= r2 && sr2 >= r1 && sc1 <= c2 && sc2 >= c1 {
                    out.push((ss, a));
                }
            }
        }
        out
    }

    /// The ranges a formula refers to, through defined names too (v0 `precedents`): (sheet, rect).
    #[must_use]
    pub fn precedents(&self, sheet: usize, k: u64) -> Vec<(usize, Rect)> {
        let Some((_, cell)) = self.sheets[sheet].cells.get(&k) else { return Vec::new() };
        let Content::Formula(ast) = &cell.content else { return Vec::new() };
        let mut out = Vec::new();
        let mut seen: FxHashSet<*const Node> = FxHashSet::default();
        self.visit_refs(ast, Some(sheet), Some(rc(k)), &mut seen, &mut out);
        out
    }

    fn visit_refs(
        &self,
        n: &Node,
        host: Option<usize>,
        at: Option<(u32, u32)>,
        seen: &mut FxHashSet<*const Node>,
        out: &mut Vec<(usize, Rect)>,
    ) {
        walk(n, &mut |x| match x {
            Node::Ref(r) => {
                let s = match &r.sheet {
                    Some(name) => self.sheet_by_name(name),
                    None => host,
                };
                if let Some(s) = s {
                    let u = |v: i64| u32::try_from(v).unwrap_or(0);
                    out.push((s, (u(r.r1), u(r.c1), u(r.r2), u(r.c2))));
                }
            }
            Node::Name(name, qual) => {
                let scope = match qual {
                    Some(q) => self.sheet_by_name(q),
                    None => host,
                };
                if let Some(def) = self.find_name(name, scope) {
                    let ptr = Arc::as_ptr(&def.ast);
                    if seen.insert(ptr) {
                        let h = match &def.sheet {
                            Some(sn) => self.sheet_by_name(sn),
                            None => host,
                        };
                        let ast = Arc::clone(&def.ast);
                        self.visit_refs(&ast, h, at, seen, out);
                    }
                } else if qual.is_none() {
                    if let Some(g) = self.table_body(name) {
                        out.push(g);
                    }
                }
            }
            Node::SRef(sr) => {
                if let Some(g) = self.sref_dep(sr, host, at) {
                    out.push(g);
                }
            }
            _ => {}
        });
    }

    /// Makes sure a formula is calculated in this pass (v0 `ensureCalc`); a formula met while it is being
    /// calculated is circular.
    fn ensure_calc(&self, si: usize, at: u64) {
        let sh = &self.sheets[si];
        let (done, busy) =
            sh.computed.borrow().get(&at).map_or((false, false), |x| (x.pass == self.pass.get(), x.busy));
        if done {
            return;
        }
        if busy {
            let (r, c) = rc(at);
            let a = format!("{}!{}{}", sh.name, formula::refs::col_to_name(c), r + 1);
            let mut circ = self.circular.borrow_mut();
            if !circ.contains(&a) {
                circ.push(a);
            }
            return;
        }
        self.calc_cell(si, at);
    }

    /// Calculates one formula and lays out its spill (v0 `calcCell`).
    fn calc_cell(&self, si: usize, at: u64) {
        let sh = &self.sheets[si];
        let Some(ast) = sh.cells.get(&at).and_then(|(_, c)| match &c.content {
            Content::Formula(a) => Some(Arc::clone(a)),
            _ => None,
        }) else {
            return;
        };
        let (r, c) = rc(at);
        // while it calculates, a circular reader sees 0 (deterministic, like Excel's 0 for a new circular formula)
        let old_arr = {
            let mut comp = sh.computed.borrow_mut();
            let e = comp.entry(at).or_default();
            e.busy = true;
            e.val = Value::Num(0.0);
            e.arr.clone()
        };
        let ctx = Ctx::new(self, si, r, c);
        let v = ctx.finalize(ctx.eval(&ast));
        // release this anchor's previous spill (re-evaluation in the same pass)
        if let Some(m) = old_arr {
            let mut sp = sh.spill.borrow_mut();
            for i in 0..dim(m.rows) {
                for j in 0..dim(m.cols) {
                    if i > 0 || j > 0 {
                        let kk = key(r + i, c + j);
                        if sp.get(&kk).is_some_and(|x| x.0 == at) {
                            sp.remove(&kk);
                        }
                    }
                }
            }
        }
        let (val, arr) = match v {
            Value::Arr(m) => self.lay_out_spill(si, at, &m),
            other => (other, None),
        };
        let mut comp = sh.computed.borrow_mut();
        let e = comp.entry(at).or_default();
        e.val = val;
        e.arr = arr;
        e.busy = false;
        e.pass = self.pass.get();
    }

    /// Spills an array from its anchor, or gives `#SPILL!` when a cell, another array or a merge is in the way.
    fn lay_out_spill(&self, si: usize, at: u64, m: &Matrix) -> (Value, Option<Arc<Matrix>>) {
        let sh = &self.sheets[si];
        let (r, c) = rc(at);
        let (rows, cols) = (dim(m.rows), dim(m.cols));
        let mut blocked = u64::from(r) + u64::from(rows) > u64::from(MAX_ROWS)
            || u64::from(c) + u64::from(cols) > u64::from(MAX_COLS);
        if !blocked {
            let sp = sh.spill.borrow();
            let prev = sh.prev_spill.borrow();
            let comp = sh.computed.borrow();
            let pass = self.pass.get();
            // the array spilling here before keeps the cell until it is calculated (an existing spill isn't
            // displaced by a newcomer, whatever the calculation order; if it no longer reaches here, the
            // changed spill map brings another pass)
            let reserved = |kk: u64| {
                prev.as_ref().and_then(|p| p.get(&kk)).is_some_and(|&(y, _)| {
                    y != at
                        && sh.cells.get(&y).is_some_and(|x| x.1.is_formula())
                        && comp.get(&y).is_none_or(|x| x.pass != pass)
                })
            };
            'scan: for i in 0..rows {
                for j in 0..cols {
                    if i == 0 && j == 0 {
                        continue;
                    }
                    let kk = key(r + i, c + j);
                    let occupied = sh.cells.get(&kk).is_some_and(|x| x.1.has_content());
                    let other = sp.get(&kk).map_or_else(|| reserved(kk), |x| x.0 != at);
                    let merged = sh
                        .merges
                        .iter()
                        .any(|&(r1, c1, r2, c2)| (r1..=r2).contains(&(r + i)) && (c1..=c2).contains(&(c + j)));
                    if occupied || other || merged {
                        blocked = true;
                        if other {
                            self.incr.spill_conflict.set(true);
                        }
                        break 'scan;
                    }
                }
            }
        }
        if blocked {
            // remembered so that clearing what's in the way re-spills it (incremental recalculation)
            if let Some((_, cell)) = sh.cells.get(&at) {
                if let Content::Formula(ast) = &cell.content {
                    self.incr.block(si, at, ast, r + rows - 1, c + cols - 1);
                }
            }
            return (Value::Err(ErrCode::Spill), None);
        }
        let cells: Vec<Value> = m
            .cells
            .iter()
            .map(|x| match x {
                Value::Blank | Value::Missing => Value::Num(0.0),
                Value::Num(v) if !v.is_finite() => Value::Err(ErrCode::Num),
                Value::Ref(_) => Value::Err(ErrCode::Value),
                other => other.clone(),
            })
            .collect();
        let mut sp = sh.spill.borrow_mut();
        for i in 0..rows {
            for j in 0..cols {
                if i > 0 || j > 0 {
                    let seq = self.spill_seq.get() + 1;
                    self.spill_seq.set(seq);
                    sp.insert(key(r + i, c + j), (at, seq));
                }
            }
        }
        let first = cells.first().cloned().unwrap_or(Value::Blank);
        (first, Some(Arc::new(Matrix { rows: m.rows, cols: m.cols, cells })))
    }

    /// A spilled value during calculation (v0 `spillValue`): the anchor may not have been calculated yet in
    /// this pass.
    fn spill_value(&self, si: usize, at: u64, r: u32, c: u32) -> Value {
        let sh = &self.sheets[si];
        let mut a = sh.spill.borrow().get(&at).map(|x| x.0);
        if a.is_none() {
            let pa = sh.prev_spill.borrow().as_ref().and_then(|p| p.get(&at).map(|x| x.0));
            if let Some(pa) = pa {
                let pending = sh.cells.get(&pa).is_some_and(|x| x.1.is_formula())
                    && sh.computed.borrow().get(&pa).is_none_or(|x| x.pass != self.pass.get());
                if pending {
                    self.ensure_calc(si, pa);
                    a = sh.spill.borrow().get(&at).map(|x| x.0);
                }
            }
        }
        let Some(a) = a else { return Value::Blank };
        let (ar, ac) = rc(a);
        sh.computed
            .borrow()
            .get(&a)
            .and_then(|x| x.arr.as_ref().map(|m| m.get((r - ar) as usize, (c - ac) as usize).clone()))
            .unwrap_or(Value::Blank)
    }

    /// Evaluates a formula as if in cell (r, c), without spilling (v0 `evaluateFormula`: F9 on part of a
    /// formula, Function Arguments).
    #[must_use]
    pub fn evaluate(&self, src: &str, sheet: usize, r: u32, c: u32) -> Value {
        calc::evaluate(self, src, sheet, r, c)
    }
}

/// Seconds since 1970 now (UTC).
fn unix_secs() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_secs_f64())
}

/// The current year at `offset` minutes east of UTC, for dates typed without one.
#[allow(clippy::cast_possible_truncation)] // whole days since 1970
fn this_year(offset: i32) -> i32 {
    let days = ((unix_secs() + f64::from(offset) * 60.0) / 86_400.0).floor() as i64;
    // civil-from-days (H. Hinnant), year only
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let year = yoe + era * 400 + i64::from(mp >= 10);
    i32::try_from(year).unwrap_or(2026)
}

/// A copied (or cut) block of cells.
#[derive(Debug, Clone)]
pub struct Clip {
    /// The sheet it came from.
    pub sheet: usize,
    /// Where it came from.
    pub rect: Rect,
    /// Its cells, row by row.
    pub rows: Vec<Vec<ClipCell>>,
    /// Merges inside it, relative to its top-left cell.
    pub merges: Vec<Rect>,
    /// Cut (pasting moves it).
    pub cut: bool,
    /// The conditional formats and validations over it.
    pub rules: Vec<ClipRule>,
}

/// A conditional format or validation over (part of) a copied block.
#[derive(Debug, Clone)]
pub struct ClipRule {
    /// A validation (else a conditional format).
    pub validation: bool,
    /// The rule's first cell (its formulas are written for it).
    pub anchor: (u32, u32),
    /// Its areas inside the block, relative to the block's top-left.
    pub pieces: Vec<Rect>,
    /// The rule (no areas).
    pub rule: RangeRule,
}

/// One copied cell.
#[derive(Debug, Clone)]
pub struct ClipCell {
    /// What it held.
    pub content: Content,
    /// Its style (its row's or column's when it had no cell).
    pub style: Option<Arc<Style>>,
    /// Its note.
    pub note: Option<Arc<str>>,
    /// Typed with an apostrophe.
    pub quoted: bool,
    /// The value it showed.
    pub shown: Value,
}

/// What [`Book::paste`] pastes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PasteMode {
    /// Everything.
    All,
    /// Values (formulas' results) only, keeping the target's formats.
    Values,
    /// Formulas and constants, keeping the target's formats.
    Formulas,
    /// Formats only.
    Formats,
    /// Everything, rows and columns swapped.
    Transpose,
}

/// A shown value as a cell's content (blank: nothing).
fn value_content(v: &Value) -> Content {
    match v {
        Value::Blank | Value::Missing => Content::Empty,
        other => Content::Value(other.clone()),
    }
}

/// What [`Book::clear`] removes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Clear {
    /// Values and formulas.
    Contents,
    /// Cell, row and column styles.
    Formats,
    /// Notes.
    Notes,
    /// Everything, with merges inside the area.
    All,
}

/// Which way cells move when cells are inserted or deleted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    /// Insert: the cells below move down.
    Down,
    /// Insert: the cells to the right move right.
    Right,
    /// Delete: the cells below move up.
    Up,
    /// Delete: the cells to the right move left.
    Left,
}

/// Rows or columns inserted (`count > 0`) or deleted at index `at`.
struct Shift {
    axis: Axis,
    at: i64,
    count: i64,
    /// Rows or columns in a sheet.
    max: i64,
}

impl Shift {
    fn new(axis: Axis, at: u32, count: i64) -> Self {
        Self { axis, at: i64::from(at), count, max: i64::from(if axis == Axis::Rows { MAX_ROWS } else { MAX_COLS }) }
    }
    /// A key's row (or column).
    fn index(&self, k: u64) -> i64 {
        let (r, c) = rc(k);
        i64::from(if self.axis == Axis::Rows { r } else { c })
    }
    /// Where an index goes (`None`: deleted, or pushed off the sheet).
    fn moved(&self, i: i64) -> Option<i64> {
        if self.count > 0 {
            let j = if i >= self.at { i + self.count } else { i };
            (j < self.max).then_some(j)
        } else if i >= self.at && i < self.at - self.count {
            None
        } else if i >= self.at - self.count {
            Some(i + self.count)
        } else {
            Some(i)
        }
    }
    /// A key with its row (or column) replaced.
    fn rekey(&self, k: u64, j: i64) -> u64 {
        let (r, c) = rc(k);
        let j = u32::try_from(j).unwrap_or(0);
        if self.axis == Axis::Rows {
            key(j, c)
        } else {
            key(r, j)
        }
    }
}

/// Extra full passes while the spill layout keeps changing (v0 `Workbook.MAX_RESPILL`).
pub const MAX_RESPILL: u32 = 8;

/// Styles of whole rows or columns, in the order they were first set (v0 keeps a Map; whole-column
/// formatting creates cells in this order).
pub type BandStyles = indexmap::IndexMap<u32, Arc<Style>, rustc_hash::FxBuildHasher>;

/// Band styles after a shift, in the same order.
fn shift_bands_map(m: &BandStyles, moved: &dyn Fn(i64) -> Option<i64>) -> BandStyles {
    m.iter()
        .filter_map(|(&i, v)| moved(i64::from(i)).and_then(|j| u32::try_from(j).ok()).map(|j| (j, Arc::clone(v))))
        .collect()
}

/// A row/column-indexed map after a shift (v0 `shiftIndexMap`).
fn shift_map<V: Clone>(m: &FxHashMap<u32, V>, moved: &dyn Fn(i64) -> Option<i64>) -> FxHashMap<u32, V> {
    m.iter()
        .filter_map(|(&i, v)| moved(i64::from(i)).and_then(|j| u32::try_from(j).ok()).map(|j| (j, v.clone())))
        .collect()
}

/// A rectangle after rows or columns are inserted or deleted (v0 `shiftRect`); `None` when deleted.
/// An area after cells were inserted or deleted in a band of columns (rows shifting, `axis` rows) or of
/// rows: the part inside the band shifts as rows or columns would; an area across the band's edge splits,
/// the parts outside it staying (v0 `moveArea` in `Ops.shiftCells`).
fn move_area(g: Rect, axis: Axis, at: i64, count: i64, band: (i64, i64)) -> Vec<Rect> {
    let rows = axis == Axis::Rows;
    // the area's extent across the band
    let (a1, a2) = if rows { (i64::from(g.1), i64::from(g.3)) } else { (i64::from(g.0), i64::from(g.2)) };
    let (lo, hi) = (a1.max(band.0), a2.min(band.1));
    if lo > hi {
        return vec![g];
    }
    let part = |x: i64, y: i64| {
        let (x, y) = (u32::try_from(x).unwrap_or(0), u32::try_from(y).unwrap_or(0));
        if rows {
            (g.0, x, g.2, y)
        } else {
            (x, g.1, y, g.3)
        }
    };
    let mid = part(lo, hi);
    let moved = shift_rect(mid, axis, at, count);
    if moved == Some(mid) {
        return vec![g];
    }
    let mut out = Vec::new();
    if a1 < lo {
        out.push(part(a1, lo - 1));
    }
    out.extend(moved);
    if a2 > hi {
        out.push(part(hi + 1, a2));
    }
    out
}

/// A chart's data range follows the shift; one deleted whole, or not an address (`Sheet1!A1:B2`, empty for a
/// PivotChart), is left as it is (v0 `Ops.structural`).
fn shift_chart(ch: &mut Json, axis: Axis, at: i64, count: i64) {
    let Some(text) = ch.get("range").and_then(Json::as_str) else { return };
    let Some(g) = formula::refs::parse_range(&text.replace('$', "")) else { return };
    if let Some((r1, c1, r2, c2)) = shift_rect((g.r1, g.c1, g.r2, g.c2), axis, at, count) {
        ch["range"] = Json::String(range_addr(r1, c1, r2, c2));
    }
}

/// `A1`, `A1:B2`, `A:B` or `1:2` (v0 `rangeAddr`).
pub(crate) fn range_addr(r1: u32, c1: u32, r2: u32, c2: u32) -> String {
    use formula::refs::{col_to_name, MAX_COLS, MAX_ROWS};
    let a = |r: u32, c: u32| format!("{}{}", col_to_name(c), r + 1);
    if r1 == r2 && c1 == c2 {
        a(r1, c1)
    } else if r1 == 0 && r2 == MAX_ROWS - 1 {
        format!("{}:{}", col_to_name(c1), col_to_name(c2))
    } else if c1 == 0 && c2 == MAX_COLS - 1 {
        format!("{}:{}", r1 + 1, r2 + 1)
    } else {
        format!("{}:{}", a(r1, c1), a(r2, c2))
    }
}

fn shift_rect(rect: Rect, axis: Axis, at: i64, count: i64) -> Option<Rect> {
    let rows = axis == Axis::Rows;
    let max = i64::from(if rows { MAX_ROWS } else { MAX_COLS });
    let (mut lo, mut hi) =
        if rows { (i64::from(rect.0), i64::from(rect.2)) } else { (i64::from(rect.1), i64::from(rect.3)) };
    // whole rows stay whole rows as columns move (whole columns as rows move), as Excel keeps $3:$4
    if lo == 0 && hi == max - 1 {
        return Some(rect);
    }
    if count > 0 {
        if lo >= at {
            lo += count;
        }
        if hi >= at {
            hi = (max - 1).min(hi + count);
        }
        if lo >= max {
            return None;
        }
    } else {
        let del = -count;
        let end = at + del - 1;
        if lo >= at && hi <= end {
            return None;
        }
        if lo > end {
            lo -= del;
        } else if lo >= at {
            lo = at;
        }
        if hi > end {
            hi -= del;
        } else if hi >= at {
            hi = at - 1;
        }
        if hi < lo {
            return None;
        }
    }
    let (lo, hi) = (u32::try_from(lo).ok()?, u32::try_from(hi).ok()?);
    Some(if rows { (lo, rect.1, hi, rect.3) } else { (rect.0, lo, rect.2, hi) })
}

fn overlaps(a: Rect, b: Rect) -> bool {
    a.0 <= b.2 && a.2 >= b.0 && a.1 <= b.3 && a.3 >= b.1
}

fn dim(n: usize) -> u32 {
    u32::try_from(n).unwrap_or(u32::MAX)
}

/// Formula rows by column for one sheet, columns in first-seen order.
#[derive(Default)]
struct ColIndex {
    cols: Vec<(u32, Vec<u32>)>,
    at: FxHashMap<u32, usize>,
}

impl ColIndex {
    fn push(&mut self, c: u32, r: u32) {
        let i = *self.at.entry(c).or_insert_with(|| {
            self.cols.push((c, Vec::new()));
            self.cols.len() - 1
        });
        self.cols[i].1.push(r);
    }
}

fn collect_rows(s: usize, rows: &[u32], c: u32, r1: u32, r2: u32, out: &mut Vec<(usize, u64)>) {
    let lo = rows.partition_point(|&x| x < r1);
    for &r in rows[lo..].iter().take_while(|&&r| r <= r2) {
        out.push((s, key(r, c)));
    }
}

/// Visits every node of a formula (v0 `walk`).
fn walk(n: &Node, f: &mut dyn FnMut(&Node)) {
    f(n);
    match n {
        Node::Fn(_, args) => args.iter().for_each(|a| walk(a, f)),
        Node::Bin(_, a, b) => {
            walk(a, f);
            walk(b, f);
        }
        Node::Un(_, a) | Node::Pct(a) | Node::Paren(a) => walk(a, f),
        Node::Arr(rows) => rows.iter().flatten().for_each(|a| walk(a, f)),
        _ => {}
    }
}

fn uses_subtotal(n: &Node) -> bool {
    let mut found = false;
    walk(n, &mut |x| {
        if let Node::Fn(name, _) = x {
            if name == "SUBTOTAL" || name == "AGGREGATE" {
                found = true;
            }
        }
    });
    found
}

impl Host for Book {
    fn cell_value(&self, sheet: usize, r: u32, c: u32) -> Value {
        let Some(sh) = self.sheets.get(sheet) else { return Value::Blank };
        if let Some(x) = &sh.external {
            return x.value(r, c);
        }
        let k = key(r, c);
        if let Some((_, cell)) = sh.cells.get(&k) {
            match &cell.content {
                Content::Formula(_) => {
                    self.ensure_calc(sheet, k);
                    return sh.computed.borrow().get(&k).map_or(Value::Blank, |x| x.val.clone());
                }
                Content::Value(v) if !matches!(v, Value::Blank) => return v.clone(),
                _ => {}
            }
        }
        self.spill_value(sheet, k, r, c)
    }
    fn sheet_index(&self, name: &str) -> Option<usize> {
        self.sheet_by_name(name)
    }
    fn used_extent(&self, sheet: usize) -> (u32, u32) {
        if let Some(x) = self.sheets.get(sheet).and_then(|s| s.external.as_ref()) {
            return x.extent();
        }
        self.sheets.get(sheet).and_then(Sheet::used_extent).unwrap_or((0, 0))
    }
    fn lookup_name(&self, name: &str, sheet: usize) -> Option<(Arc<Node>, usize)> {
        let d = self.find_name(name, Some(sheet))?;
        let host = d.sheet.as_deref().and_then(|s| self.sheet_by_name(s)).unwrap_or(sheet);
        Some((Arc::clone(&d.ast), host))
    }
    fn current_year(&self) -> i32 {
        self.year
    }
    fn now_serial(&self) -> f64 {
        // 1970-01-01 is serial 25569
        25569.0 + (unix_secs() + f64::from(self.utc_offset) * 60.0) / 86_400.0
    }
    fn cell_formula(&self, sheet: usize, r: u32, c: u32) -> Option<Arc<Node>> {
        match &self.sheets.get(sheet)?.cell(r, c)?.content {
            Content::Formula(a) => Some(Arc::clone(a)),
            _ => None,
        }
    }
    fn sheet_name(&self, sheet: usize) -> String {
        self.sheets.get(sheet).map(|s| s.name.clone()).unwrap_or_default()
    }
    fn sheet_count(&self) -> usize {
        self.sheets.len()
    }
    fn cell_style(&self, sheet: usize, r: u32, c: u32) -> CellStyle {
        self.sheets.get(sheet).and_then(|s| s.style_at(r, c)).map(|st| st.facts()).unwrap_or_default()
    }
    fn col_width(&self, sheet: usize, c: u32) -> Option<f64> {
        self.sheets.get(sheet)?.col_widths.get(&c).copied()
    }
    fn spill_extent(&self, sheet: usize, r: u32, c: u32) -> Option<(u32, u32)> {
        let sh = self.sheets.get(sheet)?;
        let k = key(r, c);
        if !sh.cells.get(&k).is_some_and(|x| x.1.is_formula()) {
            return None;
        }
        self.ensure_calc(sheet, k);
        let comp = sh.computed.borrow();
        let m = comp.get(&k)?.arr.as_ref()?;
        Some((dim(m.rows), dim(m.cols)))
    }
    fn row_hidden(&self, sheet: usize, r: u32) -> bool {
        self.sheets.get(sheet).is_some_and(|s| s.hidden_rows.contains(&r) || s.filtered_rows.contains(&r))
    }
    fn row_filtered(&self, sheet: usize, r: u32) -> bool {
        self.sheets.get(sheet).is_some_and(|s| s.filtered_rows.contains(&r))
    }
    fn has_subtotal(&self, sheet: usize, r: u32, c: u32) -> bool {
        self.cell_formula(sheet, r, c).is_some_and(|a| uses_subtotal(&a))
    }
    fn struct_ref(&self, s: &StructRef, sheet: usize, r: u32, c: u32) -> Result<RefV, ErrCode> {
        let (sheet, (r1, c1, r2, c2)) = self.resolve_sref(s, Some(sheet), Some(r), Some(c), false)?;
        Ok(RefV { sheet, r1, c1, r2, c2 })
    }
    fn table_body(&self, name: &str) -> Option<RefV> {
        let (sheet, (r1, c1, r2, c2)) = Book::table_body(self, name)?;
        Some(RefV { sheet, r1, c1, r2, c2 })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restore_goes_back_to_a_saved_copy() {
        let mut b = Book::new(1);
        b.set_input(0, 0, 0, "2").expect("set");
        b.set_input(0, 0, 1, "=A1*3").expect("set");
        b.set_input(0, 1, 0, "=SUM(A1:B1)").expect("set");
        b.define_name("Two", "=Sheet1!$A$1", None).expect("name");
        b.recalc();
        let saved = b.save();
        b.shift(0, Axis::Rows, 0, 1).expect("insert");
        b.delete_name("Two", None);
        b.recalc();
        assert_eq!(b.value(0, 1, 1), Value::Num(6.0));
        b.restore(&saved);
        b.recalc();
        assert_eq!(b.value(0, 0, 1), Value::Num(6.0));
        assert_eq!(b.value(0, 1, 0), Value::Num(8.0));
        assert_eq!(b.value(0, 2, 0), Value::Blank);
        assert_eq!(b.evaluate("=Two", 0, 5, 5), Value::Num(2.0));
        // the copy stays usable: a later restore goes back again
        b.set_input(0, 0, 0, "10").expect("set");
        b.recalc();
        b.restore(&saved);
        b.recalc();
        assert_eq!(b.value(0, 1, 0), Value::Num(8.0));
    }

    fn num(book: &Book, sheet: usize, addr: &str) -> Value {
        let (row, col) = formula::refs::parse_addr(addr).expect("address");
        book.value(sheet, row, col)
    }
    fn set(book: &mut Book, sheet: usize, addr: &str, text: &str) {
        let (row, col) = formula::refs::parse_addr(addr).expect("address");
        book.set_input(sheet, row, col, text).expect("input");
    }

    #[test]
    fn calculates_in_dependency_order() {
        let mut b = Book::new(1);
        set(&mut b, 0, "A3", "=A2*2");
        set(&mut b, 0, "A2", "=A1+1");
        set(&mut b, 0, "A1", "5");
        b.recalc();
        assert_eq!(num(&b, 0, "A3"), Value::Num(12.0));
        set(&mut b, 0, "A1", "10");
        b.recalc();
        assert_eq!(num(&b, 0, "A3"), Value::Num(22.0));
    }

    #[test]
    fn spills_and_blocks() {
        let mut b = Book::new(1);
        set(&mut b, 0, "A1", "=SEQUENCE(3)");
        set(&mut b, 0, "B1", "=SUM(A1#)");
        b.recalc();
        assert_eq!(num(&b, 0, "A3"), Value::Num(3.0));
        assert_eq!(num(&b, 0, "B1"), Value::Num(6.0));
        assert_eq!(b.sheets[0].spill_anchor(2, 0), Some((0, 0)));
        set(&mut b, 0, "A2", "x");
        b.recalc();
        assert_eq!(num(&b, 0, "A1"), Value::Err(ErrCode::Spill));
        assert_eq!(num(&b, 0, "B1"), Value::Err(ErrCode::Ref));
    }

    #[test]
    fn reports_circular_references() {
        let mut b = Book::new(1);
        set(&mut b, 0, "A1", "=B1+1");
        set(&mut b, 0, "B1", "=A1+1");
        b.recalc();
        // as v0: B1 is calculated first (A1 depends on it), reads A1, which meets B1 mid-calculation (0)
        assert_eq!(*b.circular.borrow(), vec!["Sheet1!B1".to_string()]);
        assert_eq!(num(&b, 0, "A1"), Value::Num(1.0));
        assert_eq!(num(&b, 0, "B1"), Value::Num(2.0));
    }

    #[test]
    fn names_and_other_sheets() {
        let mut b = Book::new(2);
        set(&mut b, 1, "B2", "7");
        b.define_name("Rate", "=Sheet2!$B$2", None).expect("name");
        set(&mut b, 0, "A1", "=Rate*Sheet2!B2");
        b.recalc();
        assert_eq!(num(&b, 0, "A1"), Value::Num(49.0));
        assert!(b.define_name("A1", "=1", None).is_err());
        assert!(b.define_name("R1C1", "=1", None).is_err());
        assert!(b.define_name("RC", "=1", None).is_err());
        assert!(b.define_name("R", "=1", None).is_ok(), "as v0");
        assert!((2026..2200).contains(&this_year(0)));
    }

    #[test]
    fn typed_input() {
        let mut b = Book::new(1);
        set(&mut b, 0, "A1", "5%");
        set(&mut b, 0, "A2", "'007");
        set(&mut b, 0, "A3", "TRUE");
        b.recalc();
        assert_eq!(num(&b, 0, "A1"), Value::Num(0.05));
        assert_eq!(b.sheets[0].cell(0, 0).and_then(|c| c.style.as_ref()).and_then(|s| s.nf()), Some("0%"));
        assert_eq!(num(&b, 0, "A2"), Value::text("007"));
        assert_eq!(num(&b, 0, "A3"), Value::Bool(true));
        assert!(b.set_input(0, 5, 0, "=SUM(").is_err());
    }

    #[test]
    fn reports_a_self_reference_after_an_error() {
        // v0's SUM stops at D1's error and never reads F10; Rust reads the range and reports the cycle
        // (Excel's check is static). The value agrees (ADR-0011).
        let mut b = Book::new(1);
        set(&mut b, 0, "D1", "#N/A");
        set(&mut b, 0, "F10", "=SUM(D:H)");
        b.recalc();
        assert_eq!(num(&b, 0, "F10"), Value::Err(ErrCode::NA));
        assert_eq!(*b.circular.borrow(), vec!["Sheet1!F10".to_string()]);
    }

    #[test]
    fn merges_block_spills_and_lose_content() {
        let mut b = Book::new(1);
        set(&mut b, 0, "B2", "x");
        set(&mut b, 0, "A1", "=SEQUENCE(3)");
        b.merge(0, (1, 1, 2, 1));
        b.recalc();
        assert_eq!(num(&b, 0, "A1"), Value::Num(1.0));
        assert_eq!(num(&b, 0, "B2"), Value::text("x"), "the top-left keeps its value");
        set(&mut b, 0, "B3", "y");
        b.merge(0, (0, 0, 1, 0));
        b.recalc();
        assert_eq!(num(&b, 0, "A1"), Value::Err(ErrCode::Spill));
        b.unmerge(0, (0, 0, 0, 0));
        b.recalc();
        assert_eq!(num(&b, 0, "A2"), Value::Num(2.0));
    }

    #[test]
    fn an_existing_spill_keeps_its_cells() {
        // E1, older than both arrays, reads D2, so dependency order calculates D2's array before B4's; B4
        // spilled first and keeps D4, whatever E1 later reads
        let mut b = Book::new(1);
        set(&mut b, 0, "E1", "=D2");
        b.recalc();
        set(&mut b, 0, "B4", "=SEQUENCE(2,3)");
        b.recalc();
        set(&mut b, 0, "D2", "=SEQUENCE(3,3)");
        b.recalc();
        assert_eq!((num(&b, 0, "B4"), num(&b, 0, "D2")), (Value::Num(1.0), Value::Err(ErrCode::Spill)));
        set(&mut b, 0, "E1", "=1");
        b.recalc();
        assert_eq!((num(&b, 0, "B4"), num(&b, 0, "D2")), (Value::Num(1.0), Value::Err(ErrCode::Spill)));
        // B4 shrinking frees D4
        set(&mut b, 0, "B4", "=SEQUENCE(1,1)");
        b.recalc();
        assert_eq!((num(&b, 0, "D2"), num(&b, 0, "F4")), (Value::Num(1.0), Value::Num(9.0)));
    }

    #[test]
    fn readers_wait_for_a_spill_that_settles_late() {
        // C2's array held D2; C2 now reads D1, so D1 is calculated while D2 is still C2's (#SPILL!), and spills
        // only in the next pass, where Sheet1!A10 (ordered by the old layout) has already read D2: a third pass
        // orders it after D1
        let mut b = Book::new(2);
        set(&mut b, 1, "F5", "p");
        set(&mut b, 1, "G5", "q");
        set(&mut b, 1, "C2", "=OFFSET(E5,0,1,1,2)");
        set(&mut b, 1, "D1", "=SEQUENCE(2,1)");
        set(&mut b, 0, "A10", "=Sheet2!D2");
        b.recalc();
        assert_eq!((num(&b, 1, "D1"), num(&b, 0, "A10")), (Value::Err(ErrCode::Spill), Value::text("q")));
        set(&mut b, 1, "C2", "=D1+0");
        b.recalc();
        assert_eq!((num(&b, 1, "D2"), num(&b, 0, "A10")), (Value::Num(2.0), Value::Num(2.0)));
    }

    #[test]
    fn formats_decide_typed_input() {
        let mut b = Book::new(1);
        b.set_style(0, 0, 0, Style::one("nf", Json::from("@")));
        set(&mut b, 0, "A1", "12");
        assert_eq!(num(&b, 0, "A1"), Value::text("12"));
        b.set_style(0, 1, 0, Style::one("nf", Json::from("0.00")));
        set(&mut b, 0, "A2", "5%");
        let nf = |b: &Book, r| {
            b.sheets[0].cell(r, 0).and_then(|c| c.style.as_ref()).and_then(|s| s.nf().map(str::to_string))
        };
        assert_eq!(nf(&b, 1).as_deref(), Some("0.00"), "an implied format applies only without one");
        set(&mut b, 0, "A3", "5%");
        assert_eq!(nf(&b, 2).as_deref(), Some("0%"));
    }

    #[test]
    fn subtotal_tells_filtered_from_hidden_rows() {
        let mut b = Book::new(1);
        for (r, v) in ["1", "2", "4"].iter().enumerate() {
            b.set_input(0, u32::try_from(r).expect("row"), 0, v).expect("input");
        }
        set(&mut b, 0, "B1", "=SUBTOTAL(9,A1:A3)");
        set(&mut b, 0, "B2", "=SUBTOTAL(109,A1:A3)");
        b.sheets[0].hidden_rows.insert(1);
        b.sheets[0].filtered_rows.insert(2);
        b.recalc();
        assert_eq!(num(&b, 0, "B1"), Value::Num(3.0), "9 skips filtered rows only");
        assert_eq!(num(&b, 0, "B2"), Value::Num(1.0), "109 skips hidden rows too");
    }
}
