// SPDX-License-Identifier: MIT OR Apache-2.0
//! Times General display of typical values (integers, prices) — the hot path of find and export.
#![allow(clippy::cast_precision_loss)]
use std::time::Instant;

fn main() {
    let ints: Vec<f64> = (0..1_000_000u32).map(|i| f64::from(i) * 7919.0).collect();
    let prices: Vec<f64> = (0..1_000_000u32).map(|i| f64::from(i % 100_000) / 100.0 + 0.99).collect();
    for (name, v) in [("integers", &ints), ("prices", &prices)] {
        let t = Instant::now();
        let mut n = 0;
        for &x in v {
            n += numfmt::jsnum::display_general(x).len();
        }
        println!("{name}: {:.0} ns per value ({n})", t.elapsed().as_nanos() as f64 / v.len() as f64);
    }
}
