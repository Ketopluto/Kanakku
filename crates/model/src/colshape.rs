// SPDX-License-Identifier: MIT OR Apache-2.0
//! Inserting and deleting rows and columns of a [`Table`], with the v0 data-table semantics.
//!
//! The stored blocks are never rewritten:
//! - **Inserted rows** are new physical rows at the end of the table (a block with no segments, so every cell
//!   is blank until edited), placed at the chosen display position in `order.u32`. In a filtered view they are
//!   also placed in `view.u32`, and stay visible until the filters are reapplied (as v0 did).
//! - **Deleted rows** leave `order.u32` (and `view.u32`); their stored data is simply no longer shown.
//! - **Columns** have a stable storage index ([`ColumnMeta::store`]): inserting a column gives it a fresh index
//!   (blank everywhere), deleting one drops it from the display. Filters and sort keys, which the UI addresses
//!   by display position, are renumbered.

use std::collections::BTreeMap;
use std::fs;
use std::io;

use crate::colstore::{segment_path, BlockMeta, ColumnMeta, Table};

/// Segment file number of blocks added by row insertions (they have no segments; the file is empty).
pub const INSERTED_ROWS_FILE: u32 = u32::MAX - 1;

fn bad(msg: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, msg.into())
}

fn to_usize(x: u64) -> usize {
    usize::try_from(x).unwrap_or(usize::MAX)
}

impl Table {
    /// The display order of the live rows as a list (the stored order when there is no `order.u32`).
    fn order_list(&self) -> io::Result<Vec<u32>> {
        match self.read_order()? {
            Some(o) => Ok(o),
            None => (0..self.live_rows()).map(|p| u32::try_from(p).map_err(|_| bad("table too large"))).collect(),
        }
    }

    fn write_order(&mut self, order: &[u32]) -> io::Result<()> {
        crate::colview::write_u32s(&self.dir, "order.u32", order)?;
        self.meta.order = true;
        let len = order.len() as u64;
        self.meta.live = (len != self.meta.rows).then_some(len);
        Ok(())
    }

    fn after_shape_change(&mut self) -> io::Result<()> {
        if let Ok(mut fc) = self.find_cache.lock() {
            *fc = None;
        }
        self.meta.save(&self.dir)
    }

    /// Inserts `n` blank rows before display row `row` (`row` = the row count appends).
    ///
    /// # Errors
    /// A row outside the table, a table that would exceed 4 billion rows, or I/O errors.
    pub fn insert_rows(&mut self, row: u64, n: u64) -> io::Result<()> {
        let total = self.display_rows();
        if row > total {
            return Err(bad(format!("row {row} is outside the table")));
        }
        if n == 0 {
            return Ok(());
        }
        let first = self.meta.rows;
        let end = first.checked_add(n).filter(|&e| u32::try_from(e).is_ok()).ok_or_else(|| bad("too many rows"))?;
        let mut order = self.order_list()?;
        let new_rows: Vec<u32> = (first..end).map(|p| u32::try_from(p).unwrap_or(0)).collect();
        // position in the full order: before the physical row shown at `row`
        let opos = if self.meta.view_rows.is_some() {
            if row < total {
                let p = self.read_u32s("view.u32", row, 1)?[0];
                order.iter().position(|&x| x == p).unwrap_or(order.len())
            } else {
                order.len()
            }
        } else {
            to_usize(row)
        };
        order.splice(opos..opos, new_rows.iter().copied());
        if let Some(vr) = self.meta.view_rows {
            let mut view = self.read_u32s("view.u32", 0, to_usize(vr))?;
            view.splice(to_usize(row)..to_usize(row), new_rows.iter().copied());
            crate::colview::write_u32s(&self.dir, "view.u32", &view)?;
            self.meta.view_rows = Some(view.len() as u64);
        }
        // the new physical rows: one block without segments (blank until edited)
        let seg = segment_path(&self.dir, INSERTED_ROWS_FILE);
        if !seg.exists() {
            fs::write(&seg, b"")?;
        }
        self.meta.blocks.push(BlockMeta {
            row0: first,
            rows: u32::try_from(n).map_err(|_| bad("too many rows"))?,
            file: INSERTED_ROWS_FILE,
            cols: Vec::new(),
        });
        self.meta.rows = end;
        self.write_order(&order)?;
        self.after_shape_change()?;
        // calculated columns: evaluate the new rows
        let rows: Vec<u64> = (first..end).collect();
        self.recalc_after_insert(&rows)
    }

