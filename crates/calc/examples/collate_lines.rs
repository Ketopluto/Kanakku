// SPDX-License-Identifier: MIT OR Apache-2.0
//! Differential-testing helper: for each line "hexA hexB" (UTF-8 hex), prints -1/0/1 for
//! `calc::value::collate(a, b)` (tests/differential/run_collate.sh compares with JavaScript's localeCompare).
use std::io::{self, BufRead, Write};

fn unhex(s: &str) -> String {
    let b: Vec<u8> = (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).expect("hex")).collect();
    String::from_utf8(b).expect("utf-8")
}

fn main() {
    let stdout = io::stdout();
    let mut out = stdout.lock();
    for line in io::stdin().lock().lines() {
        let line = line.expect("stdin");
        let mut it = line.split(' ');
        let (a, b) = (unhex(it.next().unwrap_or("")), unhex(it.next().unwrap_or("")));
        let r = match calc::value::collate(&a, &b) {
            std::cmp::Ordering::Less => -1,
            std::cmp::Ordering::Equal => 0,
            std::cmp::Ordering::Greater => 1,
        };
        writeln!(out, "{r}").expect("stdout");
    }
}
