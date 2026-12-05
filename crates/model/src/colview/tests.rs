// SPDX-License-Identifier: MIT OR Apache-2.0
#![allow(clippy::many_single_char_names, clippy::float_cmp, clippy::cast_possible_truncation, clippy::cast_sign_loss)]

use std::path::PathBuf;

use serde_json::json;

use super::*;
use crate::colstore::{Cell, ColBuilder, ColumnMeta, SegmentWriter, TableMeta, FORMAT, VERSION};

fn tmp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("colview-test-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    d
}

#[derive(Clone, Debug)]
enum V {
    N(f64),
    S(&'static str),
    B(bool),
    E(u8),
    Blank,
}

/// A table from rows of values, split into blocks of `block` rows (several segment files).
fn table(name: &str, cols: &[&str], rows: &[Vec<V>], block: usize) -> (PathBuf, Table) {
    let dir = tmp(name);
    let mut blocks = Vec::new();
    for (n, chunk) in rows.chunks(block).enumerate() {
        let mut w = SegmentWriter::create(&dir, u32::try_from(n).unwrap()).unwrap();
        let mut bs: Vec<ColBuilder> = cols.iter().map(|_| ColBuilder::default()).collect();
        for row in chunk {
            for (c, b) in bs.iter_mut().enumerate() {
                let cell = match row.get(c).cloned().unwrap_or(V::Blank) {
                    V::N(x) => Cell::Num(x),
                    V::S(s) => Cell::Text(b.dict.intern(s.as_bytes())),
                    V::B(x) => Cell::Bool(x),
                    V::E(e) => Cell::Err(e),
                    V::Blank => Cell::Blank,
                };
                b.cells.push(cell);
            }
        }
        let mut bm = w.write_block(&mut bs, chunk.len()).unwrap();
        w.finish().unwrap();
        bm.row0 = (n * block) as u64;
        blocks.push(bm);
    }
    let mask = |c: usize| {
        rows.iter().fold(0u8, |m, r| {
            m | 1
                << match r.get(c).cloned().unwrap_or(V::Blank) {
                    V::N(_) => T_NUM,
                    V::S(_) => T_TEXT,
                    V::B(_) => T_BOOL,
                    V::E(_) => T_ERR,
                    V::Blank => T_BLANK,
                }
        })
    };
    let meta = TableMeta {
        format: FORMAT.into(),
        version: VERSION,
        name: name.into(),
        rows: rows.len() as u64,
        cols: cols
            .iter()
            .enumerate()
            .map(|(i, c)| ColumnMeta { name: (*c).into(), mask: mask(i), ..ColumnMeta::default() })
            .collect(),
        blocks,
        ..TableMeta::default()
    };
    meta.save(&dir).unwrap();
    let t = Table::open(&dir).unwrap();
    (dir, t)
}

fn ctl_none() -> (AtomicBool, impl Fn(u64, u64) + Sync) {
    (AtomicBool::new(false), |_: u64, _: u64| {})
}

/// Column `c` of every displayed row, as short strings.
fn column(t: &Table, c: usize) -> Vec<String> {
    let p = t.get_rows(0, 100_000, c, c).unwrap();
    let col = &p.cols[0];
    (0..p.count)
        .map(|i| match col.t[i] {
            T_NUM => format!("{}", col.v[i]),
            T_TEXT => col.s.as_ref().unwrap()[i].clone().unwrap(),
            T_BOOL => {
                if col.v[i] == 0.0 {
                    "FALSE".into()
                } else {
                    "TRUE".into()
                }
            }
            T_ERR => ERRORS[col.v[i] as usize].into(),
            _ => "_".into(),
        })
        .collect()
}

fn mixed_rows() -> Vec<Vec<V>> {
    use V::*;
    vec![
        vec![S("banana"), N(1.0)],
        vec![N(10.0), N(2.0)],
        vec![Blank, N(3.0)],
        vec![B(true), N(4.0)],
        vec![S("Apple"), N(5.0)],
        vec![E(6), N(6.0)],
        vec![N(-2.5), N(7.0)],
        vec![B(false), N(8.0)],
        vec![S("apple"), N(9.0)],
        vec![N(-0.0), N(10.0)],
        vec![S("cherry"), N(11.0)],
        vec![Blank, N(12.0)],
    ]
}

#[test]
fn sort_order_matches_v0_rules_in_both_directions() {
    let (dir, mut t) = table("sort", &["v", "id"], &mixed_rows(), 5);
    let (cancel, prog) = ctl_none();
    let ctl = Control { progress: &prog, cancel: &cancel };
    t.sort(&[SortKey { col: 0, asc: true }], &ctl).unwrap();
    // numbers < text (case-insensitive, stable) < FALSE < TRUE < errors, blanks last
    assert_eq!(
        column(&t, 0),
        ["-2.5", "-0", "10", "Apple", "apple", "banana", "cherry", "FALSE", "TRUE", "#N/A", "_", "_"]
    );
    assert_eq!(column(&t, 1), ["7", "10", "2", "5", "9", "1", "11", "8", "4", "6", "3", "12"]);
    t.sort(&[SortKey { col: 0, asc: false }], &ctl).unwrap();
    // descending reverses classes and values; ties keep the current order; blanks stay last
    assert_eq!(
        column(&t, 0),
        ["#N/A", "TRUE", "FALSE", "cherry", "banana", "Apple", "apple", "10", "-0", "-2.5", "_", "_"]
    );
    // reopen: the order is stored
    let t2 = Table::open(&dir).unwrap();
    assert_eq!(column(&t2, 0)[0], "#N/A");
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn multi_key_sort_is_stable() {
    use V::*;
    let rows: Vec<Vec<V>> =
        (0..40).map(|i| vec![S(if i % 3 == 0 { "x" } else { "y" }), N(f64::from(i % 4)), N(f64::from(i))]).collect();
    for keys in [
        vec![SortKey { col: 0, asc: true }, SortKey { col: 1, asc: false }],
        vec![SortKey { col: 0, asc: false }, SortKey { col: 1, asc: true }, SortKey { col: 2, asc: false }],
        vec![
            SortKey { col: 0, asc: true },
            SortKey { col: 1, asc: true },
            SortKey { col: 0, asc: false },
            SortKey { col: 2, asc: true },
        ],
    ] {
        let (dir, mut t) = table("multi", &["s", "m", "i"], &rows, 7);
        let (cancel, prog) = ctl_none();
        t.sort(&keys, &Control { progress: &prog, cancel: &cancel }).unwrap();
        let got: Vec<(String, String, String)> =
            column(&t, 0).into_iter().zip(column(&t, 1)).zip(column(&t, 2)).map(|((a, b), c)| (a, b, c)).collect();
        // reference: a stable sort of the original rows
        let mut want: Vec<(String, f64, f64)> = (0..40)
            .map(|i| ((if i % 3 == 0 { "x" } else { "y" }).to_string(), f64::from(i % 4), f64::from(i)))
            .collect();
        want.sort_by(|a, b| {
            for k in &keys {
                let c = match k.col {
                    0 => a.0.cmp(&b.0),
                    1 => a.1.partial_cmp(&b.1).unwrap(),
                    _ => a.2.partial_cmp(&b.2).unwrap(),
                };
                let c = if k.asc { c } else { c.reverse() };
                if c.is_ne() {
                    return c;
                }
            }
            std::cmp::Ordering::Equal
        });
        let want: Vec<(String, String, String)> =
            want.into_iter().map(|(a, b, c)| (a, format!("{b}"), format!("{c}"))).collect();
        assert_eq!(got, want, "{keys:?}");
        fs::remove_dir_all(dir).unwrap();
    }
}

#[test]
fn filters_values_conditions_and_views() {
    let (dir, mut t) = table("filter", &["v", "id"], &mixed_rows(), 5);
    let (cancel, prog) = ctl_none();
    let ctl = Control { progress: &prog, cancel: &cancel };
    let f = |c: usize, v: serde_json::Value| Some(BTreeMap::from([(c, v)]));
    // value list: displayed text, case-insensitive; '' selects blanks
    t.filter(f(0, json!({ "values": ["APPLE", "10", ""] })), &HashMap::new(), &ctl).unwrap();
    assert_eq!(column(&t, 1), ["2", "3", "5", "9", "12"]);
    assert_eq!(t.display_rows(), 5);
    // numeric condition: numbers compared as numbers, text never matches
    t.filter(f(0, json!({ "cond": { "op": "lt", "v": "1" } })), &HashMap::new(), &ctl).unwrap();
    assert_eq!(column(&t, 0), ["-2.5", "-0"]);
    // text conditions run on the displayed text (blanks match "does not contain")
    t.filter(f(0, json!({ "cond": { "op": "notContains", "v": "an" } })), &HashMap::new(), &ctl).unwrap();
    assert_eq!(column(&t, 1), ["2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12"]);
    t.filter(f(0, json!({ "cond": { "op": "eq", "v": "?pple" } })), &HashMap::new(), &ctl).unwrap();
    assert_eq!(column(&t, 0), ["Apple", "apple"]);
    // distinct of the filtered column ignores its own filter
    let d = t.distinct(0, 100).unwrap();
    let shown: Vec<String> = d.values.iter().map(|v| v.display.clone().unwrap()).collect();
    assert_eq!(shown, ["-2.5", "0", "10", "Apple", "banana", "cherry", "FALSE", "TRUE", "#N/A", ""]);
    assert_eq!(d.values.iter().find(|v| v.display.as_deref() == Some("Apple")).unwrap().count, 2);
    // sorting keeps the filter, and the view follows the new order
    t.sort(&[SortKey { col: 1, asc: false }], &ctl).unwrap();
    assert_eq!(column(&t, 0), ["apple", "Apple"]);
    // aggregate runs over displayed rows
    let a = t.aggregate(1, 0, 1).unwrap();
    assert_eq!((a.count, a.sum), (2, 14.0));
    // clearing
    t.filter(None, &HashMap::new(), &ctl).unwrap();
    assert_eq!(t.display_rows(), 12);
    assert_eq!(column(&t, 1)[0], "12");
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn non_general_columns_need_caller_display() {
    let (dir, mut t) = table("nf", &["d"], &[vec![V::N(45342.0)], vec![V::N(45343.0)], vec![V::S("x")]], 2);
    t.meta.cols[0].nf = Some("m/d/yyyy".into());
    let f = BTreeMap::from([(0usize, json!({ "values": ["2/20/2024"] }))]);
    let needs = t.filter_display_needs(&f, 1000).unwrap();
    assert_eq!(needs.get(&0).unwrap(), &vec![45342.0, 45343.0]);
    let (cancel, prog) = ctl_none();
    let ctl = Control { progress: &prog, cancel: &cancel };
    assert!(t.filter(Some(f.clone()), &HashMap::new(), &ctl).is_err());
    let disp = HashMap::from([(
        0usize,
        HashMap::from([
            (45342.0f64.to_bits(), "2/20/2024".to_string()),
            (45343.0f64.to_bits(), "2/21/2024".to_string()),
        ]),
    )]);
    t.filter(Some(f), &disp, &ctl).unwrap();
    assert_eq!(t.display_rows(), 1);
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn cancel_leaves_the_table_unchanged() {
    let (dir, mut t) = table("cancel", &["v", "id"], &mixed_rows(), 5);
    let cancel = AtomicBool::new(true);
    let prog = |_: u64, _: u64| {};
    assert!(t.sort(&[SortKey { col: 0, asc: true }], &Control { progress: &prog, cancel: &cancel }).is_err());
    assert_eq!(column(&t, 1)[0], "1");
    assert!(t.meta.sort.is_none());
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn numeric_strings() {
    for s in ["1", " 1 ", "-1.5", ".5", "5.", "1e5", "+2E-3"] {
        assert!(is_numeric_string(s), "{s}");
    }
    for s in ["", ".", "e5", "1e", "1,000", "abc", "1 2"] {
        assert!(!is_numeric_string(s), "{s}");
    }
}

/// Texts sharing their first 8 bytes must still sort by the whole text before the next key applies (the v0
/// engine compared only an 8-byte prefix before applying later keys, and put "BOTTLED WATER" before
/// "BOTTLED JUICES" when the second key differed).
#[test]
fn long_shared_prefixes_sort_fully_before_later_keys() {
    use V::*;
    let rows = vec![
        vec![S("BOTTLED WATER"), N(3.0)],
        vec![S("BOTTLED JUICES - SS"), N(2.0)],
        vec![S("BOTTLED WATER"), N(1.0)],
        vec![S("BOTTLED JUICES - SS"), N(5.0)],
    ];
    let (dir, mut t) = table("prefix", &["cat", "n"], &rows, 2);
    let (cancel, prog) = ctl_none();
    t.sort(
        &[SortKey { col: 0, asc: true }, SortKey { col: 1, asc: false }],
        &Control { progress: &prog, cancel: &cancel },
    )
    .unwrap();
    assert_eq!(column(&t, 0), ["BOTTLED JUICES - SS", "BOTTLED JUICES - SS", "BOTTLED WATER", "BOTTLED WATER"]);
    assert_eq!(column(&t, 1), ["5", "2", "3", "1"]);
    fs::remove_dir_all(dir).unwrap();
}
