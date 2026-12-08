// SPDX-License-Identifier: MIT OR Apache-2.0
//! The app's own workbook document, `.osheet` (ADR-0004): the lossless interchange between the page's
//! workbook and the Rust file readers and writers.
//!
//! - [`book`]: a workbook as the document holds it; [`book::Book::emit`] writes what the page's
//!   `OX.Native.serializeBytes` writes, [`book::Book::parse`] reads it back.
//! - [`json`]: JSON with ordered keys, read and written with JavaScript's rules.
//! - [`text`]: JavaScript string helpers the readers share (the page's UTF-8 decoder, UTF-16 lengths).

// Ports of the page's readers and writers: short index names, long functions that follow the original line by
// line, exact float tests and integer casts are deliberate.
#![allow(
    clippy::many_single_char_names,
    clippy::too_many_lines,
    clippy::unreadable_literal,
    clippy::if_not_else,
    clippy::match_same_arms,
    clippy::format_push_string,
    clippy::float_cmp,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_precision_loss,
    clippy::cast_possible_wrap,
    clippy::similar_names
)]

pub mod book;
pub mod json;
pub mod text;

pub use book::{parse_payload, CellMap, Book, Cell, CellStyle, Computed, Key, Rect, Sheet, StyleId, Value, View};
pub use json::J;

/// The crate's version, as built.
#[must_use]
pub const fn version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}
