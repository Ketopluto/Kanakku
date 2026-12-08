// SPDX-License-Identifier: MIT OR Apache-2.0
//! Table styles (v0 `js/core/tables.js`, "table styles"): Excel's built-in style names parsed into a spec,
//! and the style patch each cell of a table shows. Converting a table to a range bakes these into the cells.

// v0's short names (r, c, t, g, ...) are kept so the port reads side by side with tables.js
#![allow(clippy::many_single_char_names)]
// colour channels are 0..=255; a cell's role is v0's set of flags
#![allow(clippy::cast_possible_truncation, clippy::struct_excessive_bools)]

use std::collections::BTreeMap;

use serde_json::{json, Value as Json};

use super::tables::Table;
use super::Book;

const ACCENTS: [&str; 7] = ["#000000", "#4472C4", "#ED7D31", "#A5A5A5", "#FFC000", "#5B9BD5", "#70AD47"];
const WHITE: &str = "#FFFFFF";

fn rgb(hex: &str) -> (f64, f64, f64) {
    let n = u32::from_str_radix(hex.trim_start_matches('#'), 16).unwrap_or(0);
    (f64::from((n >> 16) & 255), f64::from((n >> 8) & 255), f64::from(n & 255))
}

/// A tint (t > 0) or shade (t < 0) of a colour (v0 `mix`).
fn mix(hex: &str, t: f64) -> String {
    let (r, g, b) = rgb(hex);
    let ch = |x: f64| {
        let y = if t >= 0.0 { x + (255.0 - x) * t } else { x * (1.0 + t) };
        // v0 Math.round: half up
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)] // clamped to 0..=255
        let v = (y + 0.5).floor().clamp(0.0, 255.0) as u32;
        v
    };
    format!("#{:02X}{:02X}{:02X}", ch(r), ch(g), ch(b))
}

fn lum(hex: &str) -> f64 {
    let (r, g, b) = rgb(hex);
    let f = |x: f64| {
        let x = x / 255.0;
        if x <= 0.039_28 {
            x / 12.92
        } else {
            ((x + 0.055) / 1.055).powf(2.4)
        }
    };
    0.0722f64.mul_add(f(b), 0.2126f64.mul_add(f(r), 0.7152 * f(g)))
}

/// Black or white, whichever reads better on `fill` (v0 `textOn`).
fn on_fill(fill: &str) -> &'static str {
    let l = lum(fill);
    if 1.05 / (l + 0.05) >= ((l + 0.05) / 0.05) * 0.9 {
        WHITE
    } else {
        "#000000"
    }
}

/// A parsed style name.
struct Spec {
    pat: &'static str,
    accent: &'static str,
    t80: String,
    t60: String,
    t40: String,
    s25: String,
    s50: String,
    body: String,
}

fn spec(name: &str) -> Option<Spec> {
    if name.is_empty() || name == "None" {
        return None;
    }
    let lower = name.to_lowercase();
    let parsed = lower.strip_prefix("tablestyle").and_then(|rest| {
        let fam = ["light", "medium", "dark"].into_iter().find(|f| rest.starts_with(f))?;
        let digits = &rest[fam.len()..];
        (!digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())).then(|| (fam, digits.parse::<usize>().ok()))
    });
    let (fam, n) = match parsed {
        Some((fam, Some(n))) => (fam, n),
        _ => ("medium", 2),
    };
    let (pat, ai) = match fam {
        "light" => (
            if n <= 7 {
                "L1"
            } else if n <= 14 {
                "L2"
            } else {
                "L3"
            },
            (n + 6) % 7,
        ),
        "medium" => (
            if n <= 7 {
                "M1"
            } else if n <= 14 {
                "M2"
            } else if n <= 21 {
                "M3"
            } else {
                "M4"
            },
            (n + 6) % 7,
        ),
        _ => {
            if n <= 7 {
                ("D1", (n + 6) % 7)
            } else {
                ("D2", [0, 1, 3, 5][(n - 8) % 4])
            }
        }
    };
    // v0 (n - 1) % 7 for n >= 1; n = 0 gives -1 there (no accent): treated as the first
    let ai = if n == 0 && fam != "dark" { 0 } else { ai };
    let a = ACCENTS[ai];
    let neutral = ai == 0;
    let pick = |grey: &str, t: f64| if neutral { grey.to_string() } else { mix(a, t) };
    Some(Spec {
        pat,
        accent: a,
        t80: pick("#D9D9D9", 0.8),
        t60: pick("#BFBFBF", 0.6),
        t40: pick("#A6A6A6", 0.4),
        s25: pick("#595959", -0.25),
        s50: pick("#262626", -0.5),
        body: if neutral { "#737373".into() } else { a.to_string() },
    })
}

