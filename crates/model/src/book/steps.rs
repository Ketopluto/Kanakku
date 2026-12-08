// SPDX-License-Identifier: MIT OR Apache-2.0
//! Edits as JSON steps, the vocabulary v0's operations translate to: the differential harness replays random
//! ones (`tests/differential/gen_book.py`, `examples/book_steps.rs`) and the desktop app's shadow mode replays
//! the user's (`legacy/ts/ui/shadow.ts`, test profile only), each against v0. Values in canonical text form
//! ([`canon`]) compare exactly across the two engines.
//!
//! A step is an object with `op` and its arguments; `s` is a sheet index, `rect` `[r1, c1, r2, c2]`. Steps
//! the workbook refuses change nothing, as in v0.
use std::collections::BTreeMap;
use std::sync::Arc;

use calc::{ErrCode, Value};
use rayon::prelude::*;
use rustc_hash::FxHashMap;
use serde_json::Value as Json;

use super::tables::{filters_json, rect_json};
use super::{
    parse_tsv, Axis, AutoFilter, Book, Borders, Cell, Clear, Clip, ColorBy, Content, Direction, FindOptions, PasteMode,
    RangeRule, SortKey, Style, Table,
};

/// Bytes in lowercase hex.
#[must_use]
pub fn hex(b: &[u8]) -> String {
    use std::fmt::Write;
    b.iter().fold(String::with_capacity(b.len() * 2), |mut s, x| {
        let _ = write!(s, "{x:02x}");
        s
    })
}

/// A value in canonical text form: `B` blank, `N` and the number's bits in hex, `S` and the UTF-8 bytes in
/// hex, `T`, `F`, `E` and the error text (v0 `canon` in `tests/differential/js_book.js`, `legacy/ts/ui/shadow.ts`).
#[must_use]
pub fn canon(v: &Value) -> String {
    match v {
        Value::Blank | Value::Missing => "B".into(),
        Value::Num(x) => format!("N{:016x}", x.to_bits()),
        Value::Text(s) => format!("S{}", hex(s.as_bytes())),
        Value::Bool(b) => if *b { "T" } else { "F" }.into(),
        Value::Err(e) => format!("E{}", e.text()),
        _ => "?".into(),
    }
}

fn num(v: &Json) -> u32 {
    u32::try_from(v.as_u64().unwrap_or(0)).unwrap_or(0)
}

fn nums(v: &Json) -> Vec<u32> {
    v.as_array().map_or(Vec::new(), |a| a.iter().map(num).collect())
}

fn text(v: &Json) -> &str {
    v.as_str().unwrap_or("")
}

fn sheet_of(v: &Json) -> usize {
    usize::try_from(v.as_u64().unwrap_or(0)).unwrap_or(0)
}

fn rect_of(v: &Json) -> Option<(u32, u32, u32, u32)> {
    let q = nums(v);
    (q.len() == 4).then(|| (q[0], q[1], q[2], q[3]))
}

fn rect(st: &Json) -> (u32, u32, u32, u32) {
    rect_of(&st["rect"]).unwrap_or((0, 0, 0, 0))
}

fn paste_mode(m: &str) -> PasteMode {
    match m {
        "values" => PasteMode::Values,
        "formulas" => PasteMode::Formulas,
        "formats" => PasteMode::Formats,
        "transpose" => PasteMode::Transpose,
        _ => PasteMode::All,
    }
}

fn style_of(v: &Json) -> Option<Arc<Style>> {
    v.as_object().and_then(|o| Style::new(o.iter().map(|(k, v)| (k.clone(), v.clone()))))
}

