// SPDX-License-Identifier: MIT OR Apache-2.0
//! Differential-testing helper: replays edit steps (tests/differential/gen_book.py) in the Rust workbook and
//! prints the window's values after each, in the canonical form of tests/differential/js_book.js.
use calc::{CellStyle, Value};
use model::book::{Axis, Book, Content, Direction};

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

fn main() {
    let path = std::env::args().nth(1).expect("steps.json");
    let steps: Vec<serde_json::Value> =
        serde_json::from_str(&std::fs::read_to_string(path).expect("read")).expect("json");
    let mut b = Book::new(2);
    let u = |v: &serde_json::Value| u32::try_from(v.as_u64().unwrap_or(0)).unwrap_or(0);
    let mut out = Vec::with_capacity(steps.len());
    for st in &steps {
        let s = usize::try_from(st["s"].as_u64().unwrap_or(0)).unwrap_or(0);
        match st["op"].as_str().unwrap_or("") {
            "set" => {
                let _ = b.set_input(s, u(&st["r"]), u(&st["c"]), st["t"].as_str().unwrap_or(""));
            }
            "name" => {
                let _ =
                    b.define_name(st["n"].as_str().unwrap_or(""), st["f"].as_str().unwrap_or(""), st["scope"].as_str());
            }
            "delname" => b.delete_name(st["n"].as_str().unwrap_or(""), st["scope"].as_str()),
            "multi" => {
                for x in st["sets"].as_array().map_or(&[][..], Vec::as_slice) {
                    let xs = usize::try_from(x["s"].as_u64().unwrap_or(0)).unwrap_or(0);
                    let _ = b.set_input(xs, u(&x["r"]), u(&x["c"]), x["t"].as_str().unwrap_or(""));
                }
            }
            "style" => {
                let style = st["nf"].as_str().map(|nf| CellStyle { nf: Some(nf.to_string()), ..CellStyle::default() });
                b.set_style(s, u(&st["r"]), u(&st["c"]), style);
            }
            "filter" => {
                let r = u(&st["r"]);
                if st["on"].as_bool().unwrap_or(false) {
                    b.sheets[s].filtered_rows.insert(r);
                } else {
                    b.sheets[s].filtered_rows.remove(&r);
                }
            }
            "bandstyle" | "shift" => {
                let axis = if st["axis"] == "row" { Axis::Rows } else { Axis::Cols };
                if st["op"] == "shift" {
                    let _ = b.shift(s, axis, u(&st["at"]), st["count"].as_i64().unwrap_or(0));
                } else {
                    let style =
                        st["nf"].as_str().map(|nf| CellStyle { nf: Some(nf.to_string()), ..CellStyle::default() });
                    b.set_band_style(s, axis, u(&st["i"]), style);
                }
            }
            "shiftcells" => {
                let q: Vec<u32> = st["rect"].as_array().map_or(Vec::new(), |a| a.iter().map(u).collect());
                let dir = match st["dir"].as_str().unwrap_or("") {
                    "down" => Direction::Down,
                    "right" => Direction::Right,
                    "up" => Direction::Up,
                    _ => Direction::Left,
                };
                b.shift_cells(s, (q[0], q[1], q[2], q[3]), dir);
            }
            "merge" | "unmerge" => {
                let q: Vec<u32> = st["rect"].as_array().map_or(Vec::new(), |a| a.iter().map(u).collect());
                let rect = (q[0], q[1], q[2], q[3]);
                if st["op"] == "merge" {
                    b.merge(s, rect);
                } else {
                    b.unmerge(s, rect);
                }
            }
            "hide" => {
                let r = u(&st["r"]);
                if st["on"].as_bool().unwrap_or(false) {
                    b.sheets[s].hidden_rows.insert(r);
                } else {
                    b.sheets[s].hidden_rows.remove(&r);
                }
            }
            _ => {}
        }
        b.recalc();
        let mut cells = Vec::with_capacity(2 * 14 * 8);
        for sh in 0..2 {
            for r in 0..14 {
                for c in 0..8 {
                    cells.push(canon(&b.value(sh, r, c)));
                }
            }
        }
        // what the cells hold: formula text or the stored constant
        let mut held = Vec::with_capacity(2 * 14 * 8);
        for sheet in &b.sheets {
            for r in 0..14 {
                for c in 0..8 {
                    held.push(match sheet.cell(r, c).map(|x| &x.content) {
                        Some(Content::Formula(ast)) => format!("F{}", hex(ast.to_string().as_bytes())),
                        Some(Content::Value(v)) => canon(v),
                        None | Some(Content::Empty) => "B".to_string(),
                    });
                }
            }
        }
        out.push(format!("{}|{}|{}", cells.join(","), b.circular.borrow().join(";"), held.join(",")));
    }
    println!("{}", out.join("\n"));
}
