// SPDX-License-Identifier: MIT OR Apache-2.0
//! Reference rewriting when the sheet changes shape: rows or columns inserted or deleted, a block of cells
//! moved, a sheet renamed or deleted. A port of v0's `adjustForStructure`, `adjustForMove`, `renameSheet`
//! and `deleteSheetRefs` (legacy/js/core/parser.js), checked against them by
//! tests/differential/run_adjust.sh.

use std::cell::Cell;

use crate::parse::{Node, RefKind};
use crate::refs::{MAX_COLS, MAX_ROWS};

/// A rewritten formula.
#[derive(Debug, Clone, PartialEq)]
pub struct Adjusted {
    /// The formula after the change (the original when nothing changed).
    pub ast: Node,
    /// Some reference changed.
    pub changed: bool,
    /// The change can't be undone by the opposite change (a reference became `#REF!`, was clipped at the
    /// sheet's edge, or had an end inside deleted rows or columns).
    pub lossy: bool,
}

/// Which way the sheet changes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Axis {
    /// Rows.
    Rows,
    /// Columns.
    Cols,
}

fn same(a: &str, b: &str) -> bool {
    a.to_lowercase() == b.to_lowercase()
}

/// Rewrites references for `count` rows or columns inserted (`count > 0`) or deleted (`count < 0`) at index
/// `at` of sheet `sheet`, in a formula that lives on sheet `host` (v0 `adjustForStructure`).
#[must_use]
pub fn for_structure(ast: &Node, sheet: &str, host: &str, axis: Axis, at: i64, count: i64) -> Adjusted {
    let rows = axis == Axis::Rows;
    // fast path: nothing to do unless some reference to the sheet reaches index `at`
    let mut touches = false;
    walk(ast, &mut |n| {
        if let Node::Ref(r) = n {
            if !touches && same(r.sheet.as_deref().unwrap_or(host), sheet) {
                touches =
                    if rows { r.kind != RefKind::Cols && r.r2 >= at } else { r.kind != RefKind::Rows && r.c2 >= at };
            }
        }
    });
    if !touches {
        return Adjusted { ast: ast.clone(), changed: false, lossy: false };
    }
    let changed = Cell::new(false);
    let lossy = Cell::new(false);
    let max = i64::from(if rows { MAX_ROWS } else { MAX_COLS });
    let out = ast.map(&|n| {
        let Node::Ref(r) = n else { return None };
        if !same(r.sheet.as_deref().unwrap_or(host), sheet) {
            return None;
        }
        if (rows && r.kind == RefKind::Cols) || (!rows && r.kind == RefKind::Rows) {
            return None;
        }
        let (mut lo, mut hi) = if rows { (r.r1, r.r2) } else { (r.c1, r.c2) };
        if count > 0 {
            if lo >= at {
                lo += count;
            }
            if hi >= at {
                hi += count;
            }
            if lo >= max {
                changed.set(true);
                lossy.set(true);
                return Some(Node::RefErr(r.sheet.clone()));
            }
            if hi >= max {
                hi = max - 1;
                lossy.set(true);
            }
        } else {
            let del = -count;
            let end = at + del - 1;
            if lo >= at && hi <= end {
                changed.set(true);
                lossy.set(true);
                return Some(Node::RefErr(r.sheet.clone()));
            }
            // an end inside the deleted band can't be restored by inserting again
            if (lo >= at && lo <= end) || (hi >= at && hi <= end) {
                lossy.set(true);
            }
            let shift = |x: i64, is_hi: bool| {
                if x > end {
                    x - del
                } else if x >= at {
                    if is_hi {
                        at - 1
                    } else {
                        at
                    }
                } else {
                    x
                }
            };
            lo = shift(lo, false);
            hi = shift(hi, true);
            if hi < lo {
                changed.set(true);
                lossy.set(true);
                return Some(Node::RefErr(r.sheet.clone()));
            }
        }
        let mut m = r.clone();
        if rows {
            m.r1 = lo;
            m.r2 = hi;
        } else {
            m.c1 = lo;
            m.c2 = hi;
        }
        if (m.r1, m.r2, m.c1, m.c2) != (r.r1, r.r2, r.c1, r.c2) {
            changed.set(true);
        }
        Some(Node::Ref(m))
    });
    let changed = changed.get();
    Adjusted { ast: if changed { out } else { ast.clone() }, changed, lossy: lossy.get() }
}

