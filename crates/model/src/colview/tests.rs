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

#[allow(clippy::needless_pass_by_value)]
fn find(t: &Table, text: &str, o: FindOptions) -> Option<(u64, usize)> {
    let (cancel, prog) = ctl_none();
    t.find(text, &o, &HashMap::new(), &Control { progress: &prog, cancel: &cancel }).unwrap()
}

#[test]
fn find_follows_display_order_and_wraps() {
    let (dir, mut t) = table("find", &["v", "id"], &mixed_rows(), 5);
    let o = |r: Option<u64>, c: Option<i64>| FindOptions { from_row: r, from_col: c, ..FindOptions::default() };
    // case-insensitive "apple": rows 4 ("Apple") and 8 ("apple")
    assert_eq!(find(&t, "apple", o(None, None)), Some((4, 0)));
    assert_eq!(find(&t, "apple", o(Some(4), Some(0))), Some((8, 0)));
    assert_eq!(find(&t, "apple", o(Some(8), Some(0))), Some((4, 0))); // wraps
                                                                      // match case and whole cell
    assert_eq!(find(&t, "apple", FindOptions { match_case: true, ..o(None, None) }), Some((8, 0)));
    assert_eq!(find(&t, "1", FindOptions { whole_cell: true, ..o(None, None) }), Some((0, 1)));
    // no other cell is exactly "1": the search wraps back to the starting cell (v0 checks it last)
    assert_eq!(find(&t, "1", FindOptions { whole_cell: true, ..o(Some(0), Some(1)) }), Some((0, 1)));
    // numbers by displayed text; booleans and errors too
    assert_eq!(find(&t, "-2.5", o(None, None)), Some((6, 0)));
    assert_eq!(find(&t, "true", o(None, None)), Some((3, 0)));
    assert_eq!(find(&t, "#n/a", o(None, None)), Some((5, 0)));
    // wildcards
    assert_eq!(find(&t, "b*a", FindOptions { whole_cell: true, ..o(None, None) }), Some((0, 0)));
    assert_eq!(find(&t, "ch?rry", o(None, None)), Some((10, 0)));
    // backwards from the top wraps to the bottom
    assert_eq!(find(&t, "apple", FindOptions { backwards: true, ..o(Some(0), Some(0)) }), Some((8, 0)));
    // in a sorted view, rows are display rows
    let (cancel, prog) = ctl_none();
    t.sort(&[SortKey { col: 1, asc: false }], &Control { progress: &prog, cancel: &cancel }).unwrap();
    assert_eq!(find(&t, "apple", o(None, None)), Some((3, 0))); // id 9 is the 4th largest
    assert_eq!(find(&t, "nothing", o(None, None)), None);
    fs::remove_dir_all(dir).unwrap();
    // numbers are found by their full value too, not only the shortened General display
    let (dir, t) = table("findnum", &["upc"], &[vec![V::N(1.0)], vec![V::N(775_786_300_011.0)]], 2);
    assert_eq!(find(&t, "775786300011", o(None, None)), Some((1, 0)));
    assert_eq!(find(&t, "7.75786E+11", o(None, None)), Some((1, 0)));
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn export_writes_displayed_rows_as_csv() {
    use V::*;
    let rows = vec![
        vec![S("a,b"), N(1.5), B(true)],
        vec![S("say \"hi\""), N(0.1 + 0.2), E(6)],
        vec![Blank, N(775_786_300_011.0), Blank],
        vec![S("line\nbreak"), N(-0.0), B(false)],
    ];
    let (dir, mut t) = table("export", &["text", "num", "x,y"], &rows, 2);
    let (cancel, prog) = ctl_none();
    let ctl = Control { progress: &prog, cancel: &cancel };
    let mut out = Vec::new();
    t.export_csv(&mut out, ',', false, &HashMap::new(), &ctl).unwrap();
    assert_eq!(
        String::from_utf8(out).unwrap(),
        "text,num,\"x,y\"\r\n\"a,b\",1.5,TRUE\r\n\"say \"\"hi\"\"\",0.3,#N/A\r\n,775786300011,\r\n\"line\nbreak\",0,FALSE\r\n"
    );
    // a filtered, sorted view exports only its rows, in display order; tab-separated with a BOM
    t.filter(Some(BTreeMap::from([(1, json!({ "cond": { "op": "gt", "v": "0" } }))])), &HashMap::new(), &ctl).unwrap();
    t.sort(&[SortKey { col: 1, asc: false }], &ctl).unwrap();
    let mut out = Vec::new();
    assert_eq!(t.export_csv(&mut out, '\t', true, &HashMap::new(), &ctl).unwrap(), 3);
    assert_eq!(
        String::from_utf8(out).unwrap(),
        "\u{FEFF}text\tnum\tx,y\r\n\t775786300011\t\r\na,b\t1.5\tTRUE\r\n\"say \"\"hi\"\"\"\t0.3\t#N/A\r\n"
    );
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn edits_are_seen_everywhere_and_persist() {
    use crate::coledit::CellValue as C;
    let (dir, mut t) = table("edits", &["v", "id"], &mixed_rows(), 5);
    let (cancel, prog) = ctl_none();
    let ctl = Control { progress: &prog, cancel: &cancel };
    // sort by id descending, then edit by display row: row 0 is id 12 (blank v), row 11 is id 1 ("banana")
    t.sort(&[SortKey { col: 1, asc: false }], &ctl).unwrap();
    t.set_cells(&[
        (0, 0, C::Text("zebra".into())),
        (11, 0, C::Num(99.0)),
        (1, 0, C::Blank),
        (2, 1, C::Bool(true)),
        (3, 0, C::Err(6)),
    ])
    .unwrap();
    assert_eq!(column(&t, 0)[..4], ["zebra", "_", "-0", "#N/A"]); // row 1 (cherry) was cleared
    assert_eq!(column(&t, 0)[11], "99");
    assert_eq!(column(&t, 1)[2], "TRUE");
    // reopen: edits are on disk
    let mut t = Table::open(&dir).unwrap();
    assert!(t.has_edits());
    assert_eq!(column(&t, 0)[0], "zebra");
    // find, filter, sort, aggregate and export see them
    assert_eq!(find(&t, "zebra", FindOptions::default()), Some((0, 0)));
    t.filter(Some(BTreeMap::from([(0, json!({ "values": ["99", "zebra"] }))])), &HashMap::new(), &ctl).unwrap();
    assert_eq!(column(&t, 0), ["zebra", "99"]);
    t.sort(&[SortKey { col: 0, asc: true }], &ctl).unwrap();
    assert_eq!(column(&t, 0), ["99", "zebra"]);
    let a = t.aggregate(0, 0, 1).unwrap();
    assert_eq!((a.count, a.num_count, a.sum), (2, 1, 99.0));
    let mut out = Vec::new();
    t.export_csv(&mut out, ',', false, &HashMap::new(), &ctl).unwrap();
    assert_eq!(String::from_utf8(out).unwrap(), "v,id\r\n99,1\r\nzebra,12\r\n");
    // out-of-range edits are refused before anything is written
    assert!(t.set_cells(&[(0, 0, C::Num(1.0)), (5, 0, C::Num(2.0))]).is_err());
    assert_eq!(column(&t, 0), ["99", "zebra"]);
    // a torn last line (crash while writing) is ignored on reopen
    fs::OpenOptions::new().append(true).open(dir.join("edits.jsonl")).unwrap().write_all(b"{\"r\":3,\"c\"").unwrap();
    let t = Table::open(&dir).unwrap();
    assert_eq!(column(&t, 0), ["99", "zebra"]);
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn aggregate_over_all_rows_sees_edits_without_a_sort() {
    use crate::coledit::CellValue as C;
    let rows: Vec<Vec<V>> = (0..300_000).map(|i| vec![V::N(f64::from(i % 10))]).collect();
    let (dir, mut t) = table("aggedit", &["n"], &rows, 65_536);
    let before = t.aggregate(0, 0, 299_999).unwrap();
    t.set_cells(&[(5, 0, C::Num(1000.0)), (250_000, 0, C::Blank)]).unwrap();
    let after = t.aggregate(0, 0, 299_999).unwrap();
    assert_eq!(after.sum, before.sum - 5.0 + 1000.0 - 0.0);
    assert_eq!(after.count, before.count - 1);
    assert_eq!(after.max, Some(1000.0));
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn insert_and_delete_rows_in_sorted_and_filtered_views() {
    use crate::coledit::CellValue as C;
    let (dir, mut t) = table("rows", &["v", "id"], &mixed_rows(), 5);
    let (cancel, prog) = ctl_none();
    let ctl = Control { progress: &prog, cancel: &cancel };
    // plain table: insert two rows before display row 1, fill one, delete the first row
    t.insert_rows(1, 2).unwrap();
    assert_eq!(t.display_rows(), 14);
    assert_eq!(column(&t, 1)[..4], ["1", "_", "_", "2"]);
    t.set_cells(&[(1, 0, C::Text("new".into())), (1, 1, C::Num(100.0))]).unwrap();
    t.delete_rows(0, 1).unwrap();
    assert_eq!(column(&t, 1)[..3], ["100", "_", "2"]);
    assert_eq!(t.display_rows(), 13);
    // sort: deleted rows stay out, inserted rows take part
    t.sort(&[SortKey { col: 1, asc: false }], &ctl).unwrap();
    assert_eq!(column(&t, 1), ["100", "12", "11", "10", "9", "8", "7", "6", "5", "4", "3", "2", "_"]);
    // filter, then insert inside the filtered view: the new row is shown at the cursor until reapplied
    t.filter(Some(BTreeMap::from([(1, json!({ "cond": { "op": "gt", "v": "9" } }))])), &HashMap::new(), &ctl).unwrap();
    assert_eq!(column(&t, 1), ["100", "12", "11", "10"]);
    t.insert_rows(2, 1).unwrap();
    assert_eq!(column(&t, 1), ["100", "12", "_", "11", "10"]);
    t.set_cells(&[(2, 1, C::Num(50.0))]).unwrap();
    // delete inside the filtered view
    t.delete_rows(0, 1).unwrap();
    assert_eq!(column(&t, 1), ["12", "50", "11", "10"]);
    // clearing the filter shows every live row in the sorted order
    t.filter(None, &HashMap::new(), &ctl).unwrap();
    assert_eq!(column(&t, 1), ["12", "50", "11", "10", "9", "8", "7", "6", "5", "4", "3", "2", "_"]);
    // reopen: shape and edits persist; aggregate and export follow the live rows
    let t = Table::open(&dir).unwrap();
    assert_eq!(t.display_rows(), 13);
    assert_eq!(column(&t, 1)[..2], ["12", "50"]);
    let a = t.aggregate(1, 0, 12).unwrap();
    assert_eq!((a.count, a.sum), (12, 12.0 + 50.0 + f64::from((2..=11).sum::<i32>())));
    let mut out = Vec::new();
    t.export_csv(&mut out, ',', false, &HashMap::new(), &ctl).unwrap();
    assert_eq!(String::from_utf8(out).unwrap().lines().count(), 14);
    // distinct counts live rows only (the deleted "banana" row and id 100 are gone)
    let d = t.distinct(0, 100).unwrap();
    assert!(d.values.iter().all(|v| v.display.as_deref() != Some("banana")));
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn add_and_delete_columns_keep_data_filters_and_edits() {
    use crate::coledit::CellValue as C;
    let (dir, mut t) = table("cols", &["v", "id"], &mixed_rows(), 5);
    let (cancel, prog) = ctl_none();
    let ctl = Control { progress: &prog, cancel: &cancel };
    t.filter(Some(BTreeMap::from([(1, json!({ "cond": { "op": "le", "v": "3" } }))])), &HashMap::new(), &ctl).unwrap();
    assert_eq!(column(&t, 1), ["1", "2", "3"]);
    // insert a column before "v": data and the filter shift right
    t.add_column("note", Some(0)).unwrap();
    assert_eq!(t.meta.cols.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["note", "v", "id"]);
    assert_eq!(column(&t, 2), ["1", "2", "3"]);
    assert_eq!(column(&t, 0), ["_", "_", "_"]);
    assert!(t.meta.filters.as_ref().unwrap().contains_key(&2));
    t.set_cells(&[(0, 0, C::Text("first".into()))]).unwrap();
    // delete "v": "note" and "id" keep their data and edits
    t.delete_columns(1, 1).unwrap();
    assert_eq!(t.meta.cols.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["note", "id"]);
    assert_eq!(column(&t, 0), ["first", "_", "_"]);
    assert_eq!(column(&t, 1), ["1", "2", "3"]);
    // a new column never reuses the deleted column's storage (its old data must not reappear)
    t.add_column("again", None).unwrap();
    assert_eq!(column(&t, 2), ["_", "_", "_"]);
    // deleting the filtered column removes its filter
    t.delete_columns(1, 1).unwrap();
    assert_eq!(t.display_rows(), 12);
    assert!(t.meta.filters.is_none());
    assert!(t.delete_columns(0, 1).is_err()); // can't delete every column
    let t = Table::open(&dir).unwrap();
    assert_eq!(column(&t, 0)[0], "first");
    fs::remove_dir_all(dir).unwrap();
}
