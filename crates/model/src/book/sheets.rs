// SPDX-License-Identifier: MIT OR Apache-2.0
//! Sheets and their furniture: adding, renaming, moving and deleting sheets (v0 `addSheet`, `renameSheet`,
//! `moveSheet`, `removeSheet`), notes, borders, hidden rows and columns, sizes and frozen panes.
use std::collections::BTreeMap;
use std::sync::Arc;

use formula::adjust;
use numfmt::input::is_js_space;
use serde_json::{json, Value as Json};

use super::{Axis, Book, Content, InputError, Rect, Sheet, Style, MAX_COLS, MAX_ROWS};

/// A border preset (v0 `Ops.applyBorders`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Borders {
    /// No borders.
    None,
    /// Every edge of every cell.
    All,
    /// Round the area.
    Outer,
    /// Round the area, medium weight.
    ThickOuter,
    /// Between the cells inside the area.
    Inner,
    /// Along the top.
    Top,
    /// Along the bottom.
    Bottom,
    /// Down the left.
    Left,
    /// Down the right.
    Right,
    /// A double line along the bottom.
    BottomDouble,
}

impl Borders {
    /// The preset named as in v0 (`"thickOuter"`).
    #[must_use]
    pub fn from_name(s: &str) -> Option<Self> {
        Some(match s {
            "none" => Self::None,
            "all" => Self::All,
            "outer" => Self::Outer,
            "thickOuter" => Self::ThickOuter,
            "inner" => Self::Inner,
            "top" => Self::Top,
            "bottom" => Self::Bottom,
            "left" => Self::Left,
            "right" => Self::Right,
            "bottomDouble" => Self::BottomDouble,
            _ => return None,
        })
    }
}

/// Why a sheet name is refused (v0 `validateSheetName`).
fn check_sheet_name(name: &str) -> Result<(), InputError> {
    let len = name.encode_utf16().count();
    if len == 0 || len > 31 {
        return Err(InputError("Sheet names must be 1-31 characters long.".into()));
    }
    if name.contains(['\\', '/', '?', '*', '[', ']', ':']) {
        return Err(InputError("Sheet names cannot contain : \\ / ? * [ ]".into()));
    }
    if name.starts_with('\'') || name.ends_with('\'') {
        return Err(InputError("Sheet names cannot begin or end with an apostrophe.".into()));
    }
    if name.to_lowercase() == "history" {
        return Err(InputError("\"History\" is a reserved sheet name.".into()));
    }
    Ok(())
}

impl Book {
    /// The next free "SheetN" name (v0 `nextSheetName`).
    #[must_use]
    pub fn next_sheet_name(&self) -> String {
        let mut n = self.sheets.len() + 1;
        while self.sheet_by_name(&format!("Sheet{n}")).is_some() {
            n += 1;
        }
        format!("Sheet{n}")
    }

    /// Adds an empty sheet at `index` (default: last); returns its index (v0 `addSheet`).
    ///
    /// # Errors
    /// The name is taken or not allowed.
    pub fn add_sheet(&mut self, name: Option<&str>, index: Option<usize>) -> Result<usize, InputError> {
        self.structure_changed();
        let name = name.map_or_else(|| self.next_sheet_name(), str::to_string);
        if self.sheet_by_name(&name).is_some() {
            return Err(InputError(format!("A sheet named \"{name}\" already exists.")));
        }
        check_sheet_name(&name)?;
        let at = index.unwrap_or(self.sheets.len()).min(self.sheets.len());
        self.sheets.insert(at, Sheet::new(&name));
        Ok(at)
    }

