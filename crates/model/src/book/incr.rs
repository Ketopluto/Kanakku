// SPDX-License-Identifier: MIT OR Apache-2.0
//! Incremental recalculation (v0 `_incremental`, `_buildDepIndex`, `_indexFormula`, `_dependents`).
//!
//! The workbook logs the cells written since the last recalculation ([`Pending`]); anything else that can
//! change values (names, sheets, inserted rows, merges, row and column styles, hidden rows...) asks for a full
//! recalculation instead, as v0's transactions do through their operations. An incremental pass recalculates
//! the formulas that depend on the written cells, in dependency order, on the current pass: everything else
//! keeps its value. Like v0 it falls back to a full recalculation when an array changes shape, arrays contest
//! a cell or a circular reference shows up, since the order of a full pass decides those.
use std::cell::{Cell as Flag, RefCell};
use std::sync::Arc;

use calc::{ErrCode, Value};
use formula::Node;
use indexmap::IndexMap;
use rustc_hash::{FxBuildHasher, FxHashMap};

use super::{dim, key, rc, walk, Book, Content, Rect};

type FxIndexMap<K, V> = IndexMap<K, V, FxBuildHasher>;
/// A formula cell: (sheet, cell key).
type At = (usize, u64);
/// Blocked arrays by (sheet, cell, formula pointer).
type BlockedMap = FxIndexMap<(usize, u64, usize), Blocked>;
/// A depth-first search frame: the formula, its dirty precedents once found, the next one to visit.
type Frame = (At, Option<Vec<At>>, usize);

/// More queued formulas than this, and a full recalculation is cheaper (v0's limit).
const MAX_QUEUE: usize = 2_000_000;

/// Edits since the last recalculation.
#[derive(Debug, Default)]
pub(crate) struct Pending {
    /// Cells written, in first-write order, each with the shape of the array it spilled before (v0
    /// `tx.cells`, `rec.before.arr`).
    pub(crate) cells: FxIndexMap<(usize, u64), Option<(u32, u32)>>,
    /// Something other than cells changed (v0 `tx.ops`): the next recalculation is a full one.
    pub(crate) full: bool,
}

/// How the last recalculation ran (for diagnostics and tests).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Recalc {
    /// Only the formulas depending on the edits.
    Incremental,
    /// Everything, and why.
    Full(FullReason),
}

/// Why a recalculation was a full one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FullReason {
    /// [`Book::recalc_full`] was asked for.
    Asked,
    /// No full recalculation yet.
    First,
    /// Something other than cells changed.
    Structure,
    /// The last recalculation reported circular references.
    WasCircular,
    /// Too many cells written to be worth it.
    Huge,
    /// Too many formulas depend on the edits.
    Queue,
    /// An array changed shape, arrays contested a cell, or a circular reference showed up.
    Fallback,
}

/// A formula as indexed: its cell and the formula it held (stale once the cell holds another).
#[derive(Debug, Clone)]
struct Dep {
    sheet: usize,
    key: u64,
    ast: Arc<Node>,
}

#[derive(Debug, Clone)]
struct RangeDep {
    rect: Rect,
    dep: Dep,
}

/// The formulas reading one sheet, by what they read (v0 `{cells, blocks, long, wide}`).
#[derive(Debug, Default)]
struct SheetDeps {
    /// Single cells.
    cells: FxHashMap<u64, Vec<Dep>>,
    /// Ranges under 16 columns wide spanning under 8 blocks of 256 rows: per column and block
    /// (`column * 4096 + row / 256`).
    blocks: FxHashMap<u64, Vec<RangeDep>>,
    /// Taller ranges under 16 columns wide: per column.
    long: FxHashMap<u32, Vec<RangeDep>>,
    /// Wider ranges.
    wide: Vec<RangeDep>,
}

/// Which formulas read which cells.
#[derive(Debug, Default)]
struct DepIndex {
    sheets: Vec<SheetDeps>,
    volatile: Vec<Dep>,
    /// The formula each cell was indexed with (one formula is indexed once).
    indexed: FxHashMap<(usize, u64), Arc<Node>>,
}

