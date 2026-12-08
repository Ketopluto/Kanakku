// SPDX-License-Identifier: MIT OR Apache-2.0
//! Sheets whose cells live elsewhere: a data table of the app (millions of rows in the on-disk column
//! store) shown as a sheet. Row 0 is the header (the column names), row `r` the table's row `r - 1` in the
//! order the table is shown (sorted, filtered). Formulas on other sheets read them through
//! [`calc::Host::cell_value`], a column block at a time.

use std::fmt;
use std::sync::{Arc, Mutex};

use calc::Value;
use rustc_hash::FxHashMap;

/// Where an outside sheet's rows come from.
pub trait Rows: Send + Sync {
    /// Data rows (the header not counted) and columns.
    fn shape(&self) -> (u64, u32);
    /// A column's header (its name).
    fn header(&self, col: u32) -> Value;
    /// Values of a column for data rows `row0..row0 + n` (fewer at the end of the table).
    fn column(&self, col: u32, row0: u64, n: usize) -> Vec<Value>;
}

/// Rows read at a time.
const BLOCK: u64 = 65_536;
/// Blocks kept (a block of one column is at most 64k values).
const KEPT: usize = 256;

/// An outside sheet, with the blocks it read (cleared when the table changes).
pub struct External {
    src: Arc<dyn Rows>,
    cache: Mutex<Cache>,
}

/// A column's block: when it was last read, and its values.
type Block = (u64, Arc<Vec<Value>>);

#[derive(Default)]
struct Cache {
    shape: Option<(u64, u32)>,
    blocks: FxHashMap<(u32, u64), Block>,
    tick: u64,
}

impl fmt::Debug for External {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("External")
    }
}

/// The value at an index of a block.
fn at(vals: &[Value], i: u64) -> Value {
    usize::try_from(i).ok().and_then(|i| vals.get(i)).cloned().unwrap_or(Value::Blank)
}

impl External {
    /// An outside sheet reading `src`.
    pub fn new(src: Arc<dyn Rows>) -> Self {
        Self { src, cache: Mutex::new(Cache::default()) }
    }

    fn shape(&self, c: &mut Cache) -> (u64, u32) {
        *c.shape.get_or_insert_with(|| self.src.shape())
    }

    /// The value at (r, c): the header in row 0.
    pub fn value(&self, r: u32, col: u32) -> Value {
        let Ok(mut cache) = self.cache.lock() else { return Value::Blank };
        let (rows, cols) = self.shape(&mut cache);
        if col >= cols {
            return Value::Blank;
        }
        if r == 0 {
            return self.src.header(col);
        }
        let row = u64::from(r) - 1;
        if row >= rows {
            return Value::Blank;
        }
        let b = row / BLOCK;
        cache.tick += 1;
        let tick = cache.tick;
        if let Some(x) = cache.blocks.get_mut(&(col, b)) {
            x.0 = tick;
            return at(&x.1, row - b * BLOCK);
        }
        if cache.blocks.len() >= KEPT {
            if let Some(old) = cache.blocks.iter().min_by_key(|x| x.1 .0).map(|x| *x.0) {
                cache.blocks.remove(&old);
            }
        }
        let n = usize::try_from(BLOCK.min(rows - b * BLOCK)).unwrap_or(0);
        let vals = Arc::new(self.src.column(col, b * BLOCK, n));
        let v = at(&vals, row - b * BLOCK);
        cache.blocks.insert((col, b), (tick, vals));
        v
    }

    /// The last used row and column (whole-column references are trimmed to it).
    pub fn extent(&self) -> (u32, u32) {
        let Ok(mut c) = self.cache.lock() else { return (0, 0) };
        let (rows, cols) = self.shape(&mut c);
        (u32::try_from(rows).unwrap_or(u32::MAX), cols.saturating_sub(1))
    }

    /// The table changed: what was read is read again.
    pub fn changed(&self) {
        if let Ok(mut c) = self.cache.lock() {
            *c = Cache::default();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct Squares(AtomicUsize);
    impl Rows for Squares {
        fn shape(&self) -> (u64, u32) {
            (200_000, 2)
        }
        fn header(&self, col: u32) -> Value {
            Value::text(if col == 0 { "n" } else { "sq" })
        }
        fn column(&self, col: u32, row0: u64, n: usize) -> Vec<Value> {
            self.0.fetch_add(1, Ordering::Relaxed);
            let n = u32::try_from(n).unwrap();
            let row0 = u32::try_from(row0).unwrap();
            (row0..row0 + n).map(|i| Value::Num(if col == 0 { f64::from(i) } else { f64::from(i) * f64::from(i) })).collect()
        }
    }

    #[test]
    fn reads_a_block_at_a_time() {
        let src = Arc::new(Squares(AtomicUsize::new(0)));
        let x = External::new(src.clone());
        assert_eq!(x.value(0, 1), Value::text("sq"));
        assert_eq!(x.value(3, 1), Value::Num(4.0));
        assert_eq!(x.value(70_000, 0), Value::Num(69_999.0));
        assert_eq!(x.value(4, 1), Value::Num(9.0));
        assert_eq!(x.value(200_001, 0), Value::Blank);
        assert_eq!(x.value(1, 2), Value::Blank);
        assert_eq!(x.extent(), (200_000, 1));
        assert_eq!(src.0.load(Ordering::Relaxed), 2);
        x.changed();
        assert_eq!(x.value(4, 1), Value::Num(9.0));
        assert_eq!(src.0.load(Ordering::Relaxed), 3);
    }
}
