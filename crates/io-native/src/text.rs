// SPDX-License-Identifier: MIT OR Apache-2.0
//! JavaScript string semantics the readers need: the page's UTF-8 decoder (`OX.Utf8.decode`), lengths and
//! slices in UTF-16 code units, and ECMAScript whitespace.
//!
//! A JavaScript string can hold an unpaired surrogate (the page's decoder makes one from the bytes
//! `ED A0 80`, an XML reference `&#xD800;` or a JSON escape `\uD800`); a Rust string can't, so those become
//! U+FFFD here. That is the one difference from the page, and only for malformed input.

pub use numfmt::input::{is_js_space, js_trim};

/// `OX.Utf8.decode(bytes, start, end)`: a byte-order mark is skipped only at offset 0; each byte that doesn't
/// start a valid sequence becomes one U+FFFD (overlong and out-of-range sequences become one U+FFFD for the
/// whole sequence).
pub fn decode_utf8(bytes: &[u8], start: usize, end: usize) -> String {
    let end = end.min(bytes.len());
    let mut i = start.min(end);
    if i == 0 && end >= 3 && bytes.starts_with(b"\xEF\xBB\xBF") {
        i = 3;
    }
    if let Ok(s) = std::str::from_utf8(&bytes[i..end]) {
        return s.to_string();
    }
    let b = bytes;
    let cont = |k: usize| b[k] & 0xC0 == 0x80;
    let mut out = String::with_capacity(end - i);
    while i < end {
        let x = b[i];
        let c: u32;
        if x < 0x80 {
            c = u32::from(x);
            i += 1;
        } else if (0xC2..0xE0).contains(&x) && i + 1 < end && cont(i + 1) {
            c = (u32::from(x & 31) << 6) | u32::from(b[i + 1] & 63);
            i += 2;
        } else if (0xE0..0xF0).contains(&x) && i + 2 < end && cont(i + 1) && cont(i + 2) {
            let v = (u32::from(x & 15) << 12) | (u32::from(b[i + 1] & 63) << 6) | u32::from(b[i + 2] & 63);
            c = if v < 0x800 { 0xFFFD } else { v };
            i += 3;
        } else if (0xF0..0xF5).contains(&x) && i + 3 < end && cont(i + 1) && cont(i + 2) && cont(i + 3) {
            let v = (u32::from(x & 7) << 18)
                | (u32::from(b[i + 1] & 63) << 12)
                | (u32::from(b[i + 2] & 63) << 6)
                | u32::from(b[i + 3] & 63);
            c = if !(0x10000..=0x10FFFF).contains(&v) { 0xFFFD } else { v };
            i += 4;
        } else {
            c = 0xFFFD;
            i += 1;
        }
        out.push(char::from_u32(c).unwrap_or('\u{FFFD}'));
    }
    out
}

/// `s.length`: UTF-16 code units.
pub fn utf16_len(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

/// The byte offset of UTF-16 offset `u` in `s` (clamped to the end; inside a surrogate pair, the pair's
/// start).
pub fn byte_at_utf16(s: &str, u: usize) -> usize {
    let mut n = 0;
    for (b, c) in s.char_indices() {
        if n >= u {
            return b;
        }
        n += c.len_utf16();
        if n > u {
            return b;
        }
    }
    s.len()
}

/// `s.slice(0, u)` in UTF-16 code units (a pair cut in half is dropped).
pub fn prefix_utf16(s: &str, u: usize) -> &str {
    &s[..byte_at_utf16(s, u)]
}

/// `sheetNameFrom(fileName)` (import.js): the file name without its extension, at most 31 UTF-16 units,
/// with the characters a sheet name can't hold replaced by `_`; `Sheet1` when nothing is left.
pub fn sheet_name_from(name: &str) -> String {
    let base = match name.rfind('.') {
        Some(i) if i + 1 < name.len() => &name[..i],
        _ => name,
    };
    let s: String = prefix_utf16(base, 31)
        .chars()
        .map(|c| if matches!(c, '\\' | '/' | '?' | '*' | '[' | ']' | ':') { '_' } else { c })
        .collect();
    if s.is_empty() {
        "Sheet1".into()
    } else {
        s
    }
}

/// ECMAScript `\s`.
pub fn is_js_ws(c: char) -> bool {
    is_js_space(c)
}

/// `/^\s*$/.test(s)`.
pub fn is_blank(s: &str) -> bool {
    s.chars().all(is_js_space)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_like_the_page() {
        assert_eq!(decode_utf8(b"\xEF\xBB\xBFab", 0, 5), "ab");
        assert_eq!(decode_utf8(b"a\xEF\xBB\xBFb", 1, 5), "\u{FEFF}b");
        assert_eq!(decode_utf8(b"a\xFFb", 0, 3), "a\u{FFFD}b");
        // an overlong 3-byte sequence is one replacement character
        assert_eq!(decode_utf8(b"\xE0\x80\x80x", 0, 4), "\u{FFFD}x");
        // a sequence cut short: each byte is replaced
        assert_eq!(decode_utf8(b"\xE2\x82", 0, 2), "\u{FFFD}\u{FFFD}");
        assert_eq!(decode_utf8("é".as_bytes(), 0, 2), "é");
    }

    #[test]
    fn utf16_offsets() {
        assert_eq!(utf16_len("a😀b"), 4);
        assert_eq!(prefix_utf16("a😀b", 3), "a😀");
        assert_eq!(prefix_utf16("a😀b", 2), "a");
        assert_eq!(prefix_utf16("ab", 10), "ab");
    }
}