/// An array that couldn't spill (v0 `_blocked`): clearing what's in its way lets it spill.
#[derive(Debug)]
pub(crate) struct Blocked {
    ast: Arc<Node>,
    r2: u32,
    c2: u32,
}

/// Cells as (sheet, key): the formulas recalculations calculated (`None`: any), and the cells edits wrote.
pub type Touched = (Option<Vec<(usize, u64)>>, Vec<(usize, u64)>);

/// What incremental recalculation keeps between calculations.
#[derive(Debug)]
pub(crate) struct State {
    deps: RefCell<Option<DepIndex>>,
    /// Blocked arrays by (sheet, cell, formula), first block first (v0 keys them by cell object).
    pub(crate) blocked: RefCell<Option<BlockedMap>>,
    /// An array was blocked by another's spill, or a cell reserved for one, in this pass.
    pub(crate) spill_conflict: Flag<bool>,
    /// Formulas at the last full recalculation.
    pub(crate) formula_count: Flag<usize>,
    pub(crate) full_done: Flag<bool>,
    last: Flag<Recalc>,
    /// The formulas recalculations may have changed since [`Book::take_touched`] last took them, or `None`
    /// for every one (a full pass), and the cells edits wrote. Kept only once something takes them.
    touched: RefCell<Option<Vec<(usize, u64)>>>,
    edited: RefCell<Vec<(usize, u64)>>,
    tracking: Flag<bool>,
}

impl Default for State {
    fn default() -> Self {
        Self {
            deps: RefCell::new(None),
            blocked: RefCell::new(None),
            spill_conflict: Flag::new(false),
            formula_count: Flag::new(0),
            full_done: Flag::new(false),
            last: Flag::new(Recalc::Full(FullReason::First)),
            touched: RefCell::new(None),
            edited: RefCell::new(Vec::new()),
            tracking: Flag::new(false),
        }
    }
}

impl State {
    /// A full pass starts: the index is rebuilt when next needed, blocked arrays are found afresh.
    pub(crate) fn full_pass_starts(&self, formulas: usize) {
        *self.deps.borrow_mut() = None;
        *self.blocked.borrow_mut() = None;
        self.formula_count.set(formulas);
    }

    /// Remembers an array that couldn't spill.
    pub(crate) fn block(&self, sheet: usize, at: u64, ast: &Arc<Node>, r2: u32, c2: u32) {
        let mut b = self.blocked.borrow_mut();
        let map = b.get_or_insert_with(FxIndexMap::default);
        let k = (sheet, at, Arc::as_ptr(ast) as usize);
        match map.get_mut(&k) {
            Some(x) => {
                x.r2 = r2;
                x.c2 = c2;
            }
            None => {
                map.insert(k, Blocked { ast: Arc::clone(ast), r2, c2 });
            }
        }
    }
}

/// Dirty formulas in the order they were found, and the queue of them still to follow.
#[derive(Default)]
struct Dirty {
    map: FxIndexMap<(usize, u64), Arc<Node>>,
    queue: Vec<(usize, u64)>,
}

impl Dirty {
    fn add(&mut self, sheet: usize, key: u64, ast: &Arc<Node>) {
        if !self.map.contains_key(&(sheet, key)) {
            self.map.insert((sheet, key), Arc::clone(ast));
            self.queue.push((sheet, key));
        }
    }
}

impl Book {
    /// How the last recalculation ran.
    #[must_use]
    pub fn last_recalc(&self) -> Recalc {
        self.incr.last.get()
    }

    /// Brings every value up to date after edits: only the formulas that depend on the cells written since
    /// the last recalculation, when that's enough (v0 `recalc(tx)`); otherwise all of them
    /// ([`Book::recalc_full`]).
    pub fn recalc(&self) {
        let p = std::mem::take(&mut *self.pending.borrow_mut());
        let st = &self.incr;
        if st.tracking.get() {
            st.edited.borrow_mut().extend(p.cells.keys().copied());
        }
        #[allow(clippy::cast_precision_loss)]
        let huge = p.cells.len() as f64 > 20_000.0 + 0.25 * st.formula_count.get() as f64;
        let why = if !st.full_done.get() {
            Some(FullReason::First)
        } else if p.full {
            Some(FullReason::Structure)
        } else if huge {
            Some(FullReason::Huge)
        } else if !self.circular.borrow().is_empty() {
            Some(FullReason::WasCircular)
        } else {
            match self.incremental(&p.cells) {
                Ok(dirty) => {
                    st.last.set(Recalc::Incremental);
                    if st.tracking.get() {
                        if let Some(t) = st.touched.borrow_mut().as_mut() {
                            t.extend(dirty);
                        }
                    }
                    return;
                }
                Err(why) => why,
            }
        };
        if let Some(why) = why {
            self.full(why);
        }
    }

