// SPDX-License-Identifier: MIT OR Apache-2.0
//! Differential-testing helper: reads hex-encoded formulas (one per line) and prints, per line, either
//! `ERR` or the parsed tree as JSON (v0 shape) and the formula printed back, tab-separated.
use std::io::{self, BufRead, Write};

fn main() {
    let stdout = io::stdout();
    let mut out = stdout.lock();
    for line in io::stdin().lock().lines() {
        let line = line.expect("stdin");
        let t = line.trim();
        let bytes: Vec<u8> =
            (0..t.len()).step_by(2).map(|i| u8::from_str_radix(&t[i..i + 2], 16).expect("hex")).collect();
        let src = String::from_utf8(bytes).expect("utf-8");
        let r = match formula::parse(&src) {
            Ok(n) => format!("{}\t{}", n.to_v0_json(), n),
            Err(_) => "ERR".to_string(),
        };
        writeln!(out, "{r}").expect("stdout");
    }
}
