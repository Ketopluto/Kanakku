// SPDX-License-Identifier: MIT OR Apache-2.0
//! Formula language: tokenizer, parser, printer and reference arithmetic.
//!
//! - [`parse`] reads formula text into a [`Node`] tree; [`Node`]'s `Display` writes it back.
//! - [`refs`]: A1 addresses, column names, sheet-name quoting.
//! - [`adjust`]: rewriting references when rows or columns are inserted or deleted, cells move, or sheets
//!   are renamed or deleted.
//!
//! A port of the v0 parser (legacy/js/core/parser.js), checked against it on generated formulas
//! (`examples/parse_lines.rs`). The evaluator is in the `calc` crate.

pub mod adjust;
pub mod parse;
pub mod refs;

pub use parse::{parse, Node, ParseError, Ref, RefKind, StructRef};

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
