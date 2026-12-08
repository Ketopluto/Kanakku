// SPDX-License-Identifier: MIT OR Apache-2.0
//! Times the PivotTable engine's stages on a 200k-row source, inside the engine: decoding the request, field
//! typing, and each configuration's compute with its answer as JSON text (what the app sends). `cargo run --release -p datatools --example
//! datatools_bench [rounds] [config index]`. legacy/tests/tools/datatools_diff.js --perf times the same, JavaScript vs Rust.
#![allow(missing_docs, clippy::cast_precision_loss, clippy::cast_possible_truncation)]

use std::time::Instant;

use serde_json::{json, Value as J};

// the app's allocator (apps/desktop/src-tauri/src/main.rs)
#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

fn ms(t: Instant) -> f64 {
    t.elapsed().as_secs_f64() * 1000.0
}

fn main() {
    let rounds: usize = std::env::args().nth(1).and_then(|s| s.parse().ok()).unwrap_or(1);
    let mut seed = 7u64;
    let mut rnd = |n: u64| {
        seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
        (seed >> 33) % n
    };
    let regions = ["East", "West", "North", "South", "Central", "Overseas"];
    let rows: Vec<J> = (0..200_000)
        .map(|_| {
            json!([regions[rnd(6) as usize], format!("Rep {}", rnd(400)), format!("P{}", rnd(50)), 40000 + rnd(2000), rnd(100_000) as f64 / 100.0, rnd(100)])
        })
        .collect();
    let req = json!({ "cmd": "pivot.source", "args": { "id": 1, "headers": ["Region", "Rep", "Product", "Date", "Sales", "Units"],
        "hnfs": [null, null, null, null, null, null], "cols": [0, 1, 2, 3, 4, 5], "nfs": [null, null, null, "m/d/yyyy", "#,##0.00", null], "rows": rows } })
    .to_string();
    let configs = [
        ("Region x sum", json!({ "rows": ["Region"], "values": [{ "field": "Sales" }] })),
        ("Region > Rep x Product", json!({ "rows": ["Region", "Rep"], "cols": ["Product"], "values": [{ "field": "Sales" }, { "field": "Units", "agg": "count" }] })),
        ("Date y/q/m, avg, % col", json!({ "rows": ["Date"], "cols": ["Region"], "values": [{ "field": "Sales", "agg": "average", "showAs": { "type": "pctCol" } }],
            "fields": { "Date": { "group": { "type": "date", "by": ["years", "quarters", "months"] } } } })),
        ("Rep top 10, diff prev", json!({ "rows": ["Rep"], "values": [{ "field": "Sales" }, { "field": "Sales", "showAs": { "type": "diff", "field": "Rep", "item": "(previous)" } }],
            "fields": { "Rep": { "top": { "n": 10, "by": "items", "vi": 0 }, "sort": { "by": "value", "dir": "desc" } } } })),
        ("Units by 5, tabular, stdDev", json!({ "rows": ["Units", "Region"], "filters": ["Product"], "values": [{ "field": "Sales", "agg": "stdDev" }], "layout": "tabular",
            "fields": { "Units": { "group": { "type": "number", "by": 5 } }, "Product": { "hidden": ["s:p1", "s:p2"] } } })),
    ];
    let mut store = datatools::api::Store::default();
    for round in 0..rounds {
        if round > 0 && std::env::args().nth(2).is_some() {
            // later rounds of one configuration: compute only
            let only: usize = std::env::args().nth(2).and_then(|s| s.parse().ok()).unwrap_or(0);
            let t = Instant::now();
            let _ = datatools::api::call_text(&mut store, "pivot.compute", &json!({ "id": 1, "cfg": configs[only].1 })).unwrap();
            println!("  {}: compute {:.0} ms", configs[only].0, ms(t));
            continue;
        }
        let t = Instant::now();
        let parsed: J = serde_json::from_str(&req).unwrap();
        let t_parse = ms(t);
        let t = Instant::now();
        let ans = datatools::api::call(&mut store, "pivot.source", &parsed["args"]).unwrap();
        println!("source: parse {t_parse:.0} ms, typing {:.0} ms ({} bytes in)  {}", ms(t), req.len(), &ans.to_string()[..60.min(ans.to_string().len())]);
        let only: Option<usize> = std::env::args().nth(2).and_then(|s| s.parse().ok());
        for (name, cfg) in configs.iter().enumerate().filter(|(i, _)| only.is_none_or(|o| o == *i)).map(|(_, c)| c) {
            let t = Instant::now();
            let s = datatools::api::call_text(&mut store, "pivot.compute", &json!({ "id": 1, "cfg": cfg })).unwrap();
            println!("  {name}: compute, answer as text {:.0} ms ({} bytes out)", ms(t), s.len());
        }
    }
}