/// A v0 cell as JSON (`{f: formula text without "=", v: constant, e: error constant, s: style or null,
/// q: quoted, n: note}`), or `null` for none.
#[must_use]
pub fn cell_of(v: &Json) -> Option<Cell> {
    let o = v.as_object()?;
    let content = if let Some(f) = o.get("f").and_then(Json::as_str) {
        match formula::parse(f) {
            Ok(ast) => Content::Formula(Arc::new(ast)),
            Err(_) => return None,
        }
    } else if let Some(e) = o.get("e").and_then(Json::as_str) {
        Content::Value(Value::Err(ErrCode::from_text(e).unwrap_or(ErrCode::Value)))
    } else {
        match o.get("v") {
            Some(Json::Number(n)) => Content::Value(Value::Num(n.as_f64().unwrap_or(0.0))),
            Some(Json::String(s)) => Content::Value(Value::Text(Arc::from(s.as_str()))),
            Some(Json::Bool(b)) => Content::Value(Value::Bool(*b)),
            _ => Content::Empty,
        }
    };
    let (style, unstyled) = match o.get("s") {
        Some(Json::Null) => (None, true),
        Some(s) => (style_of(s), false),
        None => (None, false),
    };
    Some(Cell {
        content,
        style,
        quoted: o.get("q").and_then(Json::as_bool).unwrap_or(false),
        unstyled,
        note: o.get("n").and_then(Json::as_str).filter(|n| !n.is_empty()).map(Arc::from),
    })
}

/// A workbook from a v0 snapshot: `{sheets: [{name, cells: [[r, c, cell]...] (in v0's write order), merges,
/// hiddenRows, hiddenCols, filterHidden, rowStyles: [[i, style]...], colStyles, colWidths: [[i, w]...],
/// rowHeights, freeze: [rows, cols], condFormats, validations, tables, autoFilter}], names: [{name, f, scope}]}`
/// (tables and the AutoFilter as v0 keeps them), calculated.
#[must_use]
pub fn load(snap: &Json) -> Book {
    let empty = Vec::new();
    let sheets = snap["sheets"].as_array().unwrap_or(&empty);
    let mut b = Book::new(sheets.len().max(1));
    // names first to temporary ones, so that renaming Sheet1 to Sheet2 doesn't meet the default Sheet2
    for i in 0..sheets.len() {
        let _ = b.rename_sheet(i, &format!("\u{1}{i}"));
    }
    for (i, sh) in sheets.iter().enumerate() {
        let _ = b.rename_sheet(i, text(&sh["name"]));
    }
    for (i, sh) in sheets.iter().enumerate() {
        // formulas are parsed in parallel, cells put in order (the order decides results)
        let cells: Vec<(u32, u32, Option<Cell>)> = sh["cells"]
            .as_array()
            .unwrap_or(&empty)
            .par_iter()
            .map(|x| (num(&x[0]), num(&x[1]), cell_of(&x[2])))
            .collect();
        for (r, c, cell) in cells {
            if let Some(cell) = cell {
                b.put_loaded(i, r, c, cell);
            }
        }
        for m in sh["merges"].as_array().unwrap_or(&empty) {
            if let Some(r) = rect_of(m) {
                b.merge(i, r);
            }
        }
        for r in nums(&sh["hiddenRows"]) {
            b.hide(i, Axis::Rows, r, r, true);
        }
        for c in nums(&sh["hiddenCols"]) {
            b.hide(i, Axis::Cols, c, c, true);
        }
        for r in nums(&sh["filterHidden"]) {
            b.set_filtered(i, r, true);
        }
        for (key, axis) in [("rowStyles", Axis::Rows), ("colStyles", Axis::Cols)] {
            for x in sh[key].as_array().unwrap_or(&empty) {
                b.set_band_style(i, axis, num(&x[0]), style_of(&x[1]));
            }
        }
        for x in sh["colWidths"].as_array().unwrap_or(&empty) {
            b.set_col_width(i, &[num(&x[0])], x[1].as_f64().unwrap_or(0.0));
        }
        for x in sh["rowHeights"].as_array().unwrap_or(&empty) {
            b.set_row_height(i, &[num(&x[0])], x[1].as_f64().unwrap_or(0.0));
        }
        let fr = nums(&sh["freeze"]);
        if fr.len() == 2 {
            b.freeze(i, fr[0], fr[1]);
        }
        for t in sh["tables"].as_array().unwrap_or(&empty) {
            b.sheets[i].tables.push(Table::from_json(t));
        }
        if let Some(list) = sh["charts"].as_array() {
            b.sheets[i].charts.clone_from(list);
        }
        if sh["autoFilter"].is_object() {
            let af = &sh["autoFilter"];
            b.sheets[i].auto_filter = Some(AutoFilter { rect: rect_json(af), filters: filters_json(&af["filters"]) });
        }
        for (key, list) in [("condFormats", false), ("validations", true)] {
            for x in sh[key].as_array().unwrap_or(&empty) {
                let rule = RangeRule::from_json(x);
                if list {
                    b.sheets[i].validations.push(rule);
                } else {
                    b.sheets[i].cond_formats.push(rule);
                }
            }
        }
    }
    for n in snap["names"].as_array().unwrap_or(&empty) {
        let _ = b.define_name(text(&n["name"]), text(&n["f"]), n["scope"].as_str());
    }
    b.recalc_full();
    b
}

