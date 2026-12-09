// SPDX-License-Identifier: MIT OR Apache-2.0
//! Stage timings of the JSON reader and writer on a file: `json_bench file.json`.
#![allow(clippy::cast_precision_loss)]

use std::time::Instant;

fn main() {
    let path = std::env::args().nth(1).unwrap_or_default();
    let bytes = std::fs::read(&path).unwrap_or_default();
    let t = Instant::now();
    let text = io_json::text_of(&bytes);
    let t_text = t.elapsed();
    let t = Instant::now();
    let tree = io_json::parse_json(&text).expect("json");
    println!("parse_json alone {:?}", t.elapsed());
    let t = Instant::now();
    drop(tree);
    println!("drop tree {:?}", t.elapsed());
    let t = Instant::now();
    let parsed = io_json::parse(&bytes).expect("parses");
    let t_parse = t.elapsed();
    let t = Instant::now();
    let (book, rows) = io_json::to_book(&parsed, "x");
    let t_book = t.elapsed();
    let t = Instant::now();
    let doc = book.emit();
    let t_emit = t.elapsed();
    let mut payload = doc.clone();
    payload.extend_from_slice(b"\0{}");
    let t = Instant::now();
    let (b2, computed) = io_native::parse_payload(&payload).expect("payload");
    let t_payload = t.elapsed();
    let t = Instant::now();
    let out = io_json::from_sheet(&b2.view(0, &computed));
    let t_write = t.elapsed();
    println!(
        "{} bytes, {rows} rows: text {:?}, parse (incl. text) {:?}, to_book {:?}, emit {:?} ({} bytes); payload parse {:?}, from_sheet {:?} ({} bytes), text {}",
        bytes.len(),
        t_text,
        t_parse,
        t_book,
        t_emit,
        doc.len(),
        t_payload,
        t_write,
        out.len(),
        text.len()
    );
}
