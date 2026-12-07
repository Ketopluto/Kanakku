// SPDX-License-Identifier: MIT OR Apache-2.0
//! Differential-testing helper: replays edit steps (tests/differential/gen_book.py) in the Rust workbook and
//! prints, after each, the window's values, the circular-reference list and what the cells hold, in the
//! canonical form of tests/differential/js_book.js.
use std::collections::BTreeMap;

use calc::Value;
use model::book::{
    parse_tsv, Axis, Book, Borders, Clear, ColorBy, Content, Direction, FindOptions, PasteMode, RangeRule, SortKey,
    Style,
};
use serde_json::Value as Json;

fn hex(b: &[u8]) -> String {
    use std::fmt::Write as _;
    b.iter().fold(String::new(), |mut s, x| {
        let _ = write!(s, "{x:02x}");
        s
    })
}

fn canon(v: &Value) -> String {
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

fn text(v: &Json) -> &str {
    v.as_str().unwrap_or("")
}

fn rect(st: &Json) -> (u32, u32, u32, u32) {
    let q: Vec<u32> = st["rect"].as_array().map_or(Vec::new(), |a| a.iter().map(num).collect());
    (q[0], q[1], q[2], q[3])
}

/// Applies a sheet-level step: sheets renamed, deleted and added back, moved; notes, borders, rules.
fn apply_sheet(b: &mut Book, s: usize, st: &Json) {
    match text(&st["op"]) {
        "cf" => b.sheets[s].cond_formats.push(RangeRule::from_json(&st["rule"])),
        "dv" => b.sheets[s].validations.push(RangeRule::from_json(&st["rule"])),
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
        "note" => b.set_note(s, num(&st["r"]), num(&st["c"]), st["note"].as_str()),
        "borders" => {
            if let Some(p) = Borders::from_name(text(&st["preset"])) {
                b.apply_borders(s, rect(st), p, st["color"].as_str(), st["line"].as_str());
            }
        }
        _ => {}
    }
}

/// Applies a range command: sort, remove duplicates, text to columns, replace.
fn apply_range(b: &mut Book, s: usize, st: &Json) {
    match text(&st["op"]) {
        "sort" => {
            let keys: Vec<SortKey> = st["keys"]
                .as_array()
                .map_or(&[][..], Vec::as_slice)
                .iter()
                .map(|k| SortKey {
                    col: num(&k["col"]),
                    asc: k["asc"].as_bool().unwrap_or(true),
                    color: k["by"].as_str().map(|by| {
                        (if by == "font" { ColorBy::Font } else { ColorBy::Fill }, text(&k["color"]).to_string())
                    }),
                })
                .collect();
            b.sort(s, rect(st), &keys, st["header"].as_bool().unwrap_or(false));
        }
        "dedup" => {
            let cols: Vec<u32> = st["cols"].as_array().map_or(Vec::new(), |a| a.iter().map(num).collect());
            b.remove_duplicates(s, rect(st), &cols, st["header"].as_bool().unwrap_or(false));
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

/// Applies one step (refused edits change nothing, as in v0).
fn apply(b: &mut Book, st: &Json) {
    let s = usize::try_from(st["s"].as_u64().unwrap_or(0)).unwrap_or(0);
    let axis = || if st["axis"] == "row" { Axis::Rows } else { Axis::Cols };
    let nf_style = || st["nf"].as_str().and_then(|nf| Style::one("nf", nf.into()));
    match text(&st["op"]) {
        "set" => {
            let _ = b.set_input(s, num(&st["r"]), num(&st["c"]), text(&st["t"]));
        }
        "multi" => {
            for x in st["sets"].as_array().map_or(&[][..], Vec::as_slice) {
                let xs = usize::try_from(x["s"].as_u64().unwrap_or(0)).unwrap_or(0);
                let _ = b.set_input(xs, num(&x["r"]), num(&x["c"]), text(&x["t"]));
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
            b.shift_cells(s, rect(st), dir);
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
            let q: Vec<u32> = st["target"].as_array().map_or(Vec::new(), |a| a.iter().map(num).collect());
            b.fill(s, rect(st), (q[0], q[1], q[2], q[3]), st["copy"].as_bool().unwrap_or(false));
        }
        "paste" => {
            let clip = b.copy(s, rect(st), st["cut"].as_bool().unwrap_or(false));
            let q: Vec<u32> = st["target"].as_array().map_or(Vec::new(), |a| a.iter().map(num).collect());
            let mode = match text(&st["mode"]) {
                "values" => PasteMode::Values,
                "formulas" => PasteMode::Formulas,
                "formats" => PasteMode::Formats,
                "transpose" => PasteMode::Transpose,
                _ => PasteMode::All,
            };
            let ts = usize::try_from(st["ts"].as_u64().unwrap_or(0)).unwrap_or(0);
            let _ = b.paste(ts, (q[0], q[1], q[2], q[3]), &clip, mode);
        }
        "rename" | "resheet" | "movesheet" | "note" | "borders" | "cf" | "dv" => apply_sheet(b, s, st),
        "copytext" | "pastetext" => {
            let at: Vec<u32> = st["at"].as_array().map_or(Vec::new(), |a| a.iter().map(num).collect());
            let (to, t) = if text(&st["op"]) == "copytext" {
                (usize::try_from(st["ts"].as_u64().unwrap_or(0)).unwrap_or(0), b.to_tsv(s, rect(st)))
            } else {
                (s, text(&st["text"]).to_string())
            };
            b.paste_text(to, (at[0], at[1]), &parse_tsv(&t));
        }
        "merge" => b.merge(s, rect(st)),
        "unmerge" => b.unmerge(s, rect(st)),
        _ => {}
    }
}

/// Conditional formatting and validation of each window cell (validation: the verdict on sample inputs and
/// a list's choices).
fn rules_dump(b: &Book) -> (Vec<String>, Vec<String>) {
    const SAMPLES: [&str; 9] = ["5", "abc", "", "12", "2.5", "=1", "A", "b", "x, y"];
    let (mut cond, mut valid) = (Vec::new(), Vec::new());
    for si in 0..b.sheets.len() {
        let ev = b.cond_eval(si);
        for r in 0..14 {
            for c in 0..8 {
                let x = ev.at(r, c).map_or_else(String::new, |x| {
                    [
                        x.style.as_ref().map_or_else(String::new, Json::to_string),
                        x.bar
                            .as_ref()
                            .map_or_else(String::new, |(p, col)| format!("{} {col}", numfmt::jsnum::js_string(*p))),
                        x.scale.unwrap_or_default(),
                        x.icon.map_or_else(String::new, |i| i.to_string()),
                    ]
                    .join("/")
                });
                cond.push(hex(x.as_bytes()));
                let v = b.validation_at(si, r, c).map_or_else(String::new, |rule| {
                    let verdicts: Vec<String> =
                        SAMPLES.iter().map(|t| b.validate(si, r, c, t).unwrap_or_else(|| "ok".into())).collect();
                    let list = if rule.rule["type"] == "list" {
                        format!("|{}", b.validation_list(si, rule, r, c).join(";"))
                    } else {
                        String::new()
                    };
                    format!("{}{list}", verdicts.join(";"))
                });
                valid.push(hex(v.as_bytes()));
            }
        }
    }
    (cond, valid)
}

/// The window after a step: values | circular references | what the cells hold.
fn dump(b: &Book) -> String {
    let mut cells = Vec::with_capacity(2 * 14 * 8);
    let mut held = Vec::with_capacity(2 * 14 * 8);
    for (si, sheet) in b.sheets.iter().enumerate() {
        for r in 0..14 {
            for c in 0..8 {
                cells.push(canon(&b.value(si, r, c)));
                held.push(match sheet.cell(r, c).map(|x| &x.content) {
                    Some(Content::Formula(ast)) => format!("F{}", hex(ast.to_string().as_bytes())),
                    Some(Content::Value(v)) => canon(v),
                    None | Some(Content::Empty) => "B".to_string(),
                });
            }
        }
    }
    // merges, sorted (they block spills)
    let merges: Vec<String> = b
        .sheets
        .iter()
        .map(|sh| {
            let mut m: Vec<String> = sh.merges().iter().map(|m| format!("{} {} {} {}", m.0, m.1, m.2, m.3)).collect();
            m.sort();
            m.join(";")
        })
        .collect();
    // each window cell as typed and as shown
    let (mut typed, mut shown) = (Vec::new(), Vec::new());
    for si in 0..b.sheets.len() {
        for r in 0..14 {
            for c in 0..8 {
                typed.push(hex(b.input(si, r, c).as_bytes()));
                shown.push(hex(b.display_text(si, r, c).as_bytes()));
            }
        }
    }
    // notes and the style in effect (keys sorted), each window cell; sheet names and defined names
    let (mut notes, mut styles) = (Vec::new(), Vec::new());
    for sheet in &b.sheets {
        for r in 0..14 {
            for c in 0..8 {
                notes.push(hex(sheet.cell(r, c).and_then(|x| x.note.as_deref()).unwrap_or("").as_bytes()));
                let st = sheet.style_at(r, c).map_or_else(String::new, |s| {
                    let m: serde_json::Map<String, Json> = s.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
                    Json::Object(m).to_string()
                });
                styles.push(hex(st.as_bytes()));
            }
        }
    }
    let mut names: Vec<String> = b.defined_names().map(|(k, d)| format!("{k}={}", d.ast)).collect();
    names.sort();
    let ranges = |rs: &[RangeRule]| {
        rs.iter()
            .map(|x| {
                let areas: Vec<String> = x.ranges.iter().map(|g| format!("{} {} {} {}", g.0, g.1, g.2, g.3)).collect();
                format!("{} {}", areas.join(","), x.rule)
            })
            .collect::<Vec<_>>()
            .join(";")
    };
    let sheet_names: Vec<String> = b
        .sheets
        .iter()
        .map(|s| format!("{}[{}][{}]", s.name(), ranges(&s.cond_formats), ranges(&s.validations)))
        .collect();
    let (cond, valid) = rules_dump(b);
    let book = format!("{}:{}", sheet_names.join("/"), names.join(";"));
    format!(
        "{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}",
        cells.join(","),
        b.circular.borrow().join(";"),
        held.join(","),
        merges.join("/"),
        typed.join(","),
        shown.join(","),
        notes.join(","),
        styles.join(","),
        hex(book.as_bytes()),
        cond.join(","),
        valid.join(",")
    )
}

/// `book_steps steps.json`: the window after each step. `book_steps steps.json --twin`: the same steps on two
/// workbooks, one recalculated incrementally and one fully after every step; prints how many steps went
/// incrementally and the first step whose window differs (exit status 1).
fn main() {
    let file = std::env::args().nth(1).expect("steps.json");
    let twin = std::env::args().nth(2).as_deref() == Some("--twin");
    let steps: Vec<Json> = serde_json::from_str(&std::fs::read_to_string(file).expect("read")).expect("json");
    let mut b = Book::new(2);
    let mut full = Book::new(2);
    let mut out = Vec::with_capacity(steps.len());
    let mut kinds: std::collections::BTreeMap<String, usize> = std::collections::BTreeMap::new();
    for (i, st) in steps.iter().enumerate() {
        apply(&mut b, st);
        b.recalc();
        if twin {
            *kinds.entry(format!("{:?}", b.last_recalc())).or_default() += 1;
            apply(&mut full, st);
            full.recalc_full();
            let (x, y) = (dump(&b), dump(&full));
            if x != y {
                let fields = [
                    "values", "circular", "held", "merges", "typed", "shown", "notes", "styles", "book", "cond",
                    "valid",
                ];
                let diff: Vec<&str> =
                    x.split('|').zip(y.split('|')).zip(fields).filter(|((p, q), _)| p != q).map(|(_, f)| f).collect();
                println!("twin differs after step {i} ({:?}): {} {st}", b.last_recalc(), diff.join(","));
                std::process::exit(1);
            }
        } else {
            out.push(dump(&b));
        }
    }
    if twin {
        println!("twin ok: {kinds:?}");
    } else {
        println!("{}", out.join("\n"));
    }
}
