// SPDX-License-Identifier: MIT OR Apache-2.0
//! v0 CSV/TSV export (`OX.CSV.sheetToRows` + `OX.CSV.toBytes`, legacy/js/io/csv.js): a sheet as the text it
//! shows (numbers in their number formats), quoted as RFC 4180 asks, CRLF line ends, UTF-8 with a BOM.

use io_native::book::{Value, View};
use numfmt::format::{format, FmtValue};

/// `fieldText(v)` for values that aren't numbers shown in a format.
fn field_text(v: &Value) -> String {
    match v {
        Value::Num(x) => formula::parse::num_to_string(*x),
        Value::Str(s) => s.clone(),
        Value::Bool(b) => if *b { "TRUE" } else { "FALSE" }.into(),
        Value::Err(e) => e.clone(),
    }
}

/// `sheetToRows(sheet, {raw})`: every row and column up to the used extent, as text. Large sheets are formatted
/// on several threads (rows are independent).
pub fn sheet_to_rows(view: &View<'_>, raw: bool) -> Vec<Vec<String>> {
    let (r2, c2) = view.used_extent();
    let n = usize::try_from(r2 + 1).unwrap_or(0);
    let width = usize::try_from(c2 + 1).unwrap_or(0);
    let row_of = |r: usize| -> Vec<String> {
        let mut row = Vec::with_capacity(width);
        for c in 0..width {
            let (r, c) = (u32::try_from(r).unwrap_or(0), u32::try_from(c).unwrap_or(0));
            let text = match view.value(r, c) {
                None => String::new(),
                Some(Value::Num(x)) if !raw => match view.book.nf(view.style_at(r, c)) {
                    Some(nf) if !nf.is_empty() => format(FmtValue::Num(*x), nf).text,
                    _ => numfmt::jsnum::format_general(*x),
                },
                Some(v) => field_text(v),
            };
            row.push(text);
        }
        row
    };
    let threads = std::thread::available_parallelism().map_or(1, std::num::NonZero::get).min(8);
    if threads < 2 || n.saturating_mul(width) < 100_000 {
        return (0..n).map(row_of).collect();
    }
    let per = n.div_ceil(threads);
    std::thread::scope(|sc| {
        let parts: Vec<_> = (0..threads)
            .map(|t| {
                let row_of = &row_of;
                sc.spawn(move || (t * per..((t + 1) * per).min(n)).map(row_of).collect::<Vec<_>>())
            })
            .collect();
        let mut rows = Vec::with_capacity(n);
        for p in parts {
            rows.extend(p.join().unwrap_or_else(|e| std::panic::resume_unwind(e)));
        }
        rows
    })
}

fn push_field(out: &mut Vec<u8>, s: &str, delim: &str) {
    if s.contains(delim) || s.contains(['"', '\n', '\r']) {
        out.push(b'"');
        out.extend_from_slice(s.replace('"', "\"\"").as_bytes());
        out.push(b'"');
    } else {
        out.extend_from_slice(s.as_bytes());
    }
}

/// `toBytes(rows, delimiter, {bom})`.
pub fn to_bytes(rows: &[Vec<String>], delim: &str, bom: bool) -> Vec<u8> {
    let delim = if delim.is_empty() { "," } else { delim };
    let mut out = Vec::with_capacity(rows.iter().map(|r| r.iter().map(String::len).sum::<usize>() + r.len() + 2).sum::<usize>() + 3);
    if bom {
        out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
    }
    for row in rows {
        for (j, f) in row.iter().enumerate() {
            if j > 0 {
                out.extend_from_slice(delim.as_bytes());
            }
            push_field(&mut out, f, delim);
        }
        out.extend_from_slice(b"\r\n");
    }
    out
}