    /// Recalculates every formula, whatever changed.
    pub fn recalc_full(&self) {
        self.pending.borrow_mut().cells.clear();
        self.pending.borrow_mut().full = false;
        self.full(FullReason::Asked);
    }

    /// What the recalculations since the last call may have changed: the formulas they calculated (`None`: any
    /// formula, after a full pass or on the first call), and the cells edits wrote.
    pub fn take_touched(&self) -> Touched {
        self.incr.tracking.set(true);
        let dirty = self.incr.touched.borrow_mut().replace(Vec::new());
        (dirty, std::mem::take(&mut *self.incr.edited.borrow_mut()))
    }

    fn full(&self, why: FullReason) {
        *self.incr.touched.borrow_mut() = None;
        self.full_recalc();
        self.incr.full_done.set(true);
        self.incr.last.set(Recalc::Full(why));
    }

    fn formula_at(&self, s: usize, k: u64) -> Option<Arc<Node>> {
        match &self.sheets[s].cells.get(&k)?.1.content {
            Content::Formula(a) => Some(Arc::clone(a)),
            _ => None,
        }
    }

    fn arr_shape(&self, s: usize, k: u64) -> Option<(u32, u32)> {
        self.sheets[s].computed.borrow().get(&k).and_then(|x| x.arr.as_ref().map(|m| (dim(m.rows), dim(m.cols))))
    }

    /// The cell still holds the formula it was indexed with.
    fn holds(&self, d: &Dep) -> bool {
        self.sheets
            .get(d.sheet)
            .and_then(|s| s.cells.get(&d.key))
            .is_some_and(|(_, cell)| matches!(&cell.content, Content::Formula(a) if Arc::ptr_eq(a, &d.ast)))
    }

    /// Whether a formula is volatile, through the names it uses too (a name for `INDIRECT(...)` is; v0
    /// `isVolatile`).
    fn is_volatile(&self, ast: &Node, host: Option<usize>, seen: &mut Vec<*const Node>) -> bool {
        let mut v = false;
        let mut names = Vec::new();
        walk(ast, &mut |n| match n {
            Node::Fn(name, _) if calc::fns::is_volatile(name) => v = true,
            Node::Name(name, qual) => names.push((name.clone(), qual.clone())),
            _ => {}
        });
        if v {
            return true;
        }
        for (name, qual) in names {
            let scope = match &qual {
                Some(q) => self.sheet_by_name(q),
                None => host,
            };
            let Some(def) = self.find_name(&name, scope) else { continue };
            let ptr = Arc::as_ptr(&def.ast);
            if seen.contains(&ptr) {
                continue;
            }
            seen.push(ptr);
            let h = match &def.sheet {
                Some(sn) => self.sheet_by_name(sn),
                None => host,
            };
            let ast = Arc::clone(&def.ast);
            if self.is_volatile(&ast, h, seen) {
                return true;
            }
        }
        false
    }

    fn build_index(&self) -> DepIndex {
        let mut idx = DepIndex::default();
        for s in 0..self.sheets.len() {
            for k in self.sheets[s].formulas_in_order() {
                if let Some(ast) = self.formula_at(s, k) {
                    self.index_formula(&mut idx, s, k, &ast);
                }
            }
        }
        idx
    }