/// Where a cell sits in its table.
#[derive(Default)]
struct Role {
    k: char,
    sr: bool,
    sc: bool,
    fc: bool,
    lc: bool,
    top: bool,
    bottom: bool,
    left: bool,
    right: bool,
}

fn line(s: &str, c: &str) -> Json {
    json!({ "s": s, "c": c })
}

/// The style patch of a role (v0 `rolePatch`).
#[allow(clippy::too_many_lines)] // one arm per pattern, as v0
fn role_patch(s: &Spec, role: &Role) -> BTreeMap<String, Json> {
    let mut p: BTreeMap<String, Json> = BTreeMap::new();
    let a = s.accent;
    let k = role.k;
    let thin = |c: &str| line("thin", c);
    let fill_with = |p: &mut BTreeMap<String, Json>, fill: &str, bold: bool| {
        p.insert("fill".into(), json!(fill));
        p.insert("color".into(), json!(on_fill(fill)));
        if bold {
            p.insert("b".into(), json!(true));
        }
    };
    let outline = |p: &mut BTreeMap<String, Json>, c: &str| {
        if role.top {
            p.insert("bt".into(), thin(c));
        }
        if role.bottom {
            p.insert("bb".into(), thin(c));
        }
        if role.left {
            p.insert("bl".into(), thin(c));
        }
        if role.right {
            p.insert("br".into(), thin(c));
        }
    };
    let grid = |p: &mut BTreeMap<String, Json>, c: &str| {
        for e in ["bt", "bb", "bl", "br"] {
            p.insert(e.into(), thin(c));
        }
    };
    let set = |p: &mut BTreeMap<String, Json>, key: &str, v: Json| {
        p.insert(key.into(), v);
    };
    let stripe = role.sr || role.sc;
    match s.pat {
        "L1" => {
            if k == 'h' {
                set(&mut p, "b", json!(true));
                set(&mut p, "bb", thin(a));
            } else if k == 't' {
                set(&mut p, "b", json!(true));
                set(&mut p, "bt", line("double", a));
            } else if stripe {
                set(&mut p, "fill", json!(s.t80));
            }
            if role.top && !p.contains_key("bt") {
                set(&mut p, "bt", thin(a));
            }
            if role.bottom {
                set(&mut p, "bb", thin(a));
            }
        }
        "L2" => {
            if k == 'h' {
                fill_with(&mut p, a, true);
            } else if k == 't' {
                set(&mut p, "b", json!(true));
                set(&mut p, "bt", line("double", a));
            } else if role.sr {
                set(&mut p, "bt", thin(a));
                set(&mut p, "bb", thin(a));
            } else if role.sc {
                set(&mut p, "bl", thin(a));
                set(&mut p, "br", thin(a));
            }
            outline(&mut p, a);
        }
        "L3" => {
            grid(&mut p, &s.t40);
            if k == 'h' {
                set(&mut p, "b", json!(true));
                set(&mut p, "bb", thin(a));
            } else if k == 't' {
                set(&mut p, "b", json!(true));
                set(&mut p, "bt", line("double", a));
            } else if stripe {
                set(&mut p, "fill", json!(s.t80));
            }
            outline(&mut p, a);
        }
        "M1" => {
            if k == 'h' {
                fill_with(&mut p, a, true);
            } else if k == 't' {
                set(&mut p, "b", json!(true));
                set(&mut p, "bt", line("double", a));
            } else {
                if stripe {
                    set(&mut p, "fill", json!(s.t80));
                }
                set(&mut p, "bt", thin(&s.t40));
                set(&mut p, "bb", thin(&s.t40));
            }
            if role.top && k != 'h' {
                set(&mut p, "bt", thin(&s.t40));
            }
            if role.bottom && k != 't' {
                set(&mut p, "bb", thin(&s.t40));
            }
        }
        "M2" => {
            if k == 'h' {
                fill_with(&mut p, a, true);
                set(&mut p, "bb", line("medium", WHITE));
            } else if k == 't' {
                fill_with(&mut p, a, true);
                set(&mut p, "bt", line("medium", WHITE));
            } else {
                if role.fc || role.lc {
                    fill_with(&mut p, a, true);
                } else {
                    set(&mut p, "fill", json!(if stripe { &s.t60 } else { &s.t80 }));
                    set(&mut p, "color", json!("#000000"));
                }
                grid(&mut p, WHITE);
            }
        }
        "M3" => {
            grid(&mut p, &s.t40);
            if k == 'h' {
                fill_with(&mut p, &s.s25, true);
            } else if k == 't' {
                set(&mut p, "b", json!(true));
                set(&mut p, "bt", line("double", a));
            } else if stripe {
                set(&mut p, "fill", json!(s.t80));
            }
        }
        "M4" => {
            grid(&mut p, &s.t40);
            if k == 'h' {
                set(&mut p, "b", json!(true));
                set(&mut p, "fill", json!(s.t60));
                set(&mut p, "color", json!("#000000"));
            } else if k == 't' {
                set(&mut p, "b", json!(true));
                set(&mut p, "fill", json!(s.t80));
                set(&mut p, "bt", line("double", a));
            } else {
                set(&mut p, "fill", json!(if stripe { &s.t60 } else { &s.t80 }));
                set(&mut p, "color", json!("#000000"));
            }
        }
        "D1" => {
            if k == 'h' {
                fill_with(&mut p, if a == "#000000" { "#000000" } else { &s.s50 }, true);
                set(&mut p, "bb", line("medium", WHITE));
            } else if k == 't' {
                fill_with(&mut p, if a == "#000000" { "#262626" } else { &s.s50 }, true);
                set(&mut p, "bt", line("double", WHITE));
            } else if role.fc || role.lc {
                fill_with(&mut p, &s.s25, true);
            } else {
                fill_with(&mut p, if stripe { &s.s25 } else { &s.body }, false);
            }
        }
        _ => {
            if k == 'h' {
                fill_with(&mut p, "#000000", true);
            } else if k == 't' {
                set(&mut p, "b", json!(true));
                set(&mut p, "fill", json!(s.t80));
                set(&mut p, "color", json!("#000000"));
                set(&mut p, "bt", line("double", "#000000"));
            } else {
                set(&mut p, "fill", json!(if stripe { &s.t60 } else { &s.t80 }));
                set(&mut p, "color", json!("#000000"));
            }
        }
    }
    if (role.fc || role.lc) && k != 'h' {
        p.insert("b".into(), json!(true));
    }
    p
}