/// A workbook being replayed, with the clipboards copied in it (by id) for later pastes.
#[derive(Debug)]
pub struct Replay {
    /// The workbook.
    pub book: Book,
    clips: FxHashMap<u64, Clip>,
}

impl Replay {
    /// Replays into a workbook.
    #[must_use]
    pub fn new(book: Book) -> Self {
        Self { book, clips: FxHashMap::default() }
    }

    /// Gives the replay the clipboard copied in another workbook (the app's clipboard is the window's).
    pub fn set_clip(&mut self, clip: Option<(u64, Clip)>) {
        self.clips.clear();
        if let Some((id, c)) = clip {
            self.clips.insert(id, c);
        }
    }

    /// Takes the clipboard back (see [`Replay::set_clip`]).
    pub fn take_clip(&mut self) -> Option<(u64, Clip)> {
        self.clips.drain().next()
    }

    /// Applies one step (not recalculated). Besides [`apply`]'s steps: `copy` `{id, s, rect, cut}` keeps a
    /// clipboard, `pasteclip` `{id, ts, target, mode}` pastes it.
    pub fn apply(&mut self, st: &Json) {
        match text(&st["op"]) {
            "copy" => {
                let clip = self.book.copy(sheet_of(&st["s"]), rect(st), st["cut"].as_bool().unwrap_or(false));
                // one clipboard at a time, as the app's
                self.clips.clear();
                self.clips.insert(st["id"].as_u64().unwrap_or(0), clip);
            }
            "pasteclip" => {
                if let (Some(clip), Some(t)) = (self.clips.get(&st["id"].as_u64().unwrap_or(0)), rect_of(&st["target"]))
                {
                    let clip = clip.clone();
                    let _ = self.book.paste(sheet_of(&st["ts"]), t, &clip, paste_mode(text(&st["mode"])));
                }
            }
            _ => apply_step(&mut self.book, st),
        }
        self.book.commit();
    }
}

