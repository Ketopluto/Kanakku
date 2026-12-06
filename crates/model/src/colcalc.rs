// SPDX-License-Identifier: MIT OR Apache-2.0
//! Calculated columns of a [`Table`], with the v0 data-table semantics (`js/big/worker.js`).
//!
//! A calculated column holds one formula written for row 2 (`=C2*D2`), evaluated for every row with that
//! row's cells as inputs. A formula may refer to cells of the same row, and to whole columns (`C:C`) inside
//! SUM, AVERAGE, COUNT, COUNTA, MIN, MAX, COUNTIF, SUMIF and AVERAGEIF, which are computed once over all rows
//! of the table (deleted rows excluded, filtered rows included).
//!
//! Storage:
//! - columns a formula refers to get a stable id ([`ColumnMeta::id`]); the stored formula
//!   ([`StoredFormula`]) names its columns by id, so it survives columns being inserted, deleted or
//!   recomputed, and a reference to a deleted column becomes `#REF!`;
//! - a full computation writes the results, one segment per block with the usual encodings, into a new
//!   segment file under a fresh storage index ([`SegMeta::f`] names the file); the column switches to it when
//!   `table.json` is saved, and only then is the previous results' file deleted;
//! - recomputing a few rows (after cell edits or row insertions) writes the results to the edit overlay.
//!
//! Evaluation mirrors v0: the formula is rewritten so the row's inputs are cells A2, B2, ... (one per
//! referenced column, in order) of a one-sheet workbook whose other cells are blank, and it is evaluated at
//! row 2 in the column after the inputs. The result is stored as v0 stores it: blank as 0, negative zero as
//! 0, an array as its top-left value, text (even empty text) as text.

// Column and row counts are far below the limits of the casts; v0's short names (s, cnt, n, f) are kept.
#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_precision_loss,
    clippy::cast_possible_wrap,
    clippy::many_single_char_names,
    clippy::similar_names
)]

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::sync::OnceLock;

use calc::{Ctx, ErrCode, Host, Value};
use formula::refs::{col_to_name, MAX_ROWS};
use formula::{Node, Ref, RefKind};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};

use crate::coledit::CellValue;
use crate::colshape::INSERTED_ROWS_FILE;
use crate::colstore::TableMeta;
use crate::colstore::{
    encode_segment, segment_path, Cell, ColBuilder, SegMeta, SegmentWriter, Table, T_BLANK, T_BOOL, T_ERR, T_NUM,
    T_TEXT,
};
use crate::colview::{BlockCol, Control, ERRORS};

/// The aggregates that may take whole columns.
const AGG_FNS: [&str; 9] = ["SUM", "AVERAGE", "COUNT", "COUNTA", "MIN", "MAX", "COUNTIF", "SUMIF", "AVERAGEIF"];

const SAME_ROW: &str =
    "A calculated column can only refer to cells in the same row (row 2 in the formula), e.g. =C2*D2.";
const ITSELF: &str = "A calculated column can't refer to itself.";
const CIRCULAR: &str = "This formula would create a circular reference between calculated columns.";

/// Rows inserted at once above which the calculated columns are recomputed in full instead of row by row
/// through the edit overlay (the values are the same either way).
const PARTIAL_ROWS: usize = 65_536;

/// Stack size of the evaluation threads: a recursive LAMBDA may nest 1,000 calls deep.
const EVAL_STACK: usize = 256 << 20;

/// A calculated column's formula as stored.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct StoredFormula {
    /// The formula with every reference rewritten to its own run of virtual columns: the first reference's
    /// columns are A, B, ..., the next reference's follow, all in row 2 (whole-column references as `A:A`).
    pub text: String,
    /// The column id of each virtual column.
    pub ids: Vec<u64>,
}

fn user(msg: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, msg.into())
}

fn is_cols(n: &Node) -> bool {
    matches!(n, Node::Ref(r) if r.kind == RefKind::Cols)
}

fn contains_ref(n: &Node) -> bool {
    let found = std::cell::Cell::new(false);
    let _ = n.map(&|x| {
        if matches!(x, Node::Ref(_)) {
            found.set(true);
        }
        None
    });
    found.get()
}

/// Whether `n` is an aggregate over whole columns (computed once per computation).
fn is_whole_agg(n: &Node) -> bool {
    matches!(n, Node::Fn(name, args) if AGG_FNS.contains(&name.as_str()) && args.iter().any(is_cols))
}

/// Column ids referred to by a stored formula: (same-row references, whole-column references).
fn deps_of(f: &StoredFormula) -> (Vec<u64>, Vec<u64>) {
    let (row, agg) = (RefCell::new(Vec::new()), RefCell::new(Vec::new()));
    if let Ok(ast) = formula::parse(&f.text) {
        let _ = ast.map(&|n| {
            if let Node::Ref(r) = n {
                let ids = run(f, r);
                if r.kind == RefKind::Cols { agg.borrow_mut() } else { row.borrow_mut() }.extend_from_slice(ids);
            }
            None
        });
    }
    (row.into_inner(), agg.into_inner())
}

/// The ids of the virtual columns of reference `r`.
fn run<'a>(f: &'a StoredFormula, r: &Ref) -> &'a [u64] {
    let (a, b) = (usize::try_from(r.c1).unwrap_or(0), usize::try_from(r.c2).unwrap_or(0));
    f.ids.get(a..=b).unwrap_or(&[])
}

// ------------------------------------------------------------------------------------------------
// Evaluation host

/// The one-row workbook a formula is evaluated in: the inputs are cells A2, B2, ... of Sheet1.
struct RowHost {
    vals: Vec<Value>,
}

impl Host for RowHost {
    fn cell_value(&self, sheet: usize, r: u32, c: u32) -> Value {
        if sheet == 0 && r == 1 {
            self.vals.get(c as usize).cloned().unwrap_or(Value::Blank)
        } else {
            Value::Blank
        }
    }
    fn sheet_index(&self, name: &str) -> Option<usize> {
        name.eq_ignore_ascii_case("Sheet1").then_some(0)
    }
    fn used_extent(&self, _sheet: usize) -> (u32, u32) {
        (0, 0)
    }
}