    /// Deletes a sheet (v0 `removeSheet`): references to it become `#REF!`, in formulas and names; names
    /// local to it go with it. Recalculate afterwards.
    ///
    /// # Errors
    /// It is the only sheet.
    pub fn remove_sheet(&mut self, sheet: usize) -> Result<(), InputError> {
        self.structure_changed();
        if self.sheets.len() <= 1 {
            return Err(InputError("A workbook must contain at least one visible sheet.".into()));
        }
        let gone = self.sheets[sheet].name.clone();
        for si in (0..self.sheets.len()).filter(|&i| i != sheet) {
            let changed: Vec<(u64, super::Cell)> = self.sheets[si]
                .cells
                .iter()
                .filter_map(|(k, (_, cell))| match &cell.content {
                    Content::Formula(ast) => {
                        let (g, changed) = adjust::delete_sheet_refs(ast, &gone);
                        changed.then(|| (*k, super::Cell { content: Content::Formula(Arc::new(g)), ..cell.clone() }))
                    }
                    _ => None,
                })
                .collect();
            for (k, cell) in changed {
                let (r, c) = super::rc(k);
                self.put(si, r, c, Some(cell));
            }
        }
        let lo = gone.to_lowercase();
        self.names.retain(|_, d| d.sheet.as_ref().is_none_or(|s| s.to_lowercase() != lo));
        for d in self.names.values_mut() {
            let (g, changed) = adjust::delete_sheet_refs(&d.ast, &gone);
            if changed {
                d.ast = Arc::new(g);
            }
        }
        self.sheets.remove(sheet);
        self.adjust_rules(&|_, a| adjust::delete_sheet_refs(a, &gone));
        Ok(())
    }

    /// Renames a sheet (v0 `renameSheet`): references to it follow, in formulas and names, and names local to
    /// it stay local to it.
    ///
    /// # Errors
    /// The name is taken by another sheet or not allowed.
    pub fn rename_sheet(&mut self, sheet: usize, name: &str) -> Result<(), InputError> {
        self.structure_changed();
        let name = name.trim_matches(is_js_space).to_string();
        check_sheet_name(&name)?;
        if self.sheet_by_name(&name).is_some_and(|i| i != sheet) {
            return Err(InputError(format!("A sheet named \"{name}\" already exists.")));
        }
        let old = self.sheets[sheet].name.clone();
        for sh in &mut self.sheets {
            for (_, cell) in sh.cells.values_mut() {
                if let Content::Formula(ast) = &cell.content {
                    let (g, changed) = adjust::rename_sheet(ast, &old, &name);
                    // v0 keeps the value until the recalculation
                    if changed {
                        cell.content = Content::Formula(Arc::new(g));
                    }
                }
            }
        }
        self.adjust_rules(&|_, a| adjust::rename_sheet(a, &old, &name));
        let lo = old.to_lowercase();
        let names = std::mem::take(&mut self.names);
        let mut moved = Vec::new();
        for (key, mut d) in names {
            let (g, changed) = adjust::rename_sheet(&d.ast, &old, &name);
            if changed {
                d.ast = Arc::new(g);
            }
            if d.sheet.as_ref().is_some_and(|s| s.to_lowercase() == lo) {
                d.sheet = Some(name.clone());
                moved.push(d);
            } else {
                self.names.insert(key, d);
            }
        }
        // the sheet's own names win over any left under its new name
        for d in moved {
            self.names.insert(Self::name_key(&d.name, Some(&name)), d);
        }
        self.sheets[sheet].name = name;
        Ok(())
    }

    /// Moves a sheet to another place in the tab order (v0 `moveSheet`).
    pub fn move_sheet(&mut self, from: usize, to: usize) {
        self.structure_changed();
        if from == to || from >= self.sheets.len() || to >= self.sheets.len() {
            return;
        }
        let sh = self.sheets.remove(from);
        self.sheets.insert(to, sh);
    }

    /// Sets or removes (`None` or "") the note on a cell (v0 `setNote`).
    pub fn set_note(&mut self, sheet: usize, r: u32, c: u32, note: Option<&str>) {
        let mut cell = self.sheets[sheet].cell(r, c).cloned().unwrap_or_default();
        cell.note = note.filter(|n| !n.is_empty()).map(Arc::from);
        let empty = matches!(cell.content, Content::Empty) && cell.style.is_none() && cell.note.is_none();
        // v0 keeps the value of a formula whose note changes
        let k = super::key(r, c);
        let comp = self.sheets[sheet].computed.borrow().get(&k).cloned();
        self.put(sheet, r, c, (!empty).then_some(cell));
        if let Some(comp) = comp.filter(|_| !empty) {
            self.sheets[sheet].computed.borrow_mut().insert(k, comp);
        }
    }

