// SPDX-License-Identifier: MIT OR Apache-2.0
//! Differential-testing helper: formats (value, format code) pairs from tests/differential/gen_formats.py and
//! prints each result in the same canonical form as tests/differential/js_formats.js.
use std::fmt::Write as _;
use std::io::{self, BufRead, Write};

use numfmt::format::{format, FmtValue};

fn unhex(h: &str) -> Vec<u8> {
    (0..h.len()).step_by(2).map(|i| u8::from_str_radix(&h[i..i + 2], 16).expect("hex")).collect()
}

fn main() {
    let stdout = io::stdout();
    let mut out = stdout.lock();
    for line in io::stdin().lock().lines() {
        let line = line.expect("stdin");
        let (vh, ch) = line.split_once('\t').expect("tab");
        let code = String::from_utf8(unhex(ch)).expect("utf-8");
        let (k, rest) = vh.split_at(1);
        let text;
        let v = match k {
            "N" => FmtValue::Num(f64::from_bits(u64::from_str_radix(rest, 16).expect("hex"))),
            "S" => {
                text = String::from_utf8(unhex(rest)).expect("utf-8");
                FmtValue::Text(&text)
            }
            "T" => FmtValue::Bool(true),
            "F" => FmtValue::Bool(false),
            "E" => FmtValue::Err(rest),
            _ => FmtValue::Blank,
        };
        let f = format(v, &code);
        let hex = f.text.bytes().fold(String::new(), |mut h, b| {
            let _ = write!(h, "{b:02x}");
            h
        });
        writeln!(
            out,
            "{hex} {} {} {}",
            f.color.unwrap_or("-"),
            f.fill.map_or_else(|| "-".to_string(), |p| p.to_string()),
            if f.overflow { "O" } else { "-" }
        )
        .expect("stdout");
    }
}
