// SPDX-License-Identifier: MIT OR Apache-2.0
//! A1-style addresses: column names, cell addresses, ranges and sheet-name quoting (v0 `util.js`).

// Address parsing uses short names (b, i, l, r, c) as the v0 regexes' groups do.
#![allow(clippy::many_single_char_names)]

/// Rows in a sheet.
pub const MAX_ROWS: u32 = 1_048_576;
/// Columns in a sheet.
pub const MAX_COLS: u32 = 16_384;

/// 0-based column index -> letters (`0` -> `A`, `26` -> `AA`).
pub fn col_to_name(c: u32) -> String {
    let mut s = Vec::new();
    let mut c = u64::from(c) + 1;
    while c > 0 {
        let m = (c - 1) % 26;
        s.push(b'A' + u8::try_from(m).unwrap_or(0));
        c = (c - 1) / 26;
    }
    s.reverse();
    String::from_utf8(s).unwrap_or_default()
}

/// Letters -> 0-based column index; `None` for anything but ASCII letters.
pub fn name_to_col(name: &str) -> Option<u32> {
    if name.is_empty() {
        return None;
    }
    let mut c: u64 = 0;
    for b in name.bytes() {
        let u = b.to_ascii_uppercase();
        if !u.is_ascii_uppercase() {
            return None;
        }
        c = c * 26 + u64::from(u - b'A' + 1);
        if c > u64::from(u32::MAX) {
            return None;
        }
    }
    u32::try_from(c - 1).ok()
}

/// A rectangle of cells (0-based, inclusive).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
    /// Top row.
    pub r1: u32,
    /// Left column.
    pub c1: u32,
    /// Bottom row.
    pub r2: u32,
    /// Right column.
    pub c2: u32,
}

/// `A1` (optionally with `$`) -> (row, col), within the sheet limits (v0 `parseAddr`).
pub fn parse_addr(s: &str) -> Option<(u32, u32)> {
    let s = s.trim();
    let b = s.as_bytes();
    let mut i = usize::from(b.first() == Some(&b'$'));
    let l0 = i;
    while i < b.len() && b[i].is_ascii_alphabetic() {
        i += 1;
    }
    let letters = &s[l0..i];
    if letters.is_empty() || letters.len() > 3 {
        return None;
    }
    if i < b.len() && b[i] == b'$' {
        i += 1;
    }
    let d0 = i;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    let digits = &s[d0..i];
    if digits.is_empty() || digits.len() > 7 || i != b.len() {
        return None;
    }
    let c = name_to_col(letters)?;
    let r = digits.parse::<u32>().ok()?.checked_sub(1)?;
    (c < MAX_COLS && r < MAX_ROWS).then_some((r, c))
}

fn col_part(s: &str) -> Option<u32> {
    let t = s.strip_prefix('$').unwrap_or(s);
    if t.is_empty() || t.len() > 3 || !t.bytes().all(|b| b.is_ascii_alphabetic()) {
        return None;
    }
    name_to_col(t).filter(|&c| c < MAX_COLS)
}

fn row_part(s: &str) -> Option<u32> {
    let t = s.strip_prefix('$').unwrap_or(s);
    if t.is_empty() || t.len() > 7 || !t.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    t.parse::<u32>().ok()?.checked_sub(1).filter(|&r| r < MAX_ROWS)
}

/// `A1`, `A1:B2`, `A:C` or `1:3` -> the rectangle (v0 `parseRange`).
pub fn parse_range(s: &str) -> Option<Rect> {
    let s = s.trim();
    let parts: Vec<&str> = s.split(':').collect();
    match parts.as_slice() {
        [one] => parse_addr(one).map(|(r, c)| Rect { r1: r, c1: c, r2: r, c2: c }),
        [p, q] => {
            if let (Some(a), Some(b)) = (parse_addr(p), parse_addr(q)) {
                return Some(Rect { r1: a.0.min(b.0), c1: a.1.min(b.1), r2: a.0.max(b.0), c2: a.1.max(b.1) });
            }
            if let (Some(x), Some(y)) = (col_part(p), col_part(q)) {
                return Some(Rect { r1: 0, c1: x.min(y), r2: MAX_ROWS - 1, c2: x.max(y) });
            }
            if let (Some(x), Some(y)) = (row_part(p), row_part(q)) {
                return Some(Rect { r1: x.min(y), c1: 0, r2: x.max(y), c2: MAX_COLS - 1 });
            }
            None
        }
        _ => None,
    }
}

// v0 matches `[À-￿]` on UTF-16 code units, which includes both halves of characters above U+FFFF: so every
// character from U+00C0 up counts.
pub(crate) fn is_name_start(c: char) -> bool {
    c.is_ascii_alphabetic() || c == '_' || c >= '\u{C0}'
}

pub(crate) fn is_name_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '.' || c >= '\u{C0}'
}

/// A sheet name as written in a formula: bare when it can be, otherwise in single quotes (v0
/// `quoteSheetName`).
pub fn quote_sheet_name(name: &str) -> String {
    let mut cs = name.chars();
    let plain = cs.next().is_some_and(is_name_start) && cs.all(is_name_char);
    let looks_like_cell = {
        let b = name.as_bytes();
        let l = b.iter().take_while(|x| x.is_ascii_alphabetic()).count();
        (1..=3).contains(&l) && l < b.len() && b[l..].iter().all(u8::is_ascii_digit)
    };
    let up = name.to_ascii_uppercase();
    let r1c1 = {
        let b = up.as_bytes();
        let mut i = 0;
        let ok_r = b.first() == Some(&b'R');
        if ok_r {
            i = 1;
            while i < b.len() && b[i].is_ascii_digit() {
                i += 1;
            }
        }
        ok_r && b.get(i) == Some(&b'C') && b[i + 1..].iter().all(u8::is_ascii_digit)
    };
    if plain && !looks_like_cell && !r1c1 && up != "TRUE" && up != "FALSE" {
        name.to_string()
    } else {
        format!("'{}'", name.replace('\'', "''"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn columns_and_addresses() {
        assert_eq!(col_to_name(0), "A");
        assert_eq!(col_to_name(25), "Z");
        assert_eq!(col_to_name(26), "AA");
        assert_eq!(col_to_name(16_383), "XFD");
        assert_eq!(name_to_col("xfd"), Some(16_383));
        assert_eq!(parse_addr("$B$3"), Some((2, 1)));
        assert_eq!(parse_addr("XFE1"), None);
        assert_eq!(parse_addr("A0"), None);
        assert_eq!(parse_range("B2:A1"), Some(Rect { r1: 0, c1: 0, r2: 1, c2: 1 }));
        assert_eq!(parse_range("C:A").map(|r| (r.c1, r.c2, r.r2)), Some((0, 2, MAX_ROWS - 1)));
        assert_eq!(parse_range("3:1").map(|r| (r.r1, r.r2, r.c2)), Some((0, 2, MAX_COLS - 1)));
    }

    #[test]
    fn sheet_quoting() {
        assert_eq!(quote_sheet_name("Sheet1"), "Sheet1");
        assert_eq!(quote_sheet_name("My Sheet"), "'My Sheet'");
        assert_eq!(quote_sheet_name("A1"), "'A1'");
        assert_eq!(quote_sheet_name("R1C1"), "'R1C1'");
        assert_eq!(quote_sheet_name("true"), "'true'");
        assert_eq!(quote_sheet_name("it's"), "'it''s'");
        assert_eq!(quote_sheet_name("Données"), "Données");
    }
}