/// Applies a sheet-level step: sheets added, deleted, renamed, moved; notes, borders, rules, sizes.
fn apply_sheet(b: &mut Book, s: usize, st: &Json) {
    match text(&st["op"]) {
        "cf" => b.sheets[s].cond_formats.push(RangeRule::from_json(&st["rule"])),
        "dv" => b.sheets[s].validations.push(RangeRule::from_json(&st["rule"])),
        // the data table shown as this sheet changed
        "tablechanged" => b.external_changed(s),
        // a sheet's conditional formats or validations replaced (`kind`: "cf" or "dv")
        "rules" => {
            let list: Vec<RangeRule> = st["rules"].as_array().map(|l| l.iter().map(RangeRule::from_json).collect()).unwrap_or_default();
            if st["kind"] == "dv" {
                b.sheets[s].validations = list;
            } else {
                b.sheets[s].cond_formats = list;
            }
        }
        "rename" => {
            let _ = b.rename_sheet(s, text(&st["name"]));
        }
        "resheet" => {
            let name = b.sheets[s].name().to_string();
            if b.remove_sheet(s).is_ok() {
                let _ = b.add_sheet(Some(&name), Some(s));
            }
        }
        "movesheet" => b.move_sheet(s, 1 - s),
        "movesheetto" => b.move_sheet(s, sheet_of(&st["to"])),
        "addsheet" => {
            let _ = b.add_sheet(st["name"].as_str(), st["index"].as_u64().and_then(|i| usize::try_from(i).ok()));
        }
        "removesheet" => {
            let _ = b.remove_sheet(s);
        }
        "note" => b.set_note(s, num(&st["r"]), num(&st["c"]), st["note"].as_str()),
        "borders" => {
            if let Some(p) = Borders::from_name(text(&st["preset"])) {
                b.apply_borders(s, rect(st), p, st["color"].as_str(), st["line"].as_str());
            }
        }
        // a width or height of null: back to the default (v0 `setMapValue` deleting the entry)
        "colwidth" if st["w"].is_null() => b.reset_sizes(s, true, &nums(&st["cols"])),
        "rowheight" if st["h"].is_null() => b.reset_sizes(s, false, &nums(&st["rows"])),
        "colwidth" => b.set_col_width(s, &nums(&st["cols"]), st["w"].as_f64().unwrap_or(0.0)),
        "rowheight" => b.set_row_height(s, &nums(&st["rows"]), st["h"].as_f64().unwrap_or(0.0)),
        "freeze" => b.freeze(s, num(&st["rows"]), num(&st["cols"])),
        _ => {}
    }
}

fn sort_keys(v: &Json) -> Vec<SortKey> {
    v.as_array()
        .map_or(&[][..], Vec::as_slice)
        .iter()
        .map(|k| SortKey {
            col: num(&k["col"]),
            asc: k["asc"].as_bool().unwrap_or(true),
            color: k["by"]
                .as_str()
                .map(|by| (if by == "font" { ColorBy::Font } else { ColorBy::Fill }, text(&k["color"]).to_string())),
        })
        .collect()
}

/// Applies a table or filter step. Tables are named by `id`, or by `t`, their index on the sheet.
fn apply_table(b: &mut Book, s: usize, st: &Json) {
    let op = text(&st["op"]);
    match op {
        "tcreate" => {
            let _ = b.create_table(s, rect(st), st["headers"].as_bool().unwrap_or(true), st["name"].as_str(), st["style"].as_str());
            return;
        }
        "typed" => {
            b.after_typing(s, num(&st["r"]), num(&st["c"]));
            return;
        }
        "texpand" => {
            b.auto_expand(s, num(&st["r"]), num(&st["c"]));
            return;
        }
        "tcalc" => {
            b.apply_calculated_column(s, num(&st["r"]), num(&st["c"]));
            return;
        }
        "tset" => {
            // typing one cell, then (its own steps) what Excel does after typing beside or in a table
            let (r, c) = (num(&st["r"]), num(&st["c"]));
            if b.set_input(s, r, c, text(&st["t"])).is_ok() {
                b.commit();
                b.recalc();
                b.after_typing(s, r, c);
            }
            return;
        }
        "chart" => {
            let id = format!("c{}", b.sheets[s].charts.len());
            b.sheets[s].charts.push(serde_json::json!({ "id": id, "range": st["range"].clone() }));
            return;
        }
        "autofilter" => {
            b.set_auto_filter(s, rect_of(&st["rect"]));
            return;
        }
        "afcol" => {
            b.set_auto_filter_column(s, num(&st["off"]), Some(st["filter"].clone()));
            return;
        }
        "afvalues" => {
            let values: Option<Vec<String>> =
                st["values"].as_array().map(|a| a.iter().map(|x| x.as_str().unwrap_or("").to_string()).collect());
            b.set_column_filter(s, num(&st["off"]), values.as_deref(), Some(st["cond"].clone()));
            return;
        }
        "applyfilter" => {
            b.apply_filter(s);
            return;
        }
        _ => {}
    }
    let id = match st["id"].as_u64() {
        Some(id) => u32::try_from(id).unwrap_or(0),
        None => match b.sheets[s].tables.get(num(&st["t"]) as usize) {
            Some(t) => t.id,
            None => return,
        },
    };
    let flag = |n: &str| st[n].as_bool().unwrap_or(false);
    match op {
        "trename" => {
            let _ = b.rename_table(s, id, text(&st["name"]));
        }
        "tresize" => {
            let _ = b.resize_table(s, id, rect(st));
        }
        "tremove" => b.remove_table(s, id),
        "tconvert" => b.convert_to_range(s, id),
        "ttotals" => {
            let _ = b.set_totals_row(s, id, flag("on"));
        }
        "theader" => b.set_header_row(s, id, flag("on")),
        "ttotalfn" => b.set_totals_fn(s, id, num(&st["i"]) as usize, text(&st["fn"])),
        "toption" => b.set_table_option(s, id, text(&st["key"]), &st["value"]),
        "tinsrows" => {
            let _ = b.insert_table_rows(s, id, num(&st["at"]), num(&st["n"]));
        }
        "tdelrows" => {
            let _ = b.delete_table_rows(s, id, num(&st["r1"]), num(&st["r2"]));
        }
        "tinscols" => {
            let _ = b.insert_table_cols(s, id, num(&st["at"]), num(&st["n"]));
        }
        "tdelcols" => {
            let _ = b.delete_table_cols(s, id, num(&st["c1"]), num(&st["c2"]));
        }
        "tdedup" => {
            b.remove_table_duplicates(s, id, &nums(&st["offs"]));
        }
        "tsort" => b.sort_table(s, id, &sort_keys(&st["keys"])),
        "tfilter" => b.set_table_filter(s, id, num(&st["off"]), Some(st["filter"].clone())),
        "tclear" => b.clear_table_filters(s, id),
        _ => {}
    }
}

