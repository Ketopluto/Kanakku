// SPDX-License-Identifier: MIT OR Apache-2.0
//! OpenDocument spreadsheet (.ods) reader and writer: the v0 page's `OX.ODS` (legacy/js/io/ods.js) in Rust,
//! with the same results. The reader gives the workbook as the `.osheet` document the page opens
//! (`OX.Native.serialize(OX.ODS.read(bytes))`) and the import notes.
#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_precision_loss,
    clippy::float_cmp,
    clippy::too_many_lines,
    clippy::missing_panics_doc,
    clippy::many_single_char_names,
    clippy::items_after_statements
)]

pub mod js;
pub mod read;
pub mod write;
pub mod xml;

/// The crate's version, as built.
#[must_use]
pub const fn version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

/// Opens an .ods package: the `.osheet` document and the import notes.
///
/// # Errors
/// The messages the page shows for a file it can't read.
pub fn open(bytes: &[u8]) -> Result<(Vec<u8>, Vec<String>), String> {
    let (book, notes) = read::read(bytes)?;
    Ok((book.emit(), notes))
}

#[cfg(test)]
mod tests {
    #[test]
    fn reports_its_version() {
        assert_eq!(super::version(), env!("CARGO_PKG_VERSION"));
    }

    #[test]
    fn open_formula_to_ours() {
        use super::read::from_open_formula as f;
        assert_eq!(f("of:=SUM([.A1:.B2];2)").as_deref(), Ok("SUM(A1:B2,2)"));
        assert_eq!(f("of:=['My Sheet'.$A$1]*2").as_deref(), Ok("'My Sheet'!$A$1*2"));
        assert_eq!(f("of:=COM.MICROSOFT.CONCAT(\"a\";\"b\")").as_deref(), Ok("CONCAT(\"a\",\"b\")"));
        assert_eq!(f("of:={1;2|3;4}").as_deref(), Ok("{1,2;3,4}"));
        assert!(f("of:=[.A1]~[.B1]").is_err());
        assert!(f("xx:=1").is_err());
    }
}
