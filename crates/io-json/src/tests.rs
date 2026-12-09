// SPDX-License-Identifier: MIT OR Apache-2.0
use super::*;

fn rows_json(p: &Parsed) -> String {
    let leaf = |l: &Leaf| match l {
        Leaf::Null => "null".to_string(),
        Leaf::Num(x) => numfmt::jsnum::js_string(*x),
        Leaf::Str(s) => format!("{s:?}"),
        Leaf::Bool(b) => b.to_string(),
    };
    p.rows.iter().map(|r| format!("[{}]", r.iter().map(leaf).collect::<Vec<_>>().join(","))).collect::<Vec<_>>().join(",")
}

#[test]
fn records_union_of_keys_and_flattening() {
    let p = parse(br#"[{"id":1,"name":"a","addr":{"city":"X","geo":{"lat":1.5}}},{"name":"b","extra":true,"id":2}]"#)
        .unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(p.headers, Some(vec!["id".into(), "name".into(), "addr.city".into(), "addr.geo.lat".into(), "extra".into()]));
    assert_eq!(rows_json(&p), r#"[1,"a","X",1.5,null],[2,"b",null,null,true]"#);
}

#[test]
fn big_numbers_stay_exact_and_index_keys_come_first() {
    let p = parse(br#"[{"id":12345678901234567890,"2024":1,"ok":123456789012345,"2023":2}]"#).unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(p.headers, Some(vec!["2023".into(), "2024".into(), "id".into(), "ok".into()]));
    assert_eq!(rows_json(&p), r#"[2,1,"12345678901234567890",123456789012345]"#);
    assert_eq!(p.notes.len(), 1);
}

#[test]
fn errors_name_line_and_column() {
    assert_eq!(parse(b"[1,\n  2,,]").err().as_deref(), Some("Invalid JSON: unexpected character \",\" at line 2, column 5"));
    assert_eq!(parse(b"{\"a\" 1}").err().as_deref(), Some("Invalid JSON: expected \":\" at line 1, column 6"));
    assert_eq!(parse(b"\"\\q\"").err().as_deref(), Some("Invalid JSON: bad escape \\q at line 1, column 3"));
}

#[test]
fn iso_dates() {
    assert_eq!(iso_date("2024-02-29"), Some((45351.0, "yyyy-mm-dd")));
    assert_eq!(iso_date("2023-02-29"), None);
    assert_eq!(iso_date("2024-01-01T12:00"), Some((45292.5, "yyyy-mm-dd hh:mm:ss")));
    assert_eq!(iso_date("2024-01-01T12:00:00Z"), None);
}