/// Applies a range command: sort, remove duplicates, text to columns, replace.
fn apply_range(b: &mut Book, s: usize, st: &Json) {
    match text(&st["op"]) {
        "sort" => b.sort(s, rect(st), &sort_keys(&st["keys"]), st["header"].as_bool().unwrap_or(false)),
        "dedup" => {
            b.remove_duplicates(s, rect(st), &nums(&st["cols"]), st["header"].as_bool().unwrap_or(false));
        }
        "t2c" => b.text_to_columns(s, rect(st), text(&st["d"])),
        "replace" => {
            let o = &st["opts"];
            let flag = |n: &str| o[n].as_bool().unwrap_or(false);
            let opts = FindOptions {
                match_case: flag("matchCase"),
                whole_cell: flag("wholeCell"),
                all_sheets: flag("allSheets"),
                by_columns: flag("byColumns"),
                ..FindOptions::default()
            };
            b.replace_all(s, text(&st["q"]), text(&st["repl"]), &opts);
        }
        _ => {}
    }
}

/// Applies a text paste: copied as text and pasted (`copytext`), clipboard text (`pastetext`), or rows of
/// cell texts (`pasterows`).
fn apply_text(b: &mut Book, s: usize, st: &Json) {
    match text(&st["op"]) {
        "copytext" | "pastetext" => {
            let at = nums(&st["at"]);
            if at.len() != 2 {
                return;
            }
            let (to, t) = if text(&st["op"]) == "copytext" {
                (sheet_of(&st["ts"]), b.to_tsv(s, rect(st)))
            } else {
                (s, text(&st["text"]).to_string())
            };
            if to < b.sheets.len() {
                b.paste_text(to, (at[0], at[1]), &parse_tsv(&t));
            }
        }
        "pasterows" => {
            let at = nums(&st["at"]);
            let rows: Vec<Vec<String>> = st["rows"]
                .as_array()
                .map_or(&[][..], Vec::as_slice)
                .iter()
                .map(|r| r.as_array().map_or(Vec::new(), |r| r.iter().map(|x| text(x).to_string()).collect()))
                .collect();
            if at.len() == 2 {
                b.paste_text(s, (at[0], at[1]), &rows);
            }
        }
        _ => {}
    }
}

