// SPDX-License-Identifier: MIT OR Apache-2.0
//! Formula evaluation: values, Excel's coercion rules, the evaluator and the function library.
//!
//! A port of the v0 engine (legacy/js/core/engine.js and functions/*.js), function by function, checked
//! against it on generated formulas (`examples/eval_lines.rs`, tests/differential). Cell values come from a
//! [`Host`], so the same evaluator serves workbooks, data-table calculated columns and tests.

pub mod eval;
pub mod fns;
pub mod value;

pub use eval::{evaluate, CellStyle, Ctx, Host};
pub use fns::cell_format_code;
pub use value::{ErrCode, Matrix, RefV, Value};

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
