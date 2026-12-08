// SPDX-License-Identifier: MIT OR Apache-2.0
//! Differential-testing helper: replays edit steps (tests/differential/gen_book.py) in the Rust workbook and
//! prints, after each, the window's values, the circular-reference list and what the cells hold, in the
//! canonical form of tests/differential/js_book.js.
use model::book::steps::{apply, canon, hex};
use model::book::{Book, Content, RangeRule};
use serde_json::Value as Json;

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
    let book = format!("{}:{}#{}", sheet_names.join("/"), names.join(";"), b.tables_dump());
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