/// Applies one step (not recalculated) and ends it ([`Book::commit`]).
pub fn apply(b: &mut Book, st: &Json) {
    apply_step(b, st);
    b.commit();
}

fn apply_step(b: &mut Book, st: &Json) {
    let s = sheet_of(&st["s"]);
    if s >= b.sheets.len() && text(&st["op"]) != "addsheet" {
        return;
    }
    let axis = || if st["axis"] == "row" { Axis::Rows } else { Axis::Cols };
    let nf_style = || st["nf"].as_str().and_then(|nf| Style::one("nf", nf.into()));
    match text(&st["op"]) {
        "set" => {
            let _ = b.set_input(s, num(&st["r"]), num(&st["c"]), text(&st["t"]));
        }
        "put" => b.put(s, num(&st["r"]), num(&st["c"]), cell_of(&st["cell"])),
        "multi" => {
            for x in st["sets"].as_array().map_or(&[][..], Vec::as_slice) {
                let xs = sheet_of(&x["s"]);
                if xs < b.sheets.len() {
                    let _ = b.set_input(xs, num(&x["r"]), num(&x["c"]), text(&x["t"]));
                }
            }
        }
        "name" => {
            let _ = b.define_name(text(&st["n"]), text(&st["f"]), st["scope"].as_str());
        }
        "delname" => b.delete_name(text(&st["n"]), st["scope"].as_str()),
        "style" => b.set_style(s, num(&st["r"]), num(&st["c"]), nf_style()),
        "bandstyle" => b.set_band_style(s, axis(), num(&st["i"]), nf_style()),
        "hide" => {
            let r = num(&st["r"]);
            b.hide(s, Axis::Rows, r, r, st["on"].as_bool().unwrap_or(false));
        }
        "hiderange" => b.hide(s, axis(), num(&st["from"]), num(&st["to"]), st["on"].as_bool().unwrap_or(false)),
        "filter" => b.set_filtered(s, num(&st["r"]), st["on"].as_bool().unwrap_or(false)),
        "shift" => {
            let _ = b.shift(s, axis(), num(&st["at"]), st["count"].as_i64().unwrap_or(0));
        }
        "shiftcells" => {
            let dir = match text(&st["dir"]) {
                "down" => Direction::Down,
                "right" => Direction::Right,
                "up" => Direction::Up,
                _ => Direction::Left,
            };
            let _ = b.shift_cells(s, rect(st), dir);
        }
        "applystyle" => {
            let patch: BTreeMap<String, Json> = st["patch"]
                .as_object()
                .map(|o| o.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
                .unwrap_or_default();
            b.apply_style(s, rect(st), &patch);
        }
        "clear" => {
            let what = match text(&st["what"]) {
                "contents" => Clear::Contents,
                "formats" => Clear::Formats,
                "notes" => Clear::Notes,
                _ => Clear::All,
            };
            b.clear(s, rect(st), what);
        }
        "fillinput" => {
            let _ = b.fill_input(s, rect(st), text(&st["t"]), num(&st["r0"]), num(&st["c0"]));
        }
        "sort" | "dedup" | "t2c" | "replace" => apply_range(b, s, st),
        "fill" => {
            if let Some(t) = rect_of(&st["target"]) {
                b.fill(s, rect(st), t, st["copy"].as_bool().unwrap_or(false));
            }
        }
        "paste" => {
            let clip = b.copy(s, rect(st), st["cut"].as_bool().unwrap_or(false));
            let ts = sheet_of(&st["ts"]);
            if let (Some(t), true) = (rect_of(&st["target"]), ts < b.sheets.len()) {
                let _ = b.paste(ts, t, &clip, paste_mode(text(&st["mode"])));
            }
        }
        "rename" | "resheet" | "movesheet" | "movesheetto" | "addsheet" | "removesheet" | "note" | "borders" | "cf"
        | "dv" | "rules" | "tablechanged" | "colwidth" | "rowheight" | "freeze" => apply_sheet(b, s, st),
        "copytext" | "pastetext" | "pasterows" => apply_text(b, s, st),
        "merge" => b.merge(s, rect(st)),
        "unmerge" => b.unmerge(s, rect(st)),
        op if op.starts_with('t') || op.starts_with("af") || op == "autofilter" || op == "applyfilter" || op == "typed" || op == "chart" => {
            apply_table(b, s, st);
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_snapshot_loads_as_v0_held_it() {
        let snap = json!({
            "sheets": [
                {"name": "Sheet2", "cells": [[0, 0, {"v": 2}], [0, 1, {"f": "A1*Sheet1!A1"}], [1, 0, {"v": "1/2", "s": {"nf": "@"}}],
                    [2, 0, {"e": "#N/A"}], [3, 0, {"v": "x", "q": true, "n": "a note"}], [4, 0, {"s": null}]],
                 "merges": [[6, 0, 7, 1]], "filterHidden": [9]},
                {"name": "Sheet1", "cells": [[0, 0, {"v": 3}], [1, 0, {"f": "SUBTOTAL(9,Sheet2!A1:A10)+N"}]]}
            ],
            "names": [{"name": "N", "f": "=100", "scope": null}]
        });
        let b = load(&snap);
        assert_eq!((b.sheets[0].name(), b.sheets[1].name()), ("Sheet2", "Sheet1"));
        assert_eq!(b.value(0, 0, 1), Value::Num(6.0));
        assert_eq!(b.value(0, 1, 0), Value::Text(Arc::from("1/2")));
        assert_eq!(b.value(0, 2, 0), Value::Err(ErrCode::NA));
        assert_eq!(b.value(1, 1, 0), Value::Err(ErrCode::NA));
        assert_eq!(b.sheets[0].merges(), &[(6, 0, 7, 1)]);
        let mut r = Replay::new(b);
        r.apply(&json!({"op": "put", "s": 0, "r": 2, "c": 0, "cell": {"v": 5}}));
        r.apply(&json!({"op": "copy", "id": 7, "s": 0, "rect": [0, 0, 2, 0], "cut": false}));
        r.apply(&json!({"op": "put", "s": 0, "r": 0, "c": 0, "cell": {"v": 1}}));
        // the clipboard holds what was copied, not what the cells hold now
        r.apply(&json!({"op": "pasteclip", "id": 7, "ts": 1, "target": [5, 0, 5, 0], "mode": "all"}));
        r.book.recalc();
        assert_eq!(r.book.value(1, 5, 0), Value::Num(2.0));
        assert_eq!(r.book.value(1, 1, 0), Value::Num(106.0));
    }

    #[test]
    fn rules_are_replaced_by_a_rules_step() {
        let mut r = Replay::new(load(&json!({"sheets": [{"name": "S", "cells": [[0, 0, {"v": 3}]]}], "names": []})));
        r.apply(&json!({"op": "cf", "s": 0, "rule": {"type": "blanks", "ranges": [{"r1": 5, "c1": 0, "r2": 5, "c2": 0}], "style": {"b": true}}}));
        let rule = json!({"type": "cellIs", "op": "greaterThan", "f1": "2", "style": {"i": true}, "ranges": [{"r1": 0, "c1": 0, "r2": 1, "c2": 0}]});
        r.apply(&json!({"op": "rules", "s": 0, "kind": "cf", "rules": [rule]}));
        r.apply(&json!({"op": "rules", "s": 0, "kind": "dv", "rules": [{"type": "whole", "op": "lessThan", "f1": "5", "ranges": [{"r1": 0, "c1": 1, "r2": 0, "c2": 1}]}]}));
        r.book.recalc();
        assert_eq!(r.book.sheets[0].cond_formats.len(), 1);
        assert_eq!(r.book.cond_eval(0).at(0, 0).and_then(|x| x.style), Some(json!({"i": true})));
        assert!(r.book.cond_eval(0).at(5, 0).is_none());
        assert!(r.book.validate(0, 0, 1, "4").is_none());
        assert!(r.book.validate(0, 0, 1, "9").is_some());
    }
}