/// A stored cell as a formula value.
fn value_of(bc: &BlockCol, i: usize) -> Value {
    match bc.tags[i] {
        T_NUM => Value::Num(bc.nums[i]),
        T_TEXT => {
            let bytes = bc.dict.as_ref().map_or(&[][..], |d| d.bytes_of(bc.idx[i] as usize));
            Value::text(&String::from_utf8_lossy(bytes))
        }
        T_BOOL => Value::Bool(bc.nums[i] != 0.0),
        T_ERR => Value::Err(error_code(bc.nums[i])),
        _ => Value::Blank,
    }
}

fn error_code(i: f64) -> ErrCode {
    ERRORS.get(i as usize).and_then(|t| ErrCode::from_text(t)).unwrap_or(ErrCode::Value)
}

fn error_index(e: ErrCode) -> u8 {
    ERRORS.iter().position(|t| *t == e.text()).map_or(2, |i| i as u8)
}

/// A formula result as stored (v0 `computeFull`): blank and negative zero are 0, an array gives its top-left
/// value.
fn stored_value(v: Value) -> CellValue {
    let v = match v {
        Value::Arr(m) => m.cells.first().cloned().unwrap_or(Value::Err(ErrCode::Calc)),
        other => other,
    };
    match v {
        Value::Num(x) if x.is_finite() => CellValue::Num(if x == 0.0 { 0.0 } else { x }),
        Value::Num(_) => CellValue::Err(5),
        Value::Blank | Value::Missing => CellValue::Num(0.0),
        Value::Text(s) => CellValue::Text(s),
        Value::Bool(b) => CellValue::Bool(b),
        Value::Err(e) => CellValue::Err(error_index(e)),
        _ => CellValue::Err(2),
    }
}

/// A formula ready to evaluate: whole-column aggregates replaced by their values, references rewritten to
/// the inputs (display columns `deps`, in order).
struct Plan {
    ast: Node,
    deps: Vec<usize>,
}

impl Plan {
    /// Evaluates the formula for one row whose inputs are in `host.vals`.
    fn eval(&self, host: &RowHost) -> CellValue {
        let ctx = Ctx::new(host, 0, 1, u32::try_from(self.deps.len()).unwrap_or(u32::MAX));
        stored_value(ctx.finalize(ctx.eval(&self.ast)))
    }

    /// Results for rows `rows` (indexes in the block) of block `bi`.
    fn eval_block(&self, t: &Table, bi: usize, rows: &mut dyn Iterator<Item = usize>) -> io::Result<Vec<CellValue>> {
        let cols = self.deps.iter().map(|&c| t.decode_block(bi, c)).collect::<io::Result<Vec<_>>>()?;
        // each distinct text of the block becomes a formula value once, shared by the rows that hold it
        let mut texts: Vec<Vec<Option<Value>>> =
            cols.iter().map(|bc| vec![None; bc.dict.as_ref().map_or(0, |d| d.len())]).collect();
        let mut host = RowHost { vals: vec![Value::Blank; cols.len()] };
        let mut out = Vec::new();
        for i in rows {
            for (j, bc) in cols.iter().enumerate() {
                host.vals[j] = match bc.tags[i] {
                    T_TEXT => match texts[j].get_mut(bc.idx[i] as usize) {
                        Some(slot) => slot.get_or_insert_with(|| value_of(bc, i)).clone(),
                        None => value_of(bc, i),
                    },
                    _ => value_of(bc, i),
                };
            }
            out.push(self.eval(&host));
        }
        Ok(out)
    }
}

/// Gives the values of a block for [`Table::rewrite_column`]: `(table, block, rows)`.
pub(crate) type BlockValues<'a> = dyn Fn(&Table, usize, usize) -> io::Result<Vec<CellValue>> + Sync + 'a;

/// Threads with a large stack for evaluating formulas.
fn pool() -> Option<&'static rayon::ThreadPool> {
    static POOL: OnceLock<Option<rayon::ThreadPool>> = OnceLock::new();
    POOL.get_or_init(|| {
        rayon::ThreadPoolBuilder::new().stack_size(EVAL_STACK).thread_name(|i| format!("kanakku-calc-{i}")).build().ok()
    })
    .as_ref()
}

fn in_pool<T: Send>(f: impl FnOnce() -> T + Send) -> T {
    match pool() {
        Some(p) => p.install(f),
        None => f(),
    }
}

/// Live rows (not deleted), as a bitset over physical rows; `None` when every stored row is live.
struct Live(Option<Vec<u64>>);

impl Live {
    fn has(&self, p: u64) -> bool {
        self.0.as_ref().is_none_or(|b| b.get((p >> 6) as usize).is_some_and(|w| w >> (p & 63) & 1 == 1))
    }
}

/// What a recalculation changed, to commit or undo.
#[derive(Default)]
pub(crate) struct Changes {
    /// Segment files written (deleted if the operation fails).
    created: Vec<u32>,
    /// Storage indexes no column uses any more, with their result files (cleared once committed).
    abandoned: Vec<(usize, Vec<u32>)>,
}

/// Which columns a recalculation starts from.
pub(crate) struct Recalc<'a> {
    /// Ids of the columns whose cells changed.
    pub(crate) changed: &'a HashSet<u64>,
    /// The physical rows that changed (`None`: all rows).
    pub(crate) rows: Option<&'a [u64]>,
    /// Only the whole-column aggregates over `changed` are affected (rows were deleted).
    pub(crate) agg_only: bool,
    /// Recompute every calculated column for `rows` (they are new rows).
    pub(crate) every_row: bool,
    /// A column already recomputed (its formula was just set).
    pub(crate) skip: Option<u64>,
}

impl TableMeta {
    /// The formula of display column `col` as the user sees it (row-2 form), if it is a calculated column.
    pub fn formula_text(&self, col: usize) -> Option<String> {
        let f = self.cols.get(col)?.formula.as_ref()?;
        let Ok(ast) = formula::parse(&f.text) else { return Some(f.text.clone()) };
        let shown = ast.map(&|n| {
            let Node::Ref(r) = n else { return None };
            let idx: Vec<usize> =
                run(f, r).iter().filter_map(|&id| self.cols.iter().position(|c| c.id == Some(id))).collect();
            let (Some(&c1), Some(&c2)) = (idx.iter().min(), idx.iter().max()) else { return Some(Node::RefErr(None)) };
            let (c1, c2) = (c1 as i64, c2 as i64);
            Some(Node::Ref(if r.kind == RefKind::Cols {
                Ref { sheet: None, r1: 0, r2: i64::from(MAX_ROWS) - 1, c1, c2: c1, abs: r.abs, kind: RefKind::Cols }
            } else {
                let kind = if c1 == c2 { RefKind::Cell } else { RefKind::Range };
                Ref { sheet: None, r1: 1, r2: 1, c1, c2, abs: r.abs, kind }
            }))
        });
        Some(format!("={shown}"))
    }
}

