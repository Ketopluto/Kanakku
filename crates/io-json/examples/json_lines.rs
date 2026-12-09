// SPDX-License-Identifier: MIT OR Apache-2.0
//! The Rust side of the JSON differential test (tests/io/run.sh): runs each job of a jobs file and writes what
//! tests/io/js_oracle.js writes for it. Usage: `json_lines jobs.txt`.

use io_native::json::{self, J};

fn main() {
    let path = std::env::args().nth(1).unwrap_or_default();
    let jobs = std::fs::read_to_string(&path).unwrap_or_default();
    let mut n = 0;
    for line in jobs.lines().filter(|l| !l.is_empty()) {
        let Ok(job) = json::parse(line) else { continue };
        let get = |k: &str| job.get(k).and_then(J::str).unwrap_or("").to_string();
        let out = match get("k").as_str() {
            "json_open" => {
                let bytes = std::fs::read(get("in")).unwrap_or_default();
                match io_json::open(&bytes, &get("name")) {
                    Ok(o) if o.native => "NATIVE".to_string(),
                    Ok(o) => {
                        let notes = J::Arr(o.notes.iter().map(|s| J::Str(s.clone())).collect());
                        format!("{}\n#NOTES {}", String::from_utf8_lossy(&o.osheet), notes.to_json())
                    }
                    Err(e) => format!("ERROR {e}"),
                }
            }
            // Data › Get Data › From JSON: the sheet the desktop's `json-records` reader gives
            "json_records" => {
                let bytes = std::fs::read(get("in")).unwrap_or_default();
                match io_json::parse(&bytes) {
                    Ok(parsed) => {
                        let name = io_native::text::sheet_name_from(&get("name"));
                        String::from_utf8_lossy(&io_json::to_book(&parsed, &name).0.emit()).into_owned()
                    }
                    Err(e) => format!("ERROR {e}"),
                }
            }
            "json_export" => {
                let bytes = std::fs::read(get("payload")).unwrap_or_default();
                match io_native::parse_payload(&bytes) {
                    Ok((book, computed)) => io_json::from_sheet(&book.view(0, &computed)),
                    Err(e) => format!("ERROR {e}"),
                }
            }
            _ => continue,
        };
        let _ = std::fs::write(get("out"), out);
        n += 1;
    }
    println!("jobs {n}");
}
