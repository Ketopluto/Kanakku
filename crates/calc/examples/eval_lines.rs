// SPDX-License-Identifier: MIT OR Apache-2.0
//! Differential-testing helper: evaluates hex-encoded formulas against a fixed grid (the v0 engine's typed
//! values, as JSON from tests/differential/js_eval.js) and prints each result in the same canonical form.
use std::io::{self, BufRead, Write};
use std::sync::Arc;

use calc::{CellStyle, ErrCode, Host, Value};
use formula::Node;

struct Grid {
    sheets: Vec<Vec<Vec<Value>>>,
    names: Vec<String>,
    /// Sheet1 rows hidden by hand or by a filter, rows hidden by a filter, cells holding SUBTOTAL/AGGREGATE.
    hidden: Vec<u32>,
    filtered: Vec<u32>,
    subtotal: Vec<(u32, u32)>,
    /// Parsed formulas by (sheet, row, column).
    formulas: Vec<((usize, u32, u32), Arc<Node>)>,
    /// Styles by (sheet, row, column) and column widths by (sheet, column).
    styles: Vec<((usize, u32, u32), CellStyle)>,
    widths: Vec<((usize, u32), f64)>,
}

fn decode(s: &str) -> Value {
    let (k, rest) = s.split_at(1);
    match k {
        "N" => Value::Num(f64::from_bits(u64::from_str_radix(rest, 16).expect("hex"))),
        "S" => {
            let b: Vec<u8> =
                (0..rest.len()).step_by(2).map(|i| u8::from_str_radix(&rest[i..i + 2], 16).expect("hex")).collect();
            Value::text(&String::from_utf8(b).expect("utf-8"))
        }
        "T" => Value::Bool(true),
        "F" => Value::Bool(false),
        "E" => Value::Err(ErrCode::from_text(rest).expect("error")),
        _ => Value::Blank,
    }
}

impl Host for Grid {
    fn cell_value(&self, sheet: usize, r: u32, c: u32) -> Value {
        self.sheets
            .get(sheet)
            .and_then(|s| s.get(r as usize))
            .and_then(|row| row.get(c as usize))
            .cloned()
            .unwrap_or(Value::Blank)
    }
    fn sheet_index(&self, name: &str) -> Option<usize> {
        self.names.iter().position(|n| n.eq_ignore_ascii_case(name))
    }
    fn used_extent(&self, sheet: usize) -> (u32, u32) {
        // last row/column holding a value (as v0's usedExtent)
        let s = &self.sheets[sheet];
        let (mut r2, mut c2) = (0u32, 0u32);
        for (r, row) in s.iter().enumerate() {
            for (c, v) in row.iter().enumerate() {
                if !matches!(v, Value::Blank) {
                    r2 = r2.max(u32::try_from(r).unwrap_or(0));
                    c2 = c2.max(u32::try_from(c).unwrap_or(0));
                }
            }
        }
        (r2, c2)
    }
    fn row_hidden(&self, sheet: usize, r: u32) -> bool {
        sheet == 0 && (self.hidden.contains(&r) || self.filtered.contains(&r))
    }
    fn row_filtered(&self, sheet: usize, r: u32) -> bool {
        sheet == 0 && self.filtered.contains(&r)
    }
    fn has_subtotal(&self, sheet: usize, r: u32, c: u32) -> bool {
        sheet == 0 && self.subtotal.contains(&(r, c))
    }
    fn sheet_name(&self, sheet: usize) -> String {
        self.names[sheet].clone()
    }
    fn sheet_count(&self) -> usize {
        self.names.len()
    }
    fn cell_style(&self, sheet: usize, r: u32, c: u32) -> CellStyle {
        self.styles.iter().find(|(k, _)| *k == (sheet, r, c)).map(|(_, s)| s.clone()).unwrap_or_default()
    }
    fn col_width(&self, sheet: usize, c: u32) -> Option<f64> {
        self.widths.iter().find(|(k, _)| *k == (sheet, c)).map(|(_, w)| *w)
    }
    fn cell_formula(&self, sheet: usize, r: u32, c: u32) -> Option<Arc<Node>> {
        self.formulas.iter().find(|(k, _)| *k == (sheet, r, c)).map(|(_, n)| Arc::clone(n))
    }
}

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
        Value::Arr(m) => format!(
            "A{}x{}[{}]",
            m.rows,
            m.cols,
            (0..m.rows).map(|i| m.row(i).iter().map(canon).collect::<Vec<_>>().join(",")).collect::<Vec<_>>().join(";")
        ),
        _ => "?".into(),
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let g: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&args[1]).expect("grid")).expect("json");
    let sheet = |k: &str| -> Vec<Vec<Value>> {
        g[k].as_array()
            .expect("rows")
            .iter()
            .map(|r| r.as_array().expect("row").iter().map(|c| decode(c.as_str().expect("cell"))).collect())
            .collect()
    };
    let names = g["names"].as_array().expect("names").iter().map(|n| n.as_str().expect("name").to_string()).collect();
    let to_u32 = |v: &serde_json::Value| u32::try_from(v.as_u64().unwrap_or(0)).unwrap_or(0);
    let rows = |k: &str| -> Vec<u32> { g[k].as_array().map_or_else(Vec::new, |a| a.iter().map(to_u32).collect()) };
    let subtotal =
        g["subtotal"].as_array().map_or_else(Vec::new, |a| a.iter().map(|p| (to_u32(&p[0]), to_u32(&p[1]))).collect());
    let grid = Grid {
        sheets: vec![sheet("sheet1"), sheet("sheet2")],
        names,
        hidden: rows("hidden"),
        filtered: rows("filtered"),
        subtotal,
        styles: g["styles"].as_array().map_or_else(Vec::new, |sheets| {
            sheets
                .iter()
                .enumerate()
                .flat_map(|(k, list)| {
                    list.as_array().cloned().unwrap_or_default().into_iter().map(move |e| {
                        let st = CellStyle {
                            nf: e[2].as_str().map(str::to_string),
                            align: e[3].as_str().map(str::to_string),
                            locked: e[4].as_bool(),
                        };
                        ((k, to_u32(&e[0]), to_u32(&e[1])), st)
                    })
                })
                .collect()
        }),
        widths: g["widths"].as_array().map_or_else(Vec::new, |sheets| {
            sheets
                .iter()
                .enumerate()
                .flat_map(|(k, list)| {
                    list.as_array()
                        .cloned()
                        .unwrap_or_default()
                        .into_iter()
                        .map(move |e| ((k, to_u32(&e[0])), e[1].as_f64().unwrap_or(0.0)))
                })
                .collect()
        }),
        formulas: g["formulas"].as_array().map_or_else(Vec::new, |a| {
            a.iter()
                .filter_map(|f| {
                    let k = (usize::try_from(f[0].as_u64()?).ok()?, to_u32(&f[1]), to_u32(&f[2]));
                    Some((k, Arc::new(formula::parse(f[3].as_str()?).ok()?)))
                })
                .collect()
        }),
    };
    let stdout = io::stdout();
    let mut out = stdout.lock();
    for line in io::stdin().lock().lines() {
        let line = line.expect("stdin");
        let t = line.trim();
        let b: Vec<u8> = (0..t.len()).step_by(2).map(|i| u8::from_str_radix(&t[i..i + 2], 16).expect("hex")).collect();
        let src = String::from_utf8(b).expect("utf-8");
        let r = if formula::parse(&src).is_err() {
            "PARSE".to_string()
        } else {
            canon(&calc::evaluate(&grid, &src, 0, 14, 7))
        };
        writeln!(out, "{r}").expect("stdout");
    }
}