    /// The area cells exist in, styled or not (v0 `formattedExtent`): last row and column.
    #[must_use]
    pub fn formatted_extent(&self, sheet: usize) -> Option<(u32, u32)> {
        let mut out: Option<(u32, u32)> = None;
        for k in self.sheets[sheet].cells.keys() {
            let (r, c) = super::rc(*k);
            out = Some(out.map_or((r, c), |(r2, c2)| (r2.max(r), c2.max(c))));
        }
        out
    }

    /// Whole rows or columns cut down to the area cells exist in (v0 `Ops.clipToUsed`).
    #[must_use]
    pub fn clip_to_used(&self, sheet: usize, rect: Rect) -> Rect {
        let (r2, c2) = self.formatted_extent(sheet).map_or((rect.0, rect.1), |(r, c)| (r.max(rect.0), c.max(rect.1)));
        (rect.0, rect.1, rect.2.min(r2), rect.3.min(c2))
    }

    /// Draws a border preset on a rectangle (v0 `Ops.applyBorders`); whole rows or columns stop at the area
    /// in use. `line` is the line style (`"thin"`), `color` its colour.
    pub fn apply_borders(
        &mut self,
        sheet: usize,
        rect: Rect,
        preset: Borders,
        color: Option<&str>,
        line: Option<&str>,
    ) {
        let full = (rect.0 == 0 && rect.2 == MAX_ROWS - 1) || (rect.1 == 0 && rect.3 == MAX_COLS - 1);
        let rr = if full { self.clip_to_used(sheet, rect) } else { rect };
        let color = color.filter(|c| !c.is_empty()).unwrap_or("#000000");
        let b = json!({ "s": line.filter(|l| !l.is_empty()).unwrap_or("thin"), "c": color });
        for r in rr.0..=rr.2 {
            for c in rr.1..=rr.3 {
                let (top, bot, left, right) = (r == rr.0, r == rr.2, c == rr.1, c == rr.3);
                let mut p: BTreeMap<String, Json> = BTreeMap::new();
                let mut set = |k: &str, on: bool, v: &Json| {
                    if on {
                        p.insert(k.to_string(), v.clone());
                    }
                };
                match preset {
                    Borders::None => {
                        for k in ["bt", "bb", "bl", "br"] {
                            set(k, true, &Json::Null);
                        }
                    }
                    Borders::All => {
                        for k in ["bt", "bb", "bl", "br"] {
                            set(k, true, &b);
                        }
                    }
                    Borders::Outer | Borders::ThickOuter => {
                        let t = if preset == Borders::ThickOuter {
                            json!({ "s": "medium", "c": color })
                        } else {
                            b.clone()
                        };
                        set("bt", top, &t);
                        set("bb", bot, &t);
                        set("bl", left, &t);
                        set("br", right, &t);
                    }
                    Borders::Inner => {
                        set("bt", !top, &b);
                        set("bb", !bot, &b);
                        set("bl", !left, &b);
                        set("br", !right, &b);
                    }
                    Borders::Top => set("bt", top, &b),
                    Borders::Bottom => set("bb", bot, &b),
                    Borders::Left => set("bl", left, &b),
                    Borders::Right => set("br", right, &b),
                    Borders::BottomDouble => set("bb", bot, &json!({ "s": "double", "c": color })),
                }
                if !p.is_empty() {
                    let at = self.sheets[sheet].style_at(r, c);
                    self.set_style(sheet, r, c, Style::merge(at.as_deref(), &p));
                }
            }
        }
    }

    /// Hides or shows rows or columns `from..=to` (v0 `Ops.hide`).
    pub fn hide(&mut self, sheet: usize, axis: Axis, from: u32, to: u32, hide: bool) {
        self.structure_changed();
        let set = match axis {
            Axis::Rows => &mut self.sheets[sheet].hidden_rows,
            Axis::Cols => &mut self.sheets[sheet].hidden_cols,
        };
        for i in from..=to {
            if hide {
                set.insert(i);
            } else {
                set.remove(&i);
            }
        }
    }

    /// Hides (or shows) a row as filtered out (an AutoFilter's choice); SUBTOTAL and AGGREGATE skip it.
    pub fn set_filtered(&mut self, sheet: usize, row: u32, filtered: bool) {
        self.structure_changed();
        let set = &mut self.sheets[sheet].filtered_rows;
        if filtered {
            set.insert(row);
        } else {
            set.remove(&row);
        }
    }