    fn index_formula(&self, idx: &mut DepIndex, s: usize, k: u64, ast: &Arc<Node>) {
        if idx.indexed.get(&(s, k)).is_some_and(|a| Arc::ptr_eq(a, ast)) {
            return;
        }
        idx.indexed.insert((s, k), Arc::clone(ast));
        let e = Dep { sheet: s, key: k, ast: Arc::clone(ast) };
        if self.is_volatile(ast, Some(s), &mut Vec::new()) {
            idx.volatile.push(e.clone());
        }
        for (ts, rect) in self.precedents(s, k) {
            if idx.sheets.len() <= ts {
                idx.sheets.resize_with(ts + 1, SheetDeps::default);
            }
            let x = &mut idx.sheets[ts];
            let (r1, c1, r2, c2) = rect;
            if r1 == r2 && c1 == c2 {
                x.cells.entry(key(r1, c1)).or_default().push(e.clone());
            } else if c2 - c1 < 16 {
                let (b1, b2) = (r1 >> 8, r2 >> 8);
                let ent = RangeDep { rect, dep: e.clone() };
                for c in c1..=c2 {
                    if b2 - b1 < 8 {
                        for b in b1..=b2 {
                            x.blocks.entry(u64::from(c) * 4096 + u64::from(b)).or_default().push(ent.clone());
                        }
                    } else {
                        x.long.entry(c).or_default().push(ent.clone());
                    }
                }
            } else {
                x.wide.push(RangeDep { rect, dep: e.clone() });
            }
        }
    }

    /// The formulas that read (r, c) of a sheet (v0 `_dependents`).
    fn dependents(&self, idx: &DepIndex, s: usize, r: u32, c: u32, out: &mut Dirty) {
        let Some(x) = idx.sheets.get(s) else { return };
        if let Some(a) = x.cells.get(&key(r, c)) {
            for d in a {
                if self.holds(d) {
                    out.add(d.sheet, d.key, &d.ast);
                }
            }
        }
        let mut scan = |list: Option<&Vec<RangeDep>>| {
            for t in list.into_iter().flatten() {
                let (r1, c1, r2, c2) = t.rect;
                if r >= r1 && r <= r2 && c >= c1 && c <= c2 && self.holds(&t.dep) {
                    out.add(t.dep.sheet, t.dep.key, &t.dep.ast);
                }
            }
        };
        scan(x.blocks.get(&(u64::from(c) * 4096 + u64::from(r >> 8))));
        scan(x.long.get(&c));
        scan(Some(&x.wide));
    }

    fn touch_rect(&self, idx: &DepIndex, s: usize, rect: Rect, out: &mut Dirty) {
        for r in rect.0..=rect.2 {
            for c in rect.1..=rect.3 {
                self.dependents(idx, s, r, c, out);
            }
        }
    }

    /// Arrays blocked (`#SPILL!`) by something in an area that changes: it may let them spill.
    fn unblock(&self, s: usize, rect: Rect, except: u64, out: &mut Dirty) {
        let mut b = self.incr.blocked.borrow_mut();
        let Some(map) = b.as_mut() else { return };
        map.retain(|&(bs, bk, _), x| {
            self.holds(&Dep { sheet: bs, key: bk, ast: Arc::clone(&x.ast) })
                && self.sheets[bs].computed.borrow().get(&bk).is_some_and(|v| v.val == Value::Err(ErrCode::Spill))
        });
        let (r1, c1, r2, c2) = rect;
        for (&(bs, bk, _), x) in map.iter() {
            if bs != s || bk == except {
                continue;
            }
            let (ar, ac) = rc(bk);
            if ar <= r2 && x.r2 >= r1 && ac <= c2 && x.c2 >= c1 {
                out.add(bs, bk, &x.ast);
            }
        }
    }

