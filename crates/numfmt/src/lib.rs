// SPDX-License-Identifier: MIT OR Apache-2.0
//! Number formats.
//!
//! - [`input`]: what typed or imported text becomes (number, date, boolean, error or text). Needed in M1 by
//!   the native CSV importer; a port of the v0 rules so both importers agree.
//! - [`dates`]: the 1900 date system.
//! - [`jsnum`]: number-to-text with ECMAScript rounding, and the v0 General display.
//!
//! The format-code parser and renderer arrive in M5.

pub mod dates;
pub mod format;
pub mod input;
pub mod jsnum;

pub use input::{parse_input, Input};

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
