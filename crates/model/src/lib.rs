// SPDX-License-Identifier: MIT OR Apache-2.0
//! Workbook data model: sheets, column-chunked cells, styles, names, tables, row/column metadata (M2).
//!
//! Available now: [`colstore`], the on-disk column store for data tables, brought forward from M2 for fast
//! CSV opening in the desktop app. The rest of the model arrives in M2.

pub mod book;
pub mod colcalc;
pub mod coledit;
pub mod colreplace;
pub mod colshape;
pub mod colstore;
pub mod colview;
pub mod fill;
pub mod style;

/// The crate's version, as built.
#[must_use]
pub const fn version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

#[cfg(test)]
mod tests {
    #[test]
    fn reports_its_version() {
        assert_eq!(super::version(), env!("CARGO_PKG_VERSION"));
    }
}
