// SPDX-License-Identifier: MIT OR Apache-2.0
//! Differential-testing helper: reads f64 bit patterns (hex, one per line) and prints, tab-separated:
//! toFixed(2), toFixed(12), toPrecision(10), toExponential(5), String(x), General display, round15 bits.
use std::io::{self, BufRead, Write};

use numfmt::jsnum::{display_general, js_string, round15, to_exponential, to_fixed, to_precision};

fn main() {
    let stdout = io::stdout();
    let mut out = stdout.lock();
    for line in io::stdin().lock().lines() {
        let line = line.expect("stdin");
        let x = f64::from_bits(u64::from_str_radix(line.trim(), 16).expect("hex"));
        writeln!(
            out,
            "{}\t{}\t{}\t{}\t{}\t{}\t{:016x}",
            to_fixed(x, 2),
            to_fixed(x, 12),
            to_precision(x, 10),
            to_exponential(x, 5),
            js_string(x),
            display_general(x),
            round15(x).to_bits()
        )
        .expect("stdout");
    }
}
