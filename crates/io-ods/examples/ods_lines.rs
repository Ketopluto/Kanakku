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
            // the payload the page sent, saved as .ods (to job.rsods): its entries and the read-back check
            "ods_write" => match io_native::parse_payload(&std::fs::read(get("payload")).unwrap_or_default()) {
                Ok((book, computed)) => match io_ods::write::write(&book, &computed, "NOW") {
                    Ok(bytes) => {
                        let _ = std::fs::write(get("rsods"), &bytes);
                        let mut o = entries(&bytes);
                        o.push_str("\n#CHECK ");
                        o.push_str(&io_ods::write::validate(&book, &bytes).to_json());
                        o.into_bytes()
                    }
                    Err(e) => format!("ERROR {e}").into_bytes(),
                },
                Err(e) => format!("ERROR {e}").into_bytes(),
            },
            "ods_nf" => {
                let list = json::parse(&std::fs::read_to_string(get("in")).unwrap_or_default()).unwrap_or(J::Null);
                let lines: Vec<String> = list
                    .arr()
                    .unwrap_or(&[])
                    .iter()
                    .map(|nf| {
                        let (kind, code, xml) = io_ods::write::nf_to_data_style(nf.str().unwrap_or(""), "N1");
                        J::Arr(vec![J::Str(kind.into()), code.map_or(J::Null, |c| J::Str(c.into())), J::Str(xml)]).to_json()
                    })
                    .collect();
                lines.join("\n").into_bytes()
            }
            _ => continue,
        };
        let _ = std::fs::write(get("out"), out);
        n += 1;
    }
    println!("jobs {n}");
}

/// A package's entries in order, as text (as tests/io/js_oracle.js `odsEntries` lists them).
fn entries(bytes: &[u8]) -> String {
    use std::io::Read as _;
    let Ok(mut z) = zip::ZipArchive::new(std::io::Cursor::new(bytes)) else { return "ERROR not a zip".into() };
    let mut names = Vec::new();
    let mut body = String::new();
    for i in 0..z.len() {
        let Ok(mut f) = z.by_index(i) else { return "ERROR bad entry".into() };
        let mut t = String::new();
        let _ = f.read_to_string(&mut t);
        names.push(f.name().to_string());
        body.push_str("\n#ENTRY ");
        body.push_str(f.name());
        body.push('\n');
        body.push_str(&t);
    }
    format!("#ENTRIES {}{body}", names.join(","))
}
