// SPDX-License-Identifier: MIT OR Apache-2.0
//! Lists the registered functions as `NAME min max` lines (max `-` when unbounded), sorted, for comparing
//! the function set with v0 (tests/differential/run_fnset.sh).
fn main() {
    let mut v: Vec<String> = calc::fns::registry()
        .iter()
        .map(|(n, d)| {
            let max = d.max.map_or_else(|| "-".to_string(), |m| m.to_string());
            format!("{n} {} {max}{}", d.min, if calc::fns::is_volatile(n) { " volatile" } else { "" })
        })
        .collect();
    v.sort();
    for l in v {
        println!("{l}");
    }
}