    /// Recalculates the formulas depending on the written cells (v0 `_incremental`); `Err` says why a full
    /// recalculation is needed instead (it has then run when the reason is a fallback).
    #[allow(clippy::too_many_lines)]
    fn incremental(
        &self,
        edits: &FxIndexMap<(usize, u64), Option<(u32, u32)>>,
    ) -> Result<Vec<(usize, u64)>, Option<FullReason>> {
        if edits.keys().any(|&(s, _)| s >= self.sheets.len()) {
            return Err(Some(FullReason::Structure));
        }
        let mut guard = self.incr.deps.borrow_mut();
        let idx = guard.get_or_insert_with(|| self.build_index());
        let mut dirty = Dirty::default();
        // anchors whose spill area is released, with the shape it had: (sheet, anchor, rows, columns)
        let mut old_spill: Vec<(usize, u64, u32, u32)> = Vec::new();
        let area = |k: u64, (rows, cols): (u32, u32)| {
            let (r, c) = rc(k);
            (r, c, r + rows - 1, c + cols - 1)
        };
        for (&(s, k), &before) in edits {
            let (r, c) = rc(k);
            if let Some(ast) = self.formula_at(s, k) {
                self.index_formula(idx, s, k, &ast);
                dirty.add(s, k, &ast);
            }
            self.dependents(idx, s, r, c, &mut dirty);
            if let Some(shape) = before {
                old_spill.push((s, k, shape.0, shape.1));
                self.touch_rect(idx, s, area(k, shape), &mut dirty);
            }
            // a cell written inside someone's spill area changes that array's result (#SPILL!)
            let anchor = self.sheets[s].spill.borrow().get(&k).map(|x| x.0);
            if let Some(a) = anchor {
                if let Some(ast) = self.formula_at(s, a) {
                    dirty.add(s, a, &ast);
                }
            }
            // an array blocked by this cell, or by the array it held
            self.unblock(s, (r, c, r, c), k, &mut dirty);
            if let Some(shape) = before {
                self.unblock(s, area(k, shape), k, &mut dirty);
            }
        }
        for d in &idx.volatile {
            if self.holds(d) {
                dirty.add(d.sheet, d.key, &d.ast);
            }
        }
        let mut qi = 0;
        while qi < dirty.queue.len() {
            let (s, k) = dirty.queue[qi];
            qi += 1;
            let (r, c) = rc(k);
            self.dependents(idx, s, r, c, &mut dirty);
            if let Some(shape) = self.arr_shape(s, k) {
                old_spill.push((s, k, shape.0, shape.1));
                self.touch_rect(idx, s, area(k, shape), &mut dirty);
                // its area is released: arrays it blocked may spill
                self.unblock(s, area(k, shape), k, &mut dirty);
            }
            if dirty.queue.len() > MAX_QUEUE {
                return Err(Some(FullReason::Queue));
            }
        }
        drop(guard);
        // everything not dirty keeps its value: stay on this pass, and make the dirty formulas uncalculated
        let pass = self.pass.get();
        self.circular.borrow_mut().clear();
        for &(s, k) in dirty.map.keys() {
            if let Some(x) = self.sheets[s].computed.borrow_mut().get_mut(&k) {
                x.pass = 0;
                x.busy = false;
            }
        }
        // release the old spill areas of dirty anchors; reading a released cell calculates its array first
        // (spill_value reads them as the previous spills)
        let mut released: FxIndexMap<usize, FxIndexMap<u64, (u64, u64)>> = FxIndexMap::default();
        for &(s, k, rows, cols) in &old_spill {
            let (r, c) = rc(k);
            let rel = released.entry(s).or_default();
            let mut sp = self.sheets[s].spill.borrow_mut();
            for i in 0..rows {
                for j in 0..cols {
                    let kk = key(r + i, c + j);
                    if sp.get(&kk).is_some_and(|x| x.0 == k) {
                        if let Some(x) = sp.remove(&kk) {
                            rel.insert(kk, x);
                        }
                    }
                }
            }
        }
        for (&s, rel) in &released {
            *self.sheets[s].prev_spill.borrow_mut() = Some(rel.iter().map(|(&k, &v)| (k, v)).collect());
        }
        let order = self.dirty_order(&dirty, &old_spill);
        self.incr.spill_conflict.set(false);
        for (s, k) in order {
            let done = self.sheets[s].computed.borrow().get(&k).is_some_and(|x| x.pass == pass);
            if !done && self.formula_at(s, k).is_some() {
                self.calc_cell(s, k);
            }
        }
        for &s in released.keys() {
            *self.sheets[s].prev_spill.borrow_mut() = None;
        }
        // an array that changed shape can move other spills; arrays competing for cells none of them held
        // before go by the order of a full pass; a circular reference is reported by one
        let mut shapes: FxHashMap<(usize, u64), (u32, u32)> = FxHashMap::default();
        for &(s, k, rows, cols) in &old_spill {
            shapes.insert((s, k), (rows, cols));
        }
        let reshaped = dirty.map.keys().any(|&(s, k)| {
            let now = if self.sheets[s].cells.contains_key(&k) { self.arr_shape(s, k) } else { None };
            now != shapes.get(&(s, k)).copied()
        });
        if reshaped || !self.circular.borrow().is_empty() || self.incr.spill_conflict.get() {
            // the full pass keeps the spills from before the edit (an array already spilling keeps its cells),
            // not those this pass laid out: drop the recalculated arrays' entries, restore what they released
            for (s, sh) in self.sheets.iter().enumerate() {
                sh.spill.borrow_mut().retain(|_, x| !dirty.map.contains_key(&(s, x.0)));
            }
            for (&s, rel) in &released {
                let mut sp = self.sheets[s].spill.borrow_mut();
                for (&kk, &(a, _)) in rel {
                    let seq = self.spill_seq.get() + 1;
                    self.spill_seq.set(seq);
                    sp.insert(kk, (a, seq));
                }
            }
            self.full(FullReason::Fallback);
            return Err(None);
        }
        Ok(dirty.map.keys().copied().collect())
    }

