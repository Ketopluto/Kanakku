// SPDX-License-Identifier: MIT OR Apache-2.0
//! Data tools engines, ported exactly from the v0 JavaScript (`legacy/js/core/pivot.js`,
//! `legacy/js/core/flashfill.js`): PivotTables, Flash Fill, Advanced Filter criteria, cleanup transforms
//! and split-column parsing. Pure functions over plain data; the page reads the sheet, calls these through
//! the desktop backend (`apps/desktop/src-tauri/src/datatools.rs`) and writes the results.
//!
//! Parity with the JavaScript is checked by `legacy/tests/tools/datatools_diff.js`, which runs both engines
//! on the same inputs (every unit-test case and thousands of random sources and configurations).

pub mod api;
pub mod flashfill;
pub mod js;
pub mod pivot;
pub mod tools;