    /// Deletes `n` display rows from `row` (clamped to the table).
    ///
    /// # Errors
    /// A row outside the table, or I/O errors.
    pub fn delete_rows(&mut self, row: u64, n: u64) -> io::Result<()> {
        let total = self.display_rows();
        if row >= total {
            return Err(bad(format!("row {row} is outside the table")));
        }
        let n = n.min(total - row);
        if n == 0 {
            return Ok(());
        }
        let gone: Vec<u32> = match self.map_rows(row, to_usize(n))? {
            Some(v) => v,
            None => (row..row + n).map(|p| u32::try_from(p).unwrap_or(0)).collect(),
        };
        let mut del = vec![0u64; to_usize(self.meta.rows).div_ceil(64)];
        for p in &gone {
            del[(p >> 6) as usize] |= 1 << (p & 63);
        }
        let is_gone = |p: u32| del[(p >> 6) as usize] >> (p & 63) & 1 == 1;
        let mut order = self.order_list()?;
        order.retain(|&p| !is_gone(p));
        if let Some(vr) = self.meta.view_rows {
            let mut view = self.read_u32s("view.u32", 0, to_usize(vr))?;
            view.retain(|&p| !is_gone(p));
            crate::colview::write_u32s(&self.dir, "view.u32", &view)?;
            self.meta.view_rows = Some(view.len() as u64);
        }
        self.write_order(&order)?;
        self.after_shape_change()?;
        // whole-column aggregates change when rows disappear
        self.recalc_after_delete_rows()
    }

    /// Gives every column an explicit storage index (identity), before columns move.
    pub(crate) fn pin_storage(&mut self) {
        for (i, c) in self.meta.cols.iter_mut().enumerate() {
            if c.store.is_none() {
                c.store = Some(i);
            }
        }
    }

    /// Inserts a blank column named `name` before display column `at` (at the end when `None` or past it).
    ///
    /// # Errors
    /// I/O errors.
    pub fn add_column(&mut self, name: &str, at: Option<usize>) -> io::Result<()> {
        self.pin_storage();
        let ncols = self.meta.cols.len();
        let at = at.unwrap_or(ncols).min(ncols);
        // a storage index never used by any block, edit or column (deleted columns keep theirs)
        let fresh = self
            .meta
            .blocks
            .iter()
            .map(|b| b.cols.len())
            .chain(self.meta.cols.iter().filter_map(|c| c.store.map(|s| s + 1)))
            .chain(self.edits.by_col.keys().map(|k| k + 1))
            .max()
            .unwrap_or(0);
        let name = if name.trim().is_empty() { format!("Column{}", ncols + 1) } else { name.to_string() };
        self.meta.cols.insert(at, ColumnMeta { name, store: Some(fresh), ..ColumnMeta::default() });
        let shift = |c: usize| if c >= at { c + 1 } else { c };
        if let Some(f) = self.meta.filters.take() {
            self.meta.filters = Some(f.into_iter().map(|(c, v)| (shift(c), v)).collect());
        }
        if let Some(keys) = self.meta.sort.as_mut() {
            for k in keys {
                k.col = shift(k.col);
            }
        }
        self.after_shape_change()
    }

    /// Deletes display columns `c0..=c1`.
    ///
    /// # Errors
    /// Columns outside the table, deleting every column, or I/O errors.
    pub fn delete_columns(&mut self, c0: usize, c1: usize) -> io::Result<()> {
        let ncols = self.meta.cols.len();
        if c0 > c1 || c1 >= ncols {
            return Err(bad("those columns are outside the table"));
        }
        let gone = c1 - c0 + 1;
        if gone == ncols {
            return Err(bad("a data table needs at least one column"));
        }
        self.pin_storage();
        let removed: Vec<usize> = (c0..=c1).map(|c| self.sc(c)).collect();
        let gone_ids: std::collections::HashSet<u64> = self.meta.cols[c0..=c1].iter().filter_map(|c| c.id).collect();
        // results of deleted calculated columns are deleted with them
        let gone_results: Vec<(usize, Vec<u32>)> = (c0..=c1)
            .filter(|&c| self.meta.cols[c].formula.is_some())
            .map(|c| {
                let s = self.sc(c);
                (s, self.meta.blocks.iter().filter_map(|b| b.cols.get(s).and_then(|x| x.f)).collect())
            })
            .collect();
        self.meta.cols.drain(c0..=c1);
        let remap = |c: usize| -> Option<usize> {
            if c < c0 {
                Some(c)
            } else if c > c1 {
                Some(c - gone)
            } else {
                None
            }
        };
        let mut filters_changed = false;
        if let Some(f) = self.meta.filters.take() {
            let mut kept = BTreeMap::new();
            for (c, v) in f {
                if let Some(n) = remap(c) {
                    kept.insert(n, v);
                } else {
                    filters_changed = true;
                }
            }
            self.meta.filters = (!kept.is_empty()).then_some(kept);
        }
        for s in removed {
            let _ = fs::remove_file(self.dir.join(format!("fbits-{s}.bits")));
        }
        if let Some(keys) = self.meta.sort.take() {
            let kept: Vec<_> = keys
                .into_iter()
                .filter_map(|mut k| {
                    k.col = remap(k.col)?;
                    Some(k)
                })
                .collect();
            // the rows stay in their sorted order even if no sort key is left
            self.meta.order = true;
            self.meta.sort = (!kept.is_empty()).then_some(kept);
        }
        if filters_changed {
            let order = self.read_order()?.unwrap_or_default();
            self.rebuild_view(&order)?;
        }
        self.after_shape_change()?;
        // calculated columns that referred to them now show #REF!
        self.recalc_after_delete_columns(&gone_ids, gone_results)
    }
}