    /// Dirty formulas in dependency order (a depth-first search over the dirty ones only); a reader of a
    /// dirty array's old area goes after the array.
    fn dirty_order(&self, dirty: &Dirty, old_spill: &[(usize, u64, u32, u32)]) -> Vec<(usize, u64)> {
        // per sheet: dirty formulas' rows by column (columns in the order met)
        let mut by_col: FxHashMap<usize, FxIndexMap<u32, Vec<u32>>> = FxHashMap::default();
        for &(s, k) in dirty.map.keys() {
            let (r, c) = rc(k);
            by_col.entry(s).or_default().entry(c).or_default().push(r);
        }
        for m in by_col.values_mut() {
            for rows in m.values_mut() {
                rows.sort_unstable();
            }
        }
        let rects: Vec<(usize, Rect, (usize, u64))> = old_spill
            .iter()
            .filter(|&&(s, k, _, _)| dirty.map.contains_key(&(s, k)))
            .map(|&(s, k, rows, cols)| {
                let (r, c) = rc(k);
                (s, (r, c, r + rows - 1, c + cols - 1), (s, k))
            })
            .collect();
        let pre = |e: (usize, u64)| -> Vec<(usize, u64)> {
            let mut out = Vec::new();
            for (ts, (r1, c1, r2, c2)) in self.precedents(e.0, e.1) {
                for &(xs, (x1, y1, x2, y2), a) in &rects {
                    if xs == ts && x1 <= r2 && x2 >= r1 && y1 <= c2 && y2 >= c1 {
                        out.push(a);
                    }
                }
                let Some(m) = by_col.get(&ts) else { continue };
                for (&c, rows) in m {
                    if c < c1 || c > c2 {
                        continue;
                    }
                    let lo = rows.partition_point(|&x| x < r1);
                    for &row in rows[lo..].iter().take_while(|&&x| x <= r2) {
                        if dirty.map.contains_key(&(ts, key(row, c))) {
                            out.push((ts, key(row, c)));
                        }
                    }
                }
            }
            out
        };
        let mut state: FxHashMap<(usize, u64), u8> = FxHashMap::default();
        let mut order = Vec::with_capacity(dirty.map.len());
        for &e0 in dirty.map.keys() {
            if state.contains_key(&e0) {
                continue;
            }
            state.insert(e0, 1);
            let mut stack: Vec<Frame> = vec![(e0, None, 0)];
            while let Some(top) = stack.last_mut() {
                if top.1.is_none() {
                    top.1 = Some(pre(top.0));
                }
                let deps = top.1.as_deref().unwrap_or(&[]);
                if top.2 < deps.len() {
                    let d = deps[top.2];
                    top.2 += 1;
                    if let std::collections::hash_map::Entry::Vacant(v) = state.entry(d) {
                        v.insert(1);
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
        order
    }
}

#[cfg(test)]
#[allow(clippy::many_single_char_names)]
mod tests {
    use super::*;

    fn at(addr: &str) -> (u32, u32) {
        let r = formula::refs::parse_range(addr).expect("address");
        (r.r1, r.c1)
    }
    fn set(b: &mut Book, s: usize, addr: &str, t: &str) {
        let (r, c) = at(addr);
        b.set_input(s, r, c, t).expect("input");
    }
    fn val(b: &Book, s: usize, addr: &str) -> Value {
        let (r, c) = at(addr);
        b.value(s, r, c)
    }

    /// Each kind of reference the index keeps (single cells, row blocks, long columns, wide ranges, whole
    /// columns and rows, other sheets): an edit at its edge recalculates the reader, incrementally.
    #[test]
    fn edits_reach_every_kind_of_reader() {
        let mut b = Book::new(2);
        let readers = [
            ("C1", "=SUM(A250:A260)", "A256"), // across a block boundary (rows 255/256)
            ("C2", "=SUM(A1:A5000)", "A4000"), // over 8 blocks: a long column
            ("C3", "=SUM(D20:Z20)", "Y20"),    // 16 columns or more: wide
            ("C4", "=SUM(E:E)", "E100000"),    // a whole column
            ("C5", "=SUM(30:30)", "XFD30"),    // a whole row
            ("C6", "=Sheet2!B2*2", "B2"),      // another sheet
            ("C7", "=SUM(F255:F256)", "F255"), // a block's last row
        ];
        for (cell, f, _) in readers {
            set(&mut b, 0, cell, f);
        }
        b.recalc();
        for (i, (cell, _, edit)) in readers.iter().enumerate() {
            let s = usize::from(*edit == "B2");
            set(&mut b, s, edit, "5");
            b.recalc();
            assert_eq!(b.last_recalc(), Recalc::Incremental, "{cell}");
            let want = if *edit == "B2" { 10.0 } else { 5.0 };
            assert_eq!(val(&b, 0, cell), Value::Num(want), "{cell} after {edit}");
            set(&mut b, s, edit, "");
            b.recalc();
            assert_eq!(val(&b, 0, cell), Value::Num(0.0), "{cell} cleared ({i})");
        }
    }

    #[test]
    fn a_chain_and_what_falls_back() {
        let mut b = Book::new(1);
        set(&mut b, 0, "A1", "1");
        for r in 2..=300 {
            set(&mut b, 0, &format!("A{r}"), &format!("=A{}+1", r - 1));
        }
        b.recalc();
        set(&mut b, 0, "A1", "10");
        b.recalc();
        assert_eq!((b.last_recalc(), val(&b, 0, "A300")), (Recalc::Incremental, Value::Num(309.0)));
        // an array blocked by a value spills once it's cleared (a change of shape: a full pass decides)
        set(&mut b, 0, "C1", "=SEQUENCE(3)");
        set(&mut b, 0, "C2", "x");
        b.recalc();
        assert_eq!(val(&b, 0, "C1"), Value::Err(ErrCode::Spill));
        set(&mut b, 0, "C2", "");
        b.recalc();
        assert_eq!((b.last_recalc(), val(&b, 0, "C3")), (Recalc::Full(FullReason::Fallback), Value::Num(3.0)));
        // a name changing is not a cell edit
        b.define_name("N", "=A1", None).expect("name");
        set(&mut b, 0, "D1", "=N");
        b.recalc();
        assert_eq!(b.last_recalc(), Recalc::Full(FullReason::Structure));
        set(&mut b, 0, "A1", "2");
        b.recalc();
        assert_eq!((b.last_recalc(), val(&b, 0, "D1")), (Recalc::Incremental, Value::Num(2.0)));
    }

    /// A name whose formula is volatile makes the formulas using it volatile.
    #[test]
    fn a_volatile_name_makes_its_readers_volatile() {
        let mut b = Book::new(1);
        set(&mut b, 0, "C1", "2");
        set(&mut b, 0, "B2", "7");
        b.define_name("N", "=INDIRECT(\"B\"&C1)", None).expect("name");
        set(&mut b, 0, "D1", "=N");
        b.recalc();
        assert_eq!(val(&b, 0, "D1"), Value::Num(7.0));
        set(&mut b, 0, "B2", "8");
        b.recalc();
        assert_eq!((b.last_recalc(), val(&b, 0, "D1")), (Recalc::Incremental, Value::Num(8.0)));
    }
}
