// SPDX-License-Identifier: MIT OR Apache-2.0
//! The Rust side of the text/CSV differential test (tests/io/run.py): runs each job of a jobs file and writes what
//! tests/io/js_oracle.js writes for it. Usage: `csv_lines jobs.txt`.
#![allow(clippy::cast_possible_truncation, clippy::cast_sign_loss, clippy::cast_precision_loss)]

use io_csv::text::{self, Conv, LoadOpts, ParseOpts};
use io_native::json::{self, J};

fn str_of(j: Option<&J>) -> Option<String> {
    j.and_then(J::str).map(str::to_string)
}

fn parse_opts(o: Option<&J>) -> ParseOpts {
    let mut p = ParseOpts::default();
    let Some(o) = o else { return p };
    if let Some(d) = str_of(o.get("delimiter")) {
        p.delimiter = d;
    }
    p.consecutive = o.get("consecutive").is_some_and(J::truthy);
    if let Some(q) = o.get("qualifier") {
        p.qualifier = q.str().and_then(|s| s.bytes().next());
    }
    p.start_row = o.get("startRow").and_then(J::num).map_or(0, |n| n.max(0.0) as usize);
    p.max_rows = o.get("maxRows").and_then(J::num).map_or(0, |n| n.max(0.0) as usize);
    p
}

fn conv(o: Option<&J>) -> Conv {
    let mut c = Conv::default();
    if let Some(o) = o {
        if let Some(v) = str_of(o.get("dateOrder")) {
            c.date_order = v;
        }
        if let Some(v) = str_of(o.get("decimal")) {
            c.decimal = v;
        }
        if let Some(v) = str_of(o.get("thousands")) {
            c.thousands = v;
        }
    }
    c
}

fn rows_json(rows: &[Vec<String>]) -> String {
    J::Arr(rows.iter().map(|r| J::Arr(r.iter().map(|s| J::Str(s.clone())).collect())).collect()).to_json()
}

fn main() {
    let path = std::env::args().nth(1).unwrap_or_default();
    let jobs = std::fs::read_to_string(&path).unwrap_or_default();
    let mut n = 0;
    for line in jobs.lines().filter(|l| !l.is_empty()) {
        let Ok(job) = json::parse(line) else { continue };
        let get = |k: &str| str_of(job.get(k)).unwrap_or_default();
        let read = |k: &str| std::fs::read(get(k)).unwrap_or_default();
        let out: Vec<u8> = match get("k").as_str() {
            "text_decode" => {
                let b = read("in");
                let sn = text::sniff(&b);
                let enc = str_of(job.get("encoding")).unwrap_or_else(|| sn.encoding.to_string());
                let t = text::decode(&b, &enc).unwrap_or_else(|e| format!("ERROR {e}"));
                J::Obj(vec![
                    ("encoding".into(), J::Str(sn.encoding.into())),
                    ("bom".into(), J::Num(sn.bom as f64)),
                    ("note".into(), sn.note.map_or(J::Null, |s| J::Str(s.into()))),
                    ("text".into(), J::Str(t)),
                ])
                .to_json()
                .into_bytes()
            }
            "text_parse" => {
                let b = read("in");
                let t = io_native::text::decode_utf8(&b, 0, b.len());
                let (rows, more) = text::parse(&t, &parse_opts(job.get("opts")));
                format!("{}\n{more}", rows_json(&rows)).into_bytes()
            }
            "text_load" => {
                let lo = LoadOpts {
                    conv: conv(job.get("conv")),
                    columns: job.get("columns").and_then(J::arr).map_or(Vec::new(), |a| a.iter().filter_map(J::str).map(str::to_string).collect()),
                    has_header: job.get("hasHeader").is_some_and(J::truthy),
                };
                let name = io_native::text::sheet_name_from(&get("name"));
                match text::open_text(&read("in"), &get("encoding"), &parse_opts(job.get("parse")), &lo, &name) {
                    Ok(Ok((doc, loaded))) => {
                        let notes = J::Arr(loaded.notes.iter().map(|s| J::Str(s.clone())).collect()).to_json();
                        let mut o = doc;
                        o.extend_from_slice(format!("\n#NOTES {notes} {}x{}", loaded.rows, loaded.cols).as_bytes());
                        o
                    }
                    Ok(Err(rows)) => format!("TOO MANY {rows}").into_bytes(),
                    Err(e) => format!("ERROR {e}").into_bytes(),
                }
            }
            "csv_export" => match io_native::parse_payload(&read("payload")) {
                Ok((book, computed)) => {
                    let view = book.view(0, &computed);
                    io_csv::export::to_bytes(&io_csv::export::sheet_to_rows(&view, false), &get("delim"), true)
                }
                Err(e) => format!("ERROR {e}").into_bytes(),
            },
            _ => continue,
        };
        let _ = std::fs::write(get("out"), out);
        n += 1;
    }
    println!("jobs {n}");
}