impl Book {
    /// The style patch the table style gives (r, c) of table `t` on `sheet` (v0 `Tables.cellStyle`); banding
    /// follows the rows a filter leaves visible.
    pub(crate) fn table_cell_style(&self, sheet: usize, t: &Table, r: u32, c: u32) -> Option<BTreeMap<String, Json>> {
        let s = spec(&t.style)?;
        let (r1, c1, r2, c2) = t.rect;
        let (d1, d2) = t.data_rows();
        let k = if t.header_row && r == r1 {
            'h'
        } else if t.totals_row && r == r2 {
            't'
        } else {
            'd'
        };
        let mut role = Role { k, top: r == r1, bottom: r == r2, left: c == c1, right: c == c2, ..Role::default() };
        if k == 'd' {
            if t.banded_rows {
                let fh = &self.sheets[sheet].filtered_rows;
                let band = if fh.is_empty() { r - d1 } else { (d1..r.min(d2 + 1)).filter(|x| !fh.contains(x)).count() as u32 };
                role.sr = band % 2 == 0;
            }
            if t.banded_cols {
                role.sc = (c - c1) % 2 == 0;
            }
        }
        if t.first_col && c == c1 {
            role.fc = true;
        }
        if t.last_col && c == c2 {
            role.lc = true;
        }
        let p = role_patch(&s, &role);
        (!p.is_empty()).then_some(p)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tints_and_text_colour() {
        assert_eq!(mix("#4472C4", 0.8), "#DAE3F3");
        assert_eq!(mix("#4472C4", -0.25), "#335693", "as v0 rounds");
        assert_eq!(on_fill("#4472C4"), WHITE);
        assert_eq!(on_fill("#DAE3F3"), "#000000");
        let s = spec("TableStyleMedium2").expect("spec");
        assert_eq!((s.pat, s.accent), ("M1", "#4472C4"));
        assert!(spec("None").is_none());
        assert_eq!(spec("Whatever").expect("default").pat, "M1");
    }
}
