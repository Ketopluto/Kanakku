// SPDX-License-Identifier: MIT OR Apache-2.0
//! The Rust side of the .ods differential test (tests/io/run.py): runs each job of a jobs file and writes what
//! tests/io/js_oracle.js writes for it. Usage: `ods_lines jobs.txt`.

use io_native::json::{self, J};

fn main() {
    let path = std::env::args().nth(1).unwrap_or_default();
    let jobs = std::fs::read_to_string(&path).unwrap_or_default();
    let mut n = 0;
    for line in jobs.lines().filter(|l| !l.is_empty()) {
        let Ok(job) = json::parse(line) else { continue };
        let get = |k: &str| job.get(k).and_then(J::str).unwrap_or_default().to_string();
        let out: Vec<u8> = match get("k").as_str() {
            "ods_open" => match io_ods::read::read(&std::fs::read(get("in")).unwrap_or_default()) {
                Ok((book, notes)) => {
                    let mut o = book.emit();
                    let notes = J::Arr(notes.into_iter().map(J::Str).collect()).to_json();
                    o.extend_from_slice(format!("\n#NOTES {notes}").as_bytes());
                    o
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