    /// Column widths (`cols`) or row heights back to the sheet's default (v0 `setMapValue` deleting them).
    pub fn reset_sizes(&mut self, sheet: usize, cols: bool, at: &[u32]) {
        self.structure_changed();
        let sh = &mut self.sheets[sheet];
        for i in at {
            if cols {
                sh.col_widths.remove(i);
            } else {
                sh.row_heights.remove(i);
            }
        }
    }

    /// Sets column widths (v0 `Ops.setColWidth`: rounded, not below 0).
    pub fn set_col_width(&mut self, sheet: usize, cols: &[u32], w: f64) {
        self.structure_changed();
        let w = numfmt::jsnum::js_round(w).max(0.0);
        for &c in cols {
            self.sheets[sheet].col_widths.insert(c, w);
        }
    }

    /// Sets row heights (v0 `Ops.setRowHeight`: rounded, not below 0).
    pub fn set_row_height(&mut self, sheet: usize, rows: &[u32], h: f64) {
        self.structure_changed();
        let h = numfmt::jsnum::js_round(h).max(0.0);
        for &r in rows {
            self.sheets[sheet].row_heights.insert(r, h);
        }
    }

    /// Freezes the top `rows` rows and left `cols` columns (v0 `Ops.freeze`; 0, 0 unfreezes).
    pub fn freeze(&mut self, sheet: usize, rows: u32, cols: u32) {
        self.structure_changed();
        self.sheets[sheet].freeze = (rows, cols);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use calc::{ErrCode, Value};

    #[test]
    fn names_follow_sheet_rename_and_delete() {
        let mut b = Book::new(2);
        b.rename_sheet(0, "Data").expect("rename");
        b.rename_sheet(1, "Calc").expect("rename");
        b.set_input(0, 0, 0, "5").expect("set");
        b.set_input(1, 0, 0, "7").expect("set");
        b.define_name("Local", "=Data!$A$1*2", Some("Data")).expect("name");
        b.define_name("Other", "=Calc!$A$1", None).expect("name");
        b.set_input(0, 1, 0, "=Local").expect("set");
        b.set_input(0, 2, 0, "=Other").expect("set");
        b.recalc();
        assert_eq!(b.value(0, 1, 0), Value::Num(10.0));
        b.rename_sheet(0, " Numbers ").expect("rename");
        b.recalc();
        assert_eq!(b.sheets[0].name, "Numbers");
        assert_eq!(b.value(0, 1, 0), Value::Num(10.0), "the local name is found after the rename");
        assert!(b.rename_sheet(0, "calc").is_err(), "taken");
        assert!(b.rename_sheet(0, "a:b").is_err());
        b.remove_sheet(1).expect("delete");
        b.recalc();
        assert_eq!(b.value(0, 2, 0), Value::Err(ErrCode::Ref));
        assert!(b.remove_sheet(0).is_err(), "the last sheet stays");
        let at = b.add_sheet(None, Some(0)).expect("add");
        assert_eq!((at, b.sheets[0].name.as_str()), (0, "Sheet2"));
    }

    #[test]
    fn borders_and_notes() {
        let mut b = Book::new(1);
        b.apply_borders(0, (0, 0, 1, 1), Borders::Outer, None, None);
        let st =
            |b: &Book, r, c| b.sheets[0].style_at(r, c).map(|s| s.iter().map(|(k, _)| k.clone()).collect::<Vec<_>>());
        assert_eq!(st(&b, 0, 0), Some(vec!["bl".to_string(), "bt".to_string()]));
        assert_eq!(st(&b, 1, 1), Some(vec!["bb".to_string(), "br".to_string()]));
        b.apply_borders(0, (0, 0, 1, 1), Borders::None, None, None);
        assert_eq!(st(&b, 0, 0), None);
        b.set_note(0, 3, 3, Some("hi"));
        assert_eq!(b.sheets[0].cell(3, 3).and_then(|c| c.note.clone()).as_deref(), Some("hi"));
        b.set_note(0, 3, 3, None);
        assert!(b.sheets[0].cell(3, 3).is_none());
    }
}
