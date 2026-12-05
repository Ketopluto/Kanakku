// SPDX-License-Identifier: MIT OR Apache-2.0
//! Office Open XML (.xlsx/.xlsm/.xltx/.xltm) reader and writer with preservation of unknown parts (M4).
//!
//! Milestone 1 skeleton: this crate only identifies itself. Its behaviour arrives in the milestone listed in
//! `docs/plan/`; until then it exposes no functionality (no stubs that pretend to work).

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
