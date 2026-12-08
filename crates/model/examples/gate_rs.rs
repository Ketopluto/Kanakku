// SPDX-License-Identifier: MIT OR Apache-2.0
//! Performance gate, Rust side (run by tests/perf/gate.sh): builds the workbook `tests/perf/gate_v0.js`
//! builds and prints the time of a full recalculation and of an incremental one after an edit at the top.
//! It also times the change set the page's mirror is sent after each (`mirror_*`, ADR-0011 step 5).
//! Usage: `gate_rs chain|mixed N`
use std::time::Instant;

use model::book::mirror::Mirror;
use model::book::Book;

fn main() {
    let kind = std::env::args().nth(1).unwrap_or_else(|| "chain".into());
    let n: u32 = std::env::args().nth(2).and_then(|x| x.parse().ok()).unwrap_or(10_000);
    let mut b = Book::new(1);
    let t0 = Instant::now();
    let set = |b: &mut Book, r: u32, c: u32, t: &str| b.set_input(0, r, c, t).expect("input");
    if kind == "chain" {
        set(&mut b, 0, 0, "1");
        for r in 1..n {
            set(&mut b, r, 0, &format!("=A{r}+1"));
        }
    } else {
        for r in 0..n.div_ceil(5) {
            let i = r + 1;
            set(&mut b, r, 0, &(i % 97).to_string());
            set(&mut b, r, 1, &format!("=A{i}*2"));
            set(&mut b, r, 2, &if i == 1 { "=B1+A1".to_string() } else { format!("=B{i}+C{}/1000", i - 1) });
            set(&mut b, r, 3, &format!("=IF(C{i}>100,C{i}-1,C{i}+1)"));
            set(&mut b, r, 4, &format!("=SUM(A{i}:D{i})"));
            set(&mut b, r, 5, &format!("=ROUND(E{i}/3,2)"));
        }
    }
    let built = t0.elapsed().as_millis();
    let mut mirror = Mirror::new();
    let t = Instant::now();
    b.recalc_full();
    let full = t.elapsed().as_millis();
    let t = Instant::now();
    let report = mirror.changes(&b).to_string().len();
    let mirror_full = t.elapsed().as_millis();
    let (lr, lc) = if kind == "chain" { (n - 1, 0) } else { (n.div_ceil(5) - 1, 5) };
    let last = b.value(0, lr, lc);
    let t = Instant::now();
    set(&mut b, 0, 0, "5");
    b.recalc();
    let edit = t.elapsed().as_millis();
    let after = b.value(0, lr, lc);
    let path = b.last_recalc();
    // again, now that the dependency index exists
    let t = Instant::now();
    set(&mut b, 0, 0, "6");
    b.recalc();
    let again = t.elapsed().as_millis();
    let t = Instant::now();
    let report_again = mirror.changes(&b).to_string().len();
    let mirror_again = t.elapsed().as_millis();
    // an edit at the bottom: few formulas depend on it
    let t = Instant::now();
    set(&mut b, lr, 0, if kind == "chain" { "7" } else { "3" });
    b.recalc();
    let local = t.elapsed().as_millis();
    let t = Instant::now();
    let report_local = mirror.changes(&b).to_string().len();
    let mirror_local = t.elapsed().as_millis();
    println!(
        "{{\"engine\":\"rust\",\"kind\":\"{kind}\",\"n\":{n},\"build_ms\":{built},\"full_ms\":{full},\"edit_ms\":{edit},\"again_ms\":{again},\"local_ms\":{local},\"mirror_full_ms\":{mirror_full},\"mirror_again_ms\":{mirror_again},\"mirror_local_ms\":{mirror_local},\"mirror_bytes\":[{report},{report_again},{report_local}],\"last\":{last:?},\"after_edit\":{after:?},\"end\":{:?},\"path\":\"{path:?}/{:?}\"}}",
        b.value(0, lr, lc),
        b.last_recalc()
    );
}
