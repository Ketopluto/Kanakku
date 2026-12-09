// SPDX-License-Identifier: MIT OR Apache-2.0
//! Times the .ods reader and writer on one file: `ods_bench file.ods` (read, then write what was read and check
//! it as a save does).

use std::time::Instant;

fn main() {
    let path = std::env::args().nth(1).unwrap_or_default();
    let bytes = std::fs::read(&path).unwrap_or_default();
    let t = Instant::now();
    let (book, _) = match io_ods::read::read(&bytes) {
        Ok(x) => x,
        Err(e) => return eprintln!("{e}"),
    };
    let read = t.elapsed();
    let computed = io_native::Computed::default();
    let t = Instant::now();
    let xml: usize = io_ods::write::parts(&book, &computed, "NOW").iter().map(|p| p.1.len()).sum();
    println!("the XML alone: {:.0} ms ({xml} bytes)", t.elapsed().as_secs_f64() * 1e3);
    let t = Instant::now();
    let out = io_ods::write::write(&book, &computed, &io_ods::write::now_iso()).unwrap_or_default();
    let write = t.elapsed();
    let t = Instant::now();
    let check = io_ods::write::validate(&book, &out);
    let check_t = t.elapsed();
    let cells: usize = book.sheets.iter().map(|s| s.cells.len()).sum();
    println!(
        "{cells} cells: read {:.0} ms, write {:.0} ms ({} bytes), check {:.0} ms ({})",
        read.as_secs_f64() * 1e3,
        write.as_secs_f64() * 1e3,
        out.len(),
        check_t.as_secs_f64() * 1e3,
        check.to_json()
    );
}