/// A block of cells moved (cut and paste, insert or delete cells).
#[derive(Debug, Clone)]
pub struct Move<'a> {
    /// The sheet the block was on.
    pub sheet: &'a str,
    /// The block: first row, first column, last row, last column.
    pub rect: (i64, i64, i64, i64),
    /// Rows moved by.
    pub dr: i64,
    /// Columns moved by.
    pub dc: i64,
    /// The sheet it moved to, when another.
    pub to_sheet: Option<&'a str>,
}

/// Moves references that lie inside a moved block with it (v0 `adjustForMove`); `host` is the formula's
/// sheet. Returns the formula and whether it changed.
#[must_use]
pub fn for_move(ast: &Node, host: &str, mv: &Move<'_>) -> (Node, bool) {
    let changed = Cell::new(false);
    let (r1, c1, r2, c2) = mv.rect;
    let out = ast.map(&|n| {
        let Node::Ref(r) = n else { return None };
        let target = r.sheet.as_deref().unwrap_or(host);
        if !same(target, mv.sheet) {
            return None;
        }
        if r.r1 >= r1 && r.r2 <= r2 && r.c1 >= c1 && r.c2 <= c2 {
            let mut m = r.clone();
            m.r1 += mv.dr;
            m.r2 += mv.dr;
            m.c1 += mv.dc;
            m.c2 += mv.dc;
            if let Some(to) = mv.to_sheet {
                if !same(to, target) || r.sheet.is_some() {
                    m.sheet = Some(to.to_string());
                }
            }
            changed.set(true);
            return Some(Node::Ref(m));
        }
        None
    });
    (out, changed.get())
}

/// Points references (and sheet-qualified names) at a renamed sheet (v0 `renameSheet`).
#[must_use]
pub fn rename_sheet(ast: &Node, old: &str, new: &str) -> (Node, bool) {
    let changed = Cell::new(false);
    let out = ast.map(&|n| match n {
        Node::Ref(r) if r.sheet.as_deref().is_some_and(|s| same(s, old)) => {
            changed.set(true);
            let mut m = r.clone();
            m.sheet = Some(new.to_string());
            Some(Node::Ref(m))
        }
        Node::RefErr(Some(s)) if same(s, old) => {
            changed.set(true);
            Some(Node::RefErr(Some(new.to_string())))
        }
        Node::Name(name, Some(s)) if same(s, old) => {
            changed.set(true);
            Some(Node::Name(name.clone(), Some(new.to_string())))
        }
        _ => None,
    });
    (out, changed.get())
}

/// References to a deleted sheet become `#REF!` (v0 `deleteSheetRefs`).
#[must_use]
pub fn delete_sheet_refs(ast: &Node, name: &str) -> (Node, bool) {
    let changed = Cell::new(false);
    let out = ast.map(&|n| match n {
        Node::Ref(r) if r.sheet.as_deref().is_some_and(|s| same(s, name)) => {
            changed.set(true);
            Some(Node::RefErr(None))
        }
        Node::Name(_, Some(s)) if same(s, name) => {
            changed.set(true);
            Some(Node::RefErr(None))
        }
        _ => None,
    });
    (out, changed.get())
}

/// Visits every node (v0 `walk`).
pub fn walk(n: &Node, f: &mut dyn FnMut(&Node)) {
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parse;

    fn adj(src: &str, axis: Axis, at: i64, count: i64) -> String {
        let a = for_structure(&parse(src).expect("parse"), "Sheet1", "Sheet1", axis, at, count);
        a.ast.to_string()
    }

    #[test]
    fn inserts_and_deletes() {
        assert_eq!(adj("A1+A5", Axis::Rows, 2, 3), "A1+A8");
        assert_eq!(adj("SUM(A1:A5)", Axis::Rows, 1, -2), "SUM(A1:A3)");
        assert_eq!(adj("B3", Axis::Rows, 1, -3), "#REF!");
        assert_eq!(adj("SUM(A:A)", Axis::Rows, 0, 5), "SUM(A:A)");
        assert_eq!(adj("C1+Sheet2!C1", Axis::Cols, 1, 1), "D1+Sheet2!C1");
    }

    #[test]
    fn renames_and_deletes_sheets() {
        let ast = parse("Old!A1+old!B2+Other!C3").expect("parse");
        assert_eq!(rename_sheet(&ast, "OLD", "New").0.to_string(), "New!A1+New!B2+Other!C3");
        assert_eq!(delete_sheet_refs(&ast, "old").0.to_string(), "#REF!+#REF!+Other!C3");
    }
}