// ------------------------------------------------------------------------------------------------

impl Table {
    /// Display index of the column with id `id`.
    fn col_of_id(&self, id: u64) -> Option<usize> {
        self.meta.cols.iter().position(|c| c.id == Some(id))
    }

    /// Gives every column without one an id.
    fn ensure_ids(&mut self) {
        for c in &mut self.meta.cols {
            if c.id.is_none() {
                c.id = Some(self.meta.next_id);
                self.meta.next_id += 1;
            }
        }
    }

    /// The formula of display column `col` as the user sees it (row-2 form), if it is a calculated column.
    pub fn formula_text(&self, col: usize) -> Option<String> {
        self.meta.formula_text(col)
    }

    /// Display formula (row-2 form) -> stored formula for column id `target` (v0 `toStored`).
    fn to_stored(&self, ast: &Node, target: u64) -> io::Result<StoredFormula> {
        struct Conv<'a> {
            t: &'a Table,
            target: u64,
            ids: Vec<u64>,
        }
        impl Conv<'_> {
            fn id_at(&self, ci: i64) -> io::Result<u64> {
                usize::try_from(ci).ok().and_then(|i| self.t.meta.cols.get(i)).and_then(|c| c.id).ok_or_else(|| {
                    let name = col_to_name(u32::try_from(ci).unwrap_or(0));
                    user(format!("The formula refers to column {name}, which is not in the table."))
                })
            }
            fn conv(&mut self, n: &Node, agg_parent: bool) -> io::Result<Node> {
                Ok(match n {
                    Node::Ref(r) => {
                        if r.sheet.is_some() {
                            return Err(user("A calculated column can only refer to columns of this table."));
                        }
                        match r.kind {
                            RefKind::Cell | RefKind::Range => {
                                if r.r1 != 1 || r.r2 != 1 {
                                    return Err(user(SAME_ROW));
                                }
                                let ids = (r.c1..=r.c2).map(|ci| self.id_at(ci)).collect::<io::Result<Vec<_>>>()?;
                                if ids.contains(&self.target) {
                                    return Err(user(ITSELF));
                                }
                                let v0 = self.ids.len() as i64;
                                self.ids.extend_from_slice(&ids);
                                let c2 = self.ids.len() as i64 - 1;
                                Node::Ref(Ref { sheet: None, r1: 1, r2: 1, c1: v0, c2, abs: r.abs, kind: r.kind })
                            }
                            RefKind::Cols => {
                                if !agg_parent {
                                    return Err(user(
                                        "Whole-column references like C:C are only allowed inside SUM, AVERAGE, COUNT, COUNTA, MIN, MAX, COUNTIF, SUMIF or AVERAGEIF.",
                                    ));
                                }
                                if r.c1 != r.c2 {
                                    return Err(user("Use one whole column per reference, e.g. SUM(C:C)."));
                                }
                                let id = self.id_at(r.c1)?;
                                if id == self.target {
                                    return Err(user(ITSELF));
                                }
                                let v = self.ids.len() as i64;
                                self.ids.push(id);
                                let r2 = i64::from(MAX_ROWS) - 1;
                                Node::Ref(Ref { sheet: None, r1: 0, r2, c1: v, c2: v, abs: r.abs, kind: RefKind::Cols })
                            }
                            RefKind::Rows => return Err(user(SAME_ROW)),
                        }
                    }
                    Node::Fn(name, args) => {
                        let has_cols = AGG_FNS.contains(&name.as_str()) && args.iter().any(is_cols);
                        if has_cols && args.iter().any(|x| !is_cols(x) && contains_ref(x)) {
                            return Err(user(format!(
                                "In {name}(C:C, ...), the other arguments must be constants (no same-row references)."
                            )));
                        }
                        Node::Fn(name.clone(), args.iter().map(|x| self.conv(x, has_cols)).collect::<io::Result<_>>()?)
                    }
                    Node::Bin(op, a, b) => {
                        Node::Bin(op, Box::new(self.conv(a, false)?), Box::new(self.conv(b, false)?))
                    }
                    Node::Un(op, a) => Node::Un(op, Box::new(self.conv(a, false)?)),
                    Node::Pct(a) => Node::Pct(Box::new(self.conv(a, false)?)),
                    Node::Paren(a) => Node::Paren(Box::new(self.conv(a, false)?)),
                    Node::Arr(rows) => Node::Arr(
                        rows.iter()
                            .map(|r| r.iter().map(|x| self.conv(x, false)).collect::<io::Result<Vec<_>>>())
                            .collect::<io::Result<_>>()?,
                    ),
                    other => other.clone(),
                })
            }
        }
        let mut c = Conv { t: self, target, ids: Vec::new() };
        let node = c.conv(ast, false)?;
        Ok(StoredFormula { text: format!("={node}"), ids: c.ids })
    }

    /// Whether calculated column `id` depends on column `target`, directly or through other calculated columns.
    fn depends_on(&self, id: u64, target: u64, seen: &mut HashSet<u64>) -> bool {
        let Some(f) = self.col_of_id(id).and_then(|i| self.meta.cols[i].formula.as_ref()) else { return false };
        if !seen.insert(id) {
            return false;
        }
        let (row, agg) = deps_of(f);
        row.iter().chain(&agg).any(|&d| d == target || self.depends_on(d, target, seen))
    }

    /// Calculated columns (display indexes) in dependency order.
    fn formula_order(&self) -> Vec<usize> {
        fn visit(t: &Table, c: usize, state: &mut HashMap<usize, u8>, out: &mut Vec<usize>) {
            if state.contains_key(&c) {
                return; // done, or a cycle (rejected when formulas are set)
            }
            state.insert(c, 1);
            if let Some(f) = &t.meta.cols[c].formula {
                let (row, agg) = deps_of(f);
                for id in row.iter().chain(&agg) {
                    if let Some(d) = t.col_of_id(*id).filter(|&d| t.meta.cols[d].formula.is_some()) {
                        visit(t, d, state, out);
                    }
                }
            }
            state.insert(c, 2);
            out.push(c);
        }
        let mut state = HashMap::new();
        let mut out = Vec::new();
        for c in 0..self.meta.cols.len() {
            if self.meta.cols[c].formula.is_some() {
                visit(self, c, &mut state, &mut out);
            }
        }
        out
    }

    fn live_rows_bits(&self) -> io::Result<Live> {
        let Some(order) = self.read_order()? else { return Ok(Live(None)) };
        let mut bits = vec![0u64; (self.meta.rows as usize).div_ceil(64)];
        for p in order {
            if let Some(w) = bits.get_mut((p >> 6) as usize) {
                *w |= 1 << (p & 63);
            }
        }
        Ok(Live(Some(bits)))
    }

    /// Calls `f(tag, value)` for each live row of display column `col`, in stored order.
    fn scan_live(&self, col: usize, live: &Live, f: &mut dyn FnMut(u64, u8, &BlockCol, usize)) -> io::Result<()> {
        for bi in 0..self.meta.blocks.len() {
            let bc = self.decode_block(bi, col)?;
            let row0 = self.meta.blocks[bi].row0;
            for i in 0..bc.tags.len() {
                let p = row0 + i as u64;
                if live.has(p) {
                    f(p, bc.tags[i], &bc, i);
                }
            }
        }
        Ok(())
    }

    /// COUNTIF, SUMIF or AVERAGEIF over whole columns (v0 `wholeAgg`).
    fn whole_agg_if(&self, name: &str, args: &[Node], f: &StoredFormula, live: &Live) -> io::Result<Node> {
        let err = |e: ErrCode| Node::Err(e.text());
        let col_of = |x: &Node| -> Option<usize> {
            let Node::Ref(r) = x else { return None };
            run(f, r).first().and_then(|&id| self.col_of_id(id))
        };
        let host = RowHost { vals: Vec::new() };
        let ctx = Ctx::new(&host, 0, 1, 0);
        let const_val = |x: &Node| ctx.finalize(ctx.eval(x));
        let Some(rc) = args.first().filter(|x| is_cols(x)).and_then(col_of) else { return Ok(err(ErrCode::Ref)) };
        let crit = const_val(&args[1]);
        let pred = calc::fns::criteria(&ctx, &crit);
        if name == "COUNTIF" {
            let mut cnt = 0u64;
            self.scan_live(rc, live, &mut |_, _, bc, i| {
                if pred(&value_of(bc, i)) {
                    cnt += 1;
                }
            })?;
            return Ok(Node::Num(cnt as f64));
        }
        let sc = match args.get(2) {
            Some(x) if is_cols(x) => match col_of(x) {
                Some(c) => c,
                None => return Ok(err(ErrCode::Ref)),
            },
            _ => rc,
        };
        let mut matched = vec![0u64; (self.meta.rows as usize).div_ceil(64)];
        self.scan_live(rc, live, &mut |p, _, bc, i| {
            if pred(&value_of(bc, i)) {
                matched[(p >> 6) as usize] |= 1 << (p & 63);
            }
        })?;
        let (mut s, mut c, mut first_err) = (0.0, 0u64, None);
        self.scan_live(sc, live, &mut |p, tag, bc, i| {
            if matched[(p >> 6) as usize] >> (p & 63) & 1 == 0 {
                return;
            }
            if tag == T_ERR && first_err.is_none() {
                first_err = Some(error_code(bc.nums[i]));
            }
            if tag == T_NUM {
                s += bc.nums[i];
                c += 1;
            }
        })?;
        if let Some(e) = first_err {
            return Ok(err(e));
        }
        if name == "AVERAGEIF" {
            return Ok(if c > 0 { Node::Num(s / c as f64) } else { err(ErrCode::Div0) });
        }
        Ok(Node::Num(s))
    }

    /// The value of a whole-column aggregate (v0 `wholeAgg`), as a literal node.
    fn whole_agg(&self, n: &Node, f: &StoredFormula, live: &Live) -> io::Result<Node> {
        let Node::Fn(name, args) = n else { return Ok(n.clone()) };
        let err = |e: ErrCode| Node::Err(e.text());
        if let Some(def) = calc::fns::registry().get(name.as_str()) {
            if args.len() < def.min || def.max.is_some_and(|m| args.len() > m) {
                return Ok(err(ErrCode::Value));
            }
        }
        let col_of = |x: &Node| -> Option<usize> {
            let Node::Ref(r) = x else { return None };
            run(f, r).first().and_then(|&id| self.col_of_id(id))
        };
        let host = RowHost { vals: Vec::new() };
        let ctx = Ctx::new(&host, 0, 1, 0);
        let const_val = |x: &Node| ctx.finalize(ctx.eval(x));
        if matches!(name.as_str(), "COUNTIF" | "SUMIF" | "AVERAGEIF") {
            return self.whole_agg_if(name, args, f, live);
        }
        let counting = matches!(name.as_str(), "COUNT" | "COUNTA");
        let (mut s, mut cnt, mut cnt_a) = (0.0f64, 0u64, 0u64);
        let (mut mn, mut mx) = (f64::INFINITY, f64::NEG_INFINITY);
        let mut first_err: Option<ErrCode> = None;
        for x in args {
            if is_cols(x) {
                let Some(c) = col_of(x) else { return Ok(err(ErrCode::Ref)) };
                self.scan_live(c, live, &mut |_, tag, bc, i| {
                    if tag == T_BLANK {
                        return;
                    }
                    cnt_a += 1;
                    if tag == T_NUM {
                        let v = bc.nums[i];
                        s += v;
                        cnt += 1;
                        if v < mn {
                            mn = v;
                        }
                        if v > mx {
                            mx = v;
                        }
                    } else if tag == T_ERR && first_err.is_none() {
                        first_err = Some(error_code(bc.nums[i]));
                    }
                })?;
                continue;
            }
            let v = const_val(x);
            if matches!(v, Value::Blank) {
                continue;
            }
            cnt_a += 1;
            let num = match v {
                Value::Err(e) => {
                    if !counting && first_err.is_none() {
                        first_err = Some(e);
                    }
                    continue;
                }
                Value::Num(x) => Some(x),
                Value::Bool(b) => Some(if b { 1.0 } else { 0.0 }),
                Value::Text(t) => calc::value::parse_number_like(&t, ctx.year()),
                _ => None,
            };
            let Some(num) = num else {
                if !counting {
                    first_err = first_err.or(Some(ErrCode::Value));
                }
                continue;
            };
            s += num;
            cnt += 1;
            if num < mn {
                mn = num;
            }
            if num > mx {
                mx = num;
            }
        }
        match name.as_str() {
            "COUNT" => return Ok(Node::Num(cnt as f64)),
            "COUNTA" => return Ok(Node::Num(cnt_a as f64)),
            _ => {}
        }
        if let Some(e) = first_err {
            return Ok(err(e));
        }
        Ok(match name.as_str() {
            "SUM" => Node::Num(s),
            "AVERAGE" => {
                if cnt > 0 {
                    Node::Num(s / cnt as f64)
                } else {
                    err(ErrCode::Div0)
                }
            }
            "MIN" => Node::Num(if cnt > 0 { mn } else { 0.0 }),
            "MAX" => Node::Num(if cnt > 0 { mx } else { 0.0 }),
            _ => err(ErrCode::Value),
        })
    }

    /// The evaluation plan of calculated column `col` (v0 `preparePlan`).
    fn plan(&self, col: usize) -> io::Result<Plan> {
        let f = self.meta.cols[col].formula.as_ref().ok_or_else(|| user("not a calculated column"))?;
        let ast = formula::parse(&f.text).map_err(|e| user(format!("stored formula: {}", e.0)))?;
        // whole-column aggregates first (they never nest: other arguments of one are constants)
        let aggs = RefCell::new(Vec::new());
        let _ = ast.map(&|n| {
            if is_whole_agg(n) {
                aggs.borrow_mut().push(n.clone());
                return Some(n.clone());
            }
            None
        });
        let aggs = aggs.into_inner();
        let mut values = Vec::with_capacity(aggs.len());
        if !aggs.is_empty() {
            let live = self.live_rows_bits()?;
            for n in &aggs {
                values.push(self.whole_agg(n, f, &live)?);
            }
        }
        let deps = RefCell::new(Vec::new());
        let ast = ast.map(&|n| {
            if let Some(i) = aggs.iter().position(|a| a == n) {
                return Some(values[i].clone());
            }
            let Node::Ref(r) = n else { return None };
            let ids = run(f, r);
            let present: Vec<usize> = ids.iter().filter_map(|&id| self.col_of_id(id)).collect();
            if present.is_empty() || (r.kind == RefKind::Cell && present.len() != ids.len()) {
                return Some(Node::RefErr(None));
            }
            let mut d = deps.borrow_mut();
            let v0 = d.len() as i64;
            d.extend_from_slice(&present);
            let kind = if present.len() == 1 { RefKind::Cell } else { RefKind::Range };
            Some(Node::Ref(Ref { sheet: None, r1: 1, r2: 1, c1: v0, c2: d.len() as i64 - 1, abs: [false; 4], kind }))
        });
        Ok(Plan { ast, deps: deps.into_inner() })
    }

    /// A segment file number no block or segment uses.
    fn fresh_file(&self) -> u32 {
        self.meta
            .blocks
            .iter()
            .flat_map(|b| std::iter::once(b.file).chain(b.cols.iter().filter_map(|s| s.f)))
            .filter(|&f| f != INSERTED_ROWS_FILE)
            .max()
            .map_or(0, |m| m + 1)
    }

    /// A storage index no block, column or edit uses.
    fn fresh_store(&self) -> usize {
        self.meta
            .blocks
            .iter()
            .map(|b| b.cols.len())
            .chain(self.meta.cols.iter().enumerate().map(|(i, c)| c.store.unwrap_or(i) + 1))
            .chain(self.edits.by_col.keys().map(|k| k + 1))
            .max()
            .unwrap_or(0)
    }

    /// Evaluates calculated column `col` for every row into a new segment file and switches the column to
    /// it (in memory; the caller saves `table.json`).
    fn compute_full(&mut self, col: usize, ch: &mut Changes, ctl: &Control) -> io::Result<()> {
        // constants inside whole-column aggregates may recurse deeply too
        let plan = {
            let me = &*self;
            in_pool(|| me.plan(col))?
        };
        let mask = self.rewrite_column(col, ch, ctl, &|me, bi, n| plan.eval_block(me, bi, &mut (0..n)))?;
        self.meta.cols[col].mask = mask;
        Ok(())
    }

    /// Writes new values for every stored row of display column `col` into a new segment file and switches
    /// the column to them, under a fresh storage index (in memory; the caller saves `table.json`, and
    /// [`Self::with_recalc`] commits or undoes the files). `values(table, block, rows)` gives a block's values;
    /// blocks are done in parallel on the evaluation threads. Returns the type mask of the new values.
    pub(crate) fn rewrite_column(
        &mut self,
        col: usize,
        ch: &mut Changes,
        ctl: &Control,
        values: &BlockValues<'_>,
    ) -> io::Result<u8> {
        let file = self.fresh_file();
        let mut w = SegmentWriter::create(&self.dir, file)?;
        ch.created.push(file);
        let nb = self.meta.blocks.len();
        let total = self.meta.rows;
        let batch = in_pool(rayon::current_num_threads).max(1) * 4;
        let mut segs: Vec<SegMeta> = Vec::with_capacity(nb);
        let mut mask = 0u8;
        let mut done = 0u64;
        let me = &*self;
        for b0 in (0..nb).step_by(batch) {
            ctl.check()?;
            let b1 = (b0 + batch).min(nb);
            // compute and encode in parallel; only the file writes are in order
            let built: Vec<(SegMeta, Vec<u8>, u8)> = in_pool(|| {
                (b0..b1)
                    .into_par_iter()
                    .map(|bi| -> io::Result<(SegMeta, Vec<u8>, u8)> {
                        let n = me.meta.blocks[bi].rows as usize;
                        let vals = values(me, bi, n)?;
                        let mut cb = ColBuilder::default();
                        cb.cells.reserve_exact(n);
                        cb.dict.reserve(vals.iter().filter(|v| matches!(v, CellValue::Text(_))).count());
                        let mut m = 0u8;
                        for v in vals {
                            if v.tag() != T_BLANK {
                                m |= 1 << v.tag();
                            }
                            cb.cells.push(match v {
                                CellValue::Blank => Cell::Blank,
                                CellValue::Num(x) => Cell::Num(x),
                                CellValue::Text(s) => Cell::Text(cb.dict.intern(s.as_bytes())),
                                CellValue::Bool(b) => Cell::Bool(b),
                                CellValue::Err(e) => Cell::Err(e),
                            });
                        }
                        let (seg, bytes) = encode_segment(&cb, n);
                        Ok((seg, bytes, m))
                    })
                    .collect::<io::Result<_>>()
            })?;
            for (bi, (seg, bytes, m)) in (b0..b1).zip(built) {
                let rows = me.meta.blocks[bi].rows as usize;
                let mut seg = w.write_encoded(seg, &bytes)?;
                if seg.k != 0 {
                    seg.f = Some(file);
                }
                segs.push(seg);
                mask |= m;
                done += rows as u64;
            }
            (ctl.progress)(done, total);
        }
        w.finish()?;
        // switch the column to the new values
        let store = self.fresh_store();
        let old = self.sc(col);
        let old_files: Vec<u32> = self.meta.blocks.iter().filter_map(|b| b.cols.get(old).and_then(|s| s.f)).collect();
        for (b, seg) in self.meta.blocks.iter_mut().zip(segs) {
            if b.cols.len() <= store {
                b.cols.resize(store + 1, SegMeta::default());
            }
            b.cols[store] = seg;
        }
        // a filter on the column keeps the rows it showed
        let _ = fs::rename(self.dir.join(format!("fbits-{old}.bits")), self.dir.join(format!("fbits-{store}.bits")));
        self.meta.cols[col].store = Some(store);
        ch.abandoned.push((old, old_files));
        self.forget_caches();
        Ok(mask)
    }

    /// Recomputes calculated column `col` for physical rows `rows`, through the edit overlay.
    fn compute_rows(&mut self, col: usize, rows: &[u64]) -> io::Result<()> {
        let plan = {
            let me = &*self;
            in_pool(|| me.plan(col))?
        };
        let mut by_block: HashMap<usize, Vec<u64>> = HashMap::new();
        for &p in rows {
            let bi = self.meta.blocks.partition_point(|b| b.row0 + u64::from(b.rows) <= p);
            if bi < self.meta.blocks.len() {
                by_block.entry(bi).or_default().push(p);
            }
        }
        let me = &*self;
        let parts: Vec<Vec<(u64, CellValue)>> = in_pool(|| {
            by_block
                .into_par_iter()
                .map(|(bi, ps)| -> io::Result<Vec<(u64, CellValue)>> {
                    let row0 = me.meta.blocks[bi].row0;
                    let vals = plan.eval_block(me, bi, &mut ps.iter().map(|&p| (p - row0) as usize))?;
                    Ok(ps.into_iter().zip(vals).collect())
                })
                .collect::<io::Result<_>>()
        })?;
        let store = self.sc(col);
        let mut items = Vec::new();
        let mut mask = 0u8;
        for (p, v) in parts.into_iter().flatten() {
            if v.tag() != T_BLANK {
                mask |= 1 << v.tag();
            }
            items.push((p, store, v));
        }
        self.write_edits(&items)?;
        self.meta.cols[col].mask |= mask;
        Ok(())
    }

    /// Clears the caches keyed by storage index or segment file (a storage index or file number may be reused).
    fn forget_caches(&self) {
        self.clear_dicts();
        if let Ok(mut fc) = self.find_cache.lock() {
            *fc = None;
        }
    }

    /// Recomputes the calculated columns affected by a change (v0 `recalcDependents`).
    pub(crate) fn recalc(&mut self, r: &Recalc, ch: &mut Changes, ctl: &Control) -> io::Result<()> {
        let order = self.formula_order();
        let (mut partial, mut full, mut agg_only) = (HashSet::new(), HashSet::new(), HashSet::new());
        for &id in r.changed {
            if r.agg_only {
                agg_only.insert(id);
            } else if r.rows.is_none() {
                full.insert(id);
            } else {
                partial.insert(id);
            }
        }
        if let Some(s) = r.skip {
            full.insert(s);
        }
        let many = r.rows.is_some_and(|rows| rows.len() > PARTIAL_ROWS);
        for c in order {
            let Some(id) = self.meta.cols[c].id else { continue };
            if Some(id) == r.skip {
                continue;
            }
            let Some(f) = self.meta.cols[c].formula.as_ref() else { continue };
            let (row, agg) = deps_of(f);
            let mut need_full = false;
            let mut need_part = r.every_row && r.rows.is_some();
            for d in &row {
                if full.contains(d) {
                    need_full = true;
                } else if partial.contains(d) {
                    need_part = true;
                }
            }
            if agg.iter().any(|d| full.contains(d) || partial.contains(d) || agg_only.contains(d)) {
                need_full = true;
            }
            if need_full || (need_part && many) {
                self.compute_full(c, ch, ctl)?;
                full.insert(id);
            } else if need_part {
                self.compute_rows(c, r.rows.unwrap_or(&[]))?;
                partial.insert(id);
            }
        }
        Ok(())
    }

    /// Runs `f` (which recomputes calculated columns), then saves `table.json` and deletes the replaced
    /// results; if anything fails, the metadata is restored and the new files are deleted.
    pub(crate) fn with_recalc(&mut self, f: impl FnOnce(&mut Self, &mut Changes) -> io::Result<()>) -> io::Result<()> {
        let saved = self.meta.clone();
        let mut ch = Changes::default();
        let r = f(self, &mut ch).and_then(|()| {
            // the replaced storage is no longer referenced
            for (store, _) in &ch.abandoned {
                if !self.meta.cols.iter().enumerate().any(|(i, c)| c.store.unwrap_or(i) == *store) {
                    for b in &mut self.meta.blocks {
                        if let Some(s) = b.cols.get_mut(*store) {
                            *s = SegMeta::default();
                        }
                        while b.cols.last().is_some_and(|s| *s == SegMeta::default()) {
                            b.cols.pop();
                        }
                    }
                }
            }
            self.meta.save(&self.dir)
        });
        if let Err(e) = r {
            self.meta = saved;
            for file in ch.created {
                self.forget_file(file);
                let _ = fs::remove_file(segment_path(&self.dir, file));
            }
            self.forget_caches();
            return Err(e);
        }
        let live: HashSet<u32> = self.meta.blocks.iter().flat_map(|b| b.cols.iter().filter_map(|s| s.f)).collect();
        for (_, files) in ch.abandoned {
            for file in files {
                if !live.contains(&file) {
                    self.forget_file(file);
                    let _ = fs::remove_file(segment_path(&self.dir, file));
                }
            }
        }
        self.forget_caches();
        Ok(())
    }

    /// Makes display column `col` a calculated column with `formula` (row-2 form, e.g. `=C2*D2`), computing
    /// it and the calculated columns that depend on it; `None` or empty text turns it back into a plain
    /// column that keeps its current values (v0 `setColumnFormula`).
    ///
    /// # Errors
    /// A formula that can't be used (with a message for the user), cancellation, or I/O errors. On error the
    /// table is unchanged.
    pub fn set_column_formula(&mut self, col: usize, formula: Option<&str>, ctl: &Control) -> io::Result<()> {
        if col >= self.meta.cols.len() {
            return Err(user(format!("column {col} is outside the table")));
        }
        let Some(text) = formula.filter(|t| !t.is_empty()) else {
            self.meta.cols[col].formula = None;
            return self.meta.save(&self.dir);
        };
        let ast = formula::parse(text).map_err(|e| user(format!("There is a problem with this formula: {}", e.0)))?;
        let saved_meta = self.meta.clone();
        self.ensure_ids();
        let target = self.meta.cols[col].id.unwrap_or(0);
        let stored = match self.to_stored(&ast, target) {
            Ok(s) => s,
            Err(e) => {
                self.meta = saved_meta;
                return Err(e);
            }
        };
        let (row, agg) = deps_of(&stored);
        if row.iter().chain(&agg).any(|&id| self.depends_on(id, target, &mut HashSet::new())) {
            self.meta = saved_meta;
            return Err(user(CIRCULAR));
        }
        self.pin_storage();
        self.meta.cols[col].formula = Some(stored);
        let r = self.with_recalc(|t, ch| {
            t.compute_full(col, ch, ctl)?;
            let changed = HashSet::from([target]);
            let rc = Recalc { changed: &changed, rows: None, agg_only: false, every_row: false, skip: Some(target) };
            t.recalc(&rc, ch, ctl)
        });
        if r.is_err() {
            self.meta = saved_meta;
        }
        r
    }

    /// After cells of display columns `cols` changed at physical rows `rows`: recompute what depends on them.
    pub(crate) fn recalc_after_edit(&mut self, cols: &[usize], rows: &[u64]) -> io::Result<()> {
        let changed: HashSet<u64> = cols.iter().filter_map(|&c| self.meta.cols[c].id).collect();
        if changed.is_empty() || !self.meta.cols.iter().any(|c| c.formula.is_some()) {
            return Ok(());
        }
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let ctl = Control { progress: &|_, _| {}, cancel: &cancel };
        self.with_recalc(|t, ch| {
            let rc = Recalc { changed: &changed, rows: Some(rows), agg_only: false, every_row: false, skip: None };
            t.recalc(&rc, ch, &ctl)
        })
    }

    /// After rows were inserted (physical rows `rows`): evaluate the calculated columns for them.
    pub(crate) fn recalc_after_insert(&mut self, rows: &[u64]) -> io::Result<()> {
        if !self.meta.cols.iter().any(|c| c.formula.is_some()) {
            return Ok(());
        }
        let changed: HashSet<u64> =
            self.meta.cols.iter().filter(|c| c.formula.is_none()).filter_map(|c| c.id).collect();
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let ctl = Control { progress: &|_, _| {}, cancel: &cancel };
        self.with_recalc(|t, ch| {
            let rc = Recalc { changed: &changed, rows: Some(rows), agg_only: false, every_row: true, skip: None };
            t.recalc(&rc, ch, &ctl)
        })
    }

    /// After rows were deleted: recompute the calculated columns that use whole-column aggregates.
    pub(crate) fn recalc_after_delete_rows(&mut self) -> io::Result<()> {
        let uses_agg = |c: &crate::colstore::ColumnMeta| c.formula.as_ref().is_some_and(|f| !deps_of(f).1.is_empty());
        if !self.meta.cols.iter().any(uses_agg) {
            return Ok(());
        }
        let changed: HashSet<u64> =
            self.meta.cols.iter().filter(|c| c.formula.is_none()).filter_map(|c| c.id).collect();
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let ctl = Control { progress: &|_, _| {}, cancel: &cancel };
        self.with_recalc(|t, ch| {
            let rc = Recalc { changed: &changed, rows: None, agg_only: true, every_row: false, skip: None };
            t.recalc(&rc, ch, &ctl)
        })
    }

    /// After columns with ids `gone` were deleted (`results`: storage index and result files of each deleted
    /// calculated column): recompute what referred to them (now `#REF!`) and delete the results.
    pub(crate) fn recalc_after_delete_columns(
        &mut self,
        gone: &HashSet<u64>,
        results: Vec<(usize, Vec<u32>)>,
    ) -> io::Result<()> {
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let ctl = Control { progress: &|_, _| {}, cancel: &cancel };
        self.with_recalc(|t, ch| {
            ch.abandoned.extend(results);
            if gone.is_empty() || !t.meta.cols.iter().any(|c| c.formula.is_some()) {
                return Ok(());
            }
            let rc = Recalc { changed: gone, rows: None, agg_only: false, every_row: false, skip: None };
            t.recalc(&rc, ch, &ctl)
        })
    }
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};
    use std::sync::atomic::AtomicBool;

    use super::*;
    use crate::colstore::{ColumnMeta, TableMeta, FORMAT, VERSION};

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("colcalc-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    /// A table of numbers: column 0 = row index, column 1 = text "r<row>"; `rows` rows in blocks of `per`.
    fn table(dir: &Path, rows: u32, per: u32) -> Table {
        let mut w = SegmentWriter::create(dir, 0).unwrap();
        let mut blocks = Vec::new();
        let mut r = 0;
        while r < rows {
            let n = per.min(rows - r);
            let mut cols: Vec<ColBuilder> = (0..2).map(|_| ColBuilder::default()).collect();
            for i in r..r + n {
                cols[0].cells.push(Cell::Num(f64::from(i)));
                let t = cols[1].dict.intern(format!("r{i}").as_bytes());
                cols[1].cells.push(Cell::Text(t));
            }
            let mut b = w.write_block(&mut cols, n as usize).unwrap();
            b.row0 = u64::from(r);
            blocks.push(b);
            r += n;
        }
        w.finish().unwrap();
        let meta = TableMeta {
            format: FORMAT.into(),
            version: VERSION,
            name: "t".into(),
            rows: u64::from(rows),
            cols: vec![
                ColumnMeta { name: "n".into(), mask: 1 << T_NUM, ..ColumnMeta::default() },
                ColumnMeta { name: "s".into(), mask: 1 << T_TEXT, ..ColumnMeta::default() },
            ],
            blocks,
            ..TableMeta::default()
        };
        meta.save(dir).unwrap();
        Table::open(dir).unwrap()
    }

    fn ctl_run<T>(f: impl FnOnce(&Control) -> T) -> T {
        let cancel = AtomicBool::new(false);
        f(&Control { progress: &|_, _| {}, cancel: &cancel })
    }

    fn col(t: &Table, c: usize) -> Vec<(u8, f64, Option<String>)> {
        let p = t.get_rows(0, usize::MAX, c, c).unwrap();
        let col = &p.cols[0];
        (0..p.count).map(|i| (col.t[i], col.v[i], col.s.as_ref().and_then(|s| s[i].clone()))).collect()
    }

    fn files(dir: &Path) -> Vec<String> {
        let mut v: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with("seg-"))
            .collect();
        v.sort();
        v
    }

    #[test]
    fn computes_persists_and_cleans_up() {
        let dir = tmp("basic");
        let mut t = table(&dir, 1000, 300);
        t.add_column("calc", None).unwrap();
        ctl_run(|c| t.set_column_formula(2, Some("=A2*2&B2"), c)).unwrap();
        assert_eq!(t.formula_text(2).as_deref(), Some("=A2*2&B2"));
        let v = col(&t, 2);
        assert_eq!(v[7].2.as_deref(), Some("14r7"));
        assert_eq!(files(&dir), vec!["seg-0.bin", "seg-1.bin"]);
        // recomputing replaces the results file; the old one is deleted
        ctl_run(|c| t.set_column_formula(2, Some("=-A2"), c)).unwrap();
        assert_eq!(files(&dir), vec!["seg-0.bin", "seg-2.bin"]);
        let v = col(&t, 2);
        assert_eq!((v[0].0, v[0].1.to_bits()), (T_NUM, 0f64.to_bits())); // -0 is stored as 0
        assert_eq!(v[999].1, -999.0);
        // edits recompute their rows through the overlay, and everything survives reopening
        t.set_cells(&[(5, 0, CellValue::Num(-2.5)), (6, 0, CellValue::Text(std::sync::Arc::from("x")))]).unwrap();
        let t = Table::open(&dir).unwrap();
        let v = col(&t, 2);
        assert_eq!(v[5].1, 2.5);
        assert_eq!(v[6].0, T_ERR);
        assert_eq!(t.formula_text(2).as_deref(), Some("=-A2"));
        // deleting the calculated column deletes its results
        let mut t = t;
        t.delete_columns(2, 2).unwrap();
        assert_eq!(files(&dir), vec!["seg-0.bin"]);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn deep_lambda_recursion_runs_on_the_evaluation_threads() {
        let dir = tmp("deep");
        let mut t = table(&dir, 3, 3);
        t.set_cells(&[(0, 0, CellValue::Num(999.0))]).unwrap();
        t.add_column("deep", None).unwrap();
        let f = "=LET(f,LAMBDA(f,n,IF(n<=0,0,1+f(f,n-1))),f(f,A2))";
        ctl_run(|c| t.set_column_formula(2, Some(f), c)).unwrap();
        let v = col(&t, 2);
        assert_eq!((v[0].1, v[1].1, v[2].1), (999.0, 1.0, 2.0));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_failed_or_cancelled_formula_leaves_the_table_unchanged() {
        let dir = tmp("fail");
        let mut t = table(&dir, 200, 64);
        t.add_column("c", None).unwrap();
        ctl_run(|c| t.set_column_formula(2, Some("=A2+1"), c)).unwrap();
        let before = (t.meta.clone(), files(&dir));
        let e = ctl_run(|c| t.set_column_formula(2, Some("=C2"), c)).unwrap_err();
        assert_eq!(e.to_string(), ITSELF);
        let cancel = AtomicBool::new(true);
        let e = t.set_column_formula(2, Some("=A2*3"), &Control { progress: &|_, _| {}, cancel: &cancel }).unwrap_err();
        assert_eq!(e.kind(), io::ErrorKind::Interrupted);
        assert_eq!((t.meta.clone(), files(&dir)), before);
        assert_eq!(col(&t, 2)[10].1, 11.0);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn whole_column_aggregates_skip_deleted_rows() {
        let dir = tmp("agg");
        let mut t = table(&dir, 10, 4);
        t.add_column("share", None).unwrap();
        ctl_run(|c| t.set_column_formula(2, Some("=SUM(A:A)+COUNTIF(B:B,\"r1*\")"), c)).unwrap();
        assert_eq!(col(&t, 2)[0].1, 45.0 + 1.0);
        t.delete_rows(0, 2).unwrap(); // rows 0 and 1 (r1 matched)
        assert_eq!(col(&t, 2)[0].1, 44.0);
        t.insert_rows(0, 1).unwrap();
        let v = col(&t, 2);
        assert_eq!((v.len(), v[0].1, v[1].1), (9, 44.0, 44.0));
        fs::remove_dir_all(dir).unwrap();
    }
}
