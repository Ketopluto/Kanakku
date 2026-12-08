// SPDX-License-Identifier: MIT OR Apache-2.0
//! Stage timings of the text import and the CSV export on a file: `csv_bench file.csv` (comma, `"`, MDY, the
//! first row a header, every column General).
use std::time::Instant;

use io_csv::text::{self, LoadOpts, ParseOpts};
use io_native::{Book, Sheet};

fn main() {
    let path = std::env::args().nth(1).unwrap_or_default();
    let t = Instant::now();
    let bytes = std::fs::read(&path).expect("read");
    let t_read = t.elapsed();
    let t = Instant::now();
    let txt = text::decode(&bytes, "utf-8").expect("decode");
    let t_dec = t.elapsed();
    let t = Instant::now();
    let p = ParseOpts { qualifier: Some(b'"'), ..ParseOpts::default() };
    let (rows, _) = text::parse(&txt, &p);
    let t_parse = t.elapsed();
    let t = Instant::now();
    let mut book = Book::new();
    book.sheets.push(Sheet::new("big"));
    let o = LoadOpts { has_header: true, ..LoadOpts::default() };
    let loaded = text::load_new(&mut book, 0, &rows, &o);
    let t_load = t.elapsed();
    let t = Instant::now();
    let doc = book.emit();
    let t_emit = t.elapsed();
    println!(
        "{} rows x {} cols: read {t_read:?}, decode {t_dec:?}, parse {t_parse:?}, load {t_load:?}, emit {t_emit:?} ({} bytes)",
        loaded.rows,
        loaded.cols,
        doc.len()
    );
    let mut payload = doc;
    payload.extend_from_slice(b"\0{\"f\":[],\"sp\":[]}");
    let t = Instant::now();
    let (book, computed) = io_native::parse_payload(&payload).expect("payload");
    let t_pp = t.elapsed();
    let t = Instant::now();
    let rows = io_csv::export::sheet_to_rows(&book.view(0, &computed), false);
    let t_rows = t.elapsed();
    let t = Instant::now();
    let out = io_csv::export::to_bytes(&rows, ",", true);
    println!("export: payload {t_pp:?}, sheet_to_rows {t_rows:?}, to_bytes {:?} ({} bytes)", t.elapsed(), out.len());
}
