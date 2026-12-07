// SPDX-License-Identifier: MIT OR Apache-2.0
//! Differential-testing helper: applies each case's sheet change (tests/differential/gen_adjust.py) with the
//! Rust transforms and prints `formula|changed|lossy` per line, like tests/differential/js_adjust.js.
use formula::adjust::{self, Axis, Move};

fn main() {
    let path = std::env::args().nth(1).expect("cases.jsonl");
    let text = std::fs::read_to_string(path).expect("read");
    let mut out = Vec::new();
    for line in text.lines().filter(|l| !l.is_empty()) {
        let case: serde_json::Value = serde_json::from_str(line).expect("json");
        let text = |k: &str| case[k].as_str().unwrap_or("").to_string();
        let int = |v: &serde_json::Value| v.as_i64().unwrap_or(0);
        let Ok(ast) = formula::parse(&text("f")) else {
            out.push("PARSE".to_string());
            continue;
        };
        let (ast, changed, lossy) = match text("op").as_str() {
            "structure" => {
                let axis = if text("axis") == "row" { Axis::Rows } else { Axis::Cols };
                let adj = adjust::for_structure(
                    &ast,
                    &text("sheet"),
                    &text("host"),
                    axis,
                    int(&case["at"]),
                    int(&case["count"]),
                );
                (adj.ast, adj.changed, adj.lossy)
            }
            "move" => {
                let rect = &case["rect"];
                let sheet = text("sheet");
                let to = case["to"].as_str();
                let mv = Move {
                    sheet: &sheet,
                    rect: (int(&rect[0]), int(&rect[1]), int(&rect[2]), int(&rect[3])),
                    dr: int(&case["dr"]),
                    dc: int(&case["dc"]),
                    to_sheet: to,
                };
                let (out, changed) = adjust::for_move(&ast, &text("host"), &mv);
                (out, changed, false)
            }
            "rename" => {
                let (out, changed) = adjust::rename_sheet(&ast, &text("old"), &text("new"));
                (out, changed, false)
            }
            _ => {
                let (out, changed) = adjust::delete_sheet_refs(&ast, &text("name"));
                (out, changed, false)
            }
        };
        out.push(format!("{ast}|{changed}|{lossy}"));
    }
    println!("{}", out.join("\n"));
}
