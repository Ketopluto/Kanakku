// SPDX-License-Identifier: MIT OR Apache-2.0
use std::fmt::Write as _;
use std::path::PathBuf;

use model::colstore::{Table, T_BLANK, T_BOOL, T_ERR, T_NUM, T_TEXT};

use super::*;

fn tmpdir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("colstore-csv-test-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

/// Imports `csv` with the given piece size; returns (meta, every row as display-ish strings).
fn import(name: &str, csv: &[u8], piece: u64) -> (TableMeta, Vec<Vec<String>>) {
    let dir = tmpdir(name);
    let src = dir.join("in.csv");
    std::fs::write(&src, csv).unwrap();
    let out = dir.join("t");
    std::fs::create_dir_all(&out).unwrap();
    let mut o = ImportOptions::new(name, 2026);
    o.piece_bytes = piece;
    let meta = import_csv(&src, &out, &o, &|_| {}, &AtomicBool::new(false)).unwrap();
    let t = Table::open(&out).unwrap();
    let p = t.get_rows(0, usize::MAX, 0, usize::MAX).unwrap();
    let mut rows = vec![Vec::new(); p.count];
    for c in &p.cols {
        for (i, row) in rows.iter_mut().enumerate() {
            row.push(match c.t[i] {
                T_BLANK => String::new(),
                T_NUM => format!("n{}", c.v[i]),
                T_TEXT => format!("s{}", c.s.as_ref().unwrap()[i].as_deref().unwrap()),
                T_BOOL => format!("b{}", c.v[i]),
                T_ERR => format!("e{}", c.v[i]),
                _ => "?".into(),
            });
        }
    }
    std::fs::remove_dir_all(dir).unwrap();
    (meta, rows)
}

#[test]
fn types_and_header() {
    let (m, rows) = import(
        "types",
        b"id,amount,name,when,flag\r\n1,1.5,abc,2024-02-20,TRUE\r\n2,$3,\"q,\"\"x\"\"\",2/20/24,#N/A\r\n",
        1 << 20,
    );
    assert_eq!(m.cols.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["id", "amount", "name", "when", "flag"]);
    assert_eq!(rows, vec![vec!["n1", "n1.5", "sabc", "n45342", "b1"], vec!["n2", "n3", "sq,\"x\"", "n45342", "e6"],]);
    assert_eq!(m.cols[3].nf.as_deref(), Some("m/d/yyyy"));
    assert_eq!(m.cols[3].kind(), "date");
    assert_eq!(m.cols[4].kind(), "bool"); // errors don't count towards the kind (v0 kindOf)
}

#[test]
fn blank_first_header_cell_is_still_a_header() {
    let (m, rows) = import("idx", b",week,store\n0,2317,STOP & SHOP\n1,2317,SHOP\n", 1 << 20);
    assert_eq!(m.cols.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["Column1", "week", "store"]);
    assert_eq!(rows.len(), 2);
    let (m2, rows2) = import("gap", b"a,,b\n1,2,3\n4,5,6\n", 1 << 20);
    assert_eq!((m2.cols[0].name.as_str(), rows2.len()), ("Column1", 3));
    let (m3, rows3) = import("num", b"1,2\n3,4\n", 1 << 20);
    assert_eq!((m3.cols[1].name.as_str(), rows3.len()), ("Column2", 2));
}

#[test]
fn ragged_rows_blank_lines_and_odd_quotes() {
    let (m, rows) = import("ragged", b"x,y\n1,2\n\n3\n4,5,6\n7 \" inch,\"a\"junk,\"open", 1 << 20);
    assert_eq!(m.cols.len(), 3);
    assert_eq!(
        rows,
        vec![
            vec!["n1", "n2", ""],
            vec!["", "", ""],
            vec!["n3", "", ""],
            vec!["n4", "n5", "n6"],
            vec!["s7 \" inch", "sajunk", "sopen"],
        ]
    );
}

#[test]
fn semicolon_and_bom_and_no_trailing_newline() {
    let (m, rows) = import("semi", "\u{FEFF}a;b\n1;2\n3;4".as_bytes(), 1 << 20);
    assert_eq!(m.cols[0].name, "a");
    assert_eq!(rows, vec![vec!["n1", "n2"], vec!["n3", "n4"]]);
}

/// A CSV with quoted line breaks, CRLF/CR endings and long fields, imported with tiny pieces so most
/// guesses land inside quoted fields: the result must equal a single-piece import.
#[test]
fn pieces_give_the_same_result_as_one_sequential_pass() {
    let mut csv = String::from("id,text,n\r\n");
    for i in 0..3000 {
        let text = match i % 6 {
            0 => format!("\"line\nbreak {i}\""),
            1 => format!("\"crlf\r\ninside, {i}\""),
            2 => format!("\"quote \"\"{i}\"\" here\""),
            3 => "plain".to_string(),
            4 => format!("\"{}\"", "x\n".repeat(40)),
            _ => format!("{i} \" stray"),
        };
        let end = if i % 50 == 0 { "\r" } else { "\r\n" };
        let _ = write!(csv, "{i},{text},{}.5{end}", i * 3);
    }
    let (m1, one) = import("seq", csv.as_bytes(), 1 << 30);
    for piece in [64u64 << 10, 70_001, 100_003] {
        let (m2, many) = import(&format!("par{piece}"), csv.as_bytes(), piece);
        assert_eq!(m1.cols, m2.cols);
        assert_eq!(one, many, "piece size {piece}");
    }
    assert_eq!(one.len(), 3000);
    assert_eq!(one[0][1], "sline\nbreak 0");
    assert_eq!(one[2][1], "squote \"2\" here");
    assert_eq!(one[5][1], "s5 \" stray");
}

#[test]
fn fast_paths_match_parse_input() {
    for s in [
        "0",
        "-0",
        "12",
        "-3.25",
        "1.",
        "007",
        "123456789012345",
        "2024-02-29",
        "2023-02-29",
        "1900-02-29",
        "9999-12-31",
    ] {
        let via_parse = match parse_input(s, 2026) {
            Input::Number(v, _) => Some(if v == 0.0 { 0.0 } else { v }),
            _ => None,
        };
        let fast = fast_number(s.as_bytes()).or_else(|| fast_iso_date(s.as_bytes()));
        assert_eq!(fast, via_parse, "{s}");
    }
}
