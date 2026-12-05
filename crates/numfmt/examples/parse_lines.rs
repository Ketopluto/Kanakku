// SPDX-License-Identifier: MIT OR Apache-2.0
//! Differential-testing helper: reads hex-encoded UTF-8 inputs (one per line) from stdin and prints what
//! `parse_input` makes of each, in the format of the v0 comparison script.
use std::fmt::Write as _;
use std::io::{self, BufRead, Write};

use numfmt::{parse_input, Input};

fn hex(b: &[u8]) -> String {
    b.iter().fold(String::new(), |mut s, x| {
        let _ = write!(s, "{x:02x}");
        s
    })
}

fn main() {
    let year: i32 = std::env::args().nth(1).and_then(|y| y.parse().ok()).unwrap_or(2026);
    let stdout = io::stdout();
    let mut out = stdout.lock();
    for line in io::stdin().lock().lines() {
        let line = line.expect("stdin");
        let bytes: Vec<u8> = (0..line.trim().len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&line.trim()[i..i + 2], 16).expect("hex"))
            .collect();
        let s = String::from_utf8(bytes).expect("utf-8");
        let r = match parse_input(&s, year) {
            Input::Empty => "E".to_string(),
            Input::Formula(f) => format!("F:{}", hex(f.as_bytes())),
            Input::Number(v, f) => format!("N:{:016x}:{}", v.to_bits(), f.unwrap_or_default()),
            Input::Bool(b) => format!("B:{}", u8::from(b)),
            Input::Error(i) => format!("R:{i}"),
            Input::Text { value, apostrophe } => format!("T:{}:{}", hex(value.as_bytes()), u8::from(apostrophe)),
        };
        writeln!(out, "{r}").expect("stdout");
    }
}
