// SPDX-License-Identifier: MIT OR Apache-2.0
//! Fill series (the fill handle, Ctrl+D, Ctrl+R): what a run of source cells continues into (v0
//! `seriesGenerator`). Numbers continue their least-squares trend, a single date counts days, dates a whole
//! number of months apart count months, month and day names and quarters continue their list, and text
//! ending in a number counts on. Anything else is copied.
use std::sync::Arc;

use calc::Value;
use numfmt::dates::{date_to_serial, days_in_month};
use numfmt::format::{is_date_code, serial_to_date};
use numfmt::jsnum::{js_string, round15};

use crate::book::{Cell, Content};
use crate::style::Style;

const MONTHS: [&str; 12] = [
    "january",
    "february",
    "march",
    "april",
    "may",
    "june",
    "july",
    "august",
    "september",
    "october",
    "november",
    "december",
];
const DAYS: [&str; 7] = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

/// The lists a word can continue (v0 `listSeries`, tried in this order).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum List {
    Months,
    MonthsShort,
    Days,
    DaysShort,
    Quarters,
}

impl List {
    const fn len(self) -> usize {
        match self {
            Self::Months | Self::MonthsShort => 12,
            Self::Days | Self::DaysShort => 7,
            Self::Quarters => 4,
        }
    }

    fn word(self, i: usize) -> String {
        match self {
            Self::Months => MONTHS[i].to_string(),
            Self::MonthsShort => MONTHS[i][..3].to_string(),
            Self::Days => DAYS[i].to_string(),
            Self::DaysShort => DAYS[i][..3].to_string(),
            Self::Quarters => format!("q{}", i + 1),
        }
    }

    /// The list a word belongs to and its place in it.
    fn find(s: &str) -> Option<(Self, usize)> {
        let l = s.to_lowercase();
        if let Some(i) = MONTHS.iter().position(|m| *m == l) {
            return Some((Self::Months, i));
        }
        if let Some(i) = MONTHS.iter().position(|m| m[..3] == l) {
            return Some((Self::MonthsShort, i));
        }
        if let Some(i) = DAYS.iter().position(|d| *d == l) {
            return Some((Self::Days, i));
        }
        if let Some(i) = DAYS.iter().position(|d| d[..3] == l) {
            return Some((Self::DaysShort, i));
        }
        match s.as_bytes() {
            [b'q' | b'Q', d @ b'1'..=b'4'] => Some((Self::Quarters, usize::from(d - b'1'))),
            _ => None,
        }
    }
}

/// `word` cased like `sample` (v0 `matchCase`): all capitals, a capital first letter, or as listed.
fn match_case(sample: &str, word: &str) -> String {
    if sample == sample.to_uppercase() {
        return word.to_uppercase();
    }
    let first: String = sample.chars().take(1).collect();
    if first == first.to_uppercase() {
        let mut w = word.chars();
        return w.next().map_or_else(String::new, |c| c.to_uppercase().chain(w).collect());
    }
    word.to_string()
}

/// Text ending in digits: the text before them, their value and how many there are (v0 `/^(.*?)(\d+)$/`,
/// whose `.` stops at line breaks).
fn numbered(s: &str) -> Option<(&str, &str)> {
    let digits = s.len() - s.trim_end_matches(|c: char| c.is_ascii_digit()).len();
    if digits == 0 {
        return None;
    }
    let (prefix, tail) = s.split_at(s.len() - digits);
    if prefix.contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
        return None;
    }
    Some((prefix, tail))
}

/// A series continuing some source cells.
pub struct Series(Kind);

enum Kind {
    /// A single date, counting days.
    Days { start: f64, style: Option<Arc<Style>> },
    /// Dates on the same day of the month, `step` months apart.
    Months { y: i64, m: i64, d: u32, step: i64, n: i64, style: Option<Arc<Style>> },
    /// Numbers continuing their trend; each takes the style of the source cell it lines up with.
    Trend { icpt: f64, slope: f64, styles: Vec<Option<Arc<Style>>> },
    /// Month or day names or quarters.
    Words { list: List, start: usize, step: usize, n: i64, sample: String, style: Option<Arc<Style>> },
    /// Text ending in a number.
    Numbered { prefix: String, start: f64, step: f64, width: usize, zeros: bool, n: i64, style: Option<Arc<Style>> },
}

impl Series {
    /// The series for a run of source cells (in fill order), or `None` to copy them.
    pub fn new(cells: &[Option<Cell>], copy_only: bool) -> Option<Self> {
        Kind::new(cells, copy_only).map(Self)
    }

    /// The `k`-th filled cell's value and style: k = 0, 1, … after the source, -1, -2, … before it.
    pub fn at(&self, k: i64) -> (Value, Option<Arc<Style>>) {
        self.0.at(k)
    }
}

impl Kind {
    fn new(cells: &[Option<Cell>], copy_only: bool) -> Option<Self> {
        if copy_only || cells.is_empty() {
            return None;
        }
        let n = cells.len();
        let style = |i: usize| cells[i].as_ref().and_then(|c| c.style.clone());
        let nums: Option<Vec<f64>> = cells
            .iter()
            .map(|c| match c.as_ref().map(|c| &c.content) {
                Some(Content::Value(Value::Num(x))) => Some(*x),
                _ => None,
            })
            .collect();
        if let Some(vals) = nums {
            let is_date =
                cells[0].as_ref().and_then(|c| c.style.as_ref()).and_then(|s| s.nf()).is_some_and(is_date_code);
            if n == 1 {
                return is_date.then(|| Self::Days { start: vals[0], style: style(0) });
            }
            if is_date {
                if let Some(s) = Self::months(&vals, style(n - 1)) {
                    return Some(s);
                }
            }
            // least-squares line through (i, value)
            let (mut sx, mut sy, mut sxx, mut sxy) = (0.0, 0.0, 0.0, 0.0);
            for (i, v) in vals.iter().enumerate() {
                let x = idx(i);
                sx += x;
                sy += v;
                sxx += x * x;
                sxy += x * v;
            }
            let nf = idx(n);
            let slope = (nf * sxy - sx * sy) / (nf * sxx - sx * sx);
            let icpt = (sy - slope * sx) / nf;
            return Some(Self::Trend { icpt, slope, styles: (0..n).map(style).collect() });
        }
        let texts: Option<Vec<&str>> = cells
            .iter()
            .map(|c| match c.as_ref().map(|c| &c.content) {
                Some(Content::Value(Value::Text(t))) => Some(&**t),
                _ => None,
            })
            .collect();
        let texts = texts?;
        let n64 = i64::try_from(n).unwrap_or(i64::MAX);
        let words: Option<Vec<(List, usize)>> = texts.iter().map(|t| List::find(t)).collect();
        if let Some(words) = words {
            let (list, start) = words[0];
            if words.iter().all(|w| w.0 == list) {
                let len = list.len();
                let step = if n >= 2 { (words[1].1 + len - start) % len } else { 1 };
                let step = if step == 0 { 1 } else { step };
                return Some(Self::Words { list, start, step, n: n64, sample: texts[0].to_string(), style: style(0) });
            }
        }
        // each cell a list word or numbered text; the numbered branch needs them all numbered alike
        if !texts.iter().all(|t| List::find(t).is_some() || numbered(t).is_some()) {
            return None;
        }
        let parts: Option<Vec<(&str, &str)>> =
            texts.iter().map(|t| if List::find(t).is_some() { None } else { numbered(t) }).collect();
        let parts = parts?;
        let prefix = parts[0].0;
        if !parts.iter().all(|p| p.0 == prefix) {
            return None;
        }
        let value = |d: &str| d.parse::<f64>().unwrap_or(f64::NAN);
        let start = value(parts[0].1);
        Some(Self::Numbered {
            prefix: prefix.to_string(),
            start,
            step: if n >= 2 { value(parts[1].1) - start } else { 1.0 },
            width: parts[0].1.len(),
            zeros: parts[0].1.starts_with('0'),
            n: n64,
            style: style(0),
        })
    }

    /// Whole dates on the same day of the month, a steady number of months apart.
    fn months(vals: &[f64], style: Option<Arc<Style>>) -> Option<Self> {
        let whole = |x: f64| x.is_finite() && x.fract() == 0.0;
        let d0 = serial_to_date(vals[0])?;
        let d1 = serial_to_date(vals[1])?;
        if d0.d != d1.d || (d0.m == d1.m && d0.y == d1.y) || !whole(vals[0]) || !whole(vals[1]) {
            return None;
        }
        let ym = |y: i64, m: u32| y * 12 + i64::from(m);
        let step = ym(d1.y, d1.m) - ym(d0.y, d0.m);
        for (i, v) in vals.iter().enumerate().skip(2) {
            let di = serial_to_date(*v)?;
            if di.d != d0.d || ym(di.y, di.m) - ym(d0.y, d0.m) != step * i64::try_from(i).ok()? {
                return None;
            }
        }
        let n = i64::try_from(vals.len()).ok()?;
        Some(Self::Months { y: d0.y, m: i64::from(d0.m), d: d0.d, step, n, style })
    }

    fn at(&self, k: i64) -> (Value, Option<Arc<Style>>) {
        let pos = |n: i64| if k >= 0 { n + k } else { k };
        match self {
            Self::Days { start, style } => (Value::Num(start + int(if k >= 0 { k + 1 } else { k })), style.clone()),
            Self::Months { y, m, d, step, n, style } => {
                let tm = m - 1 + step * pos(*n);
                let (yy, mm) = (y + tm.div_euclid(12), tm.rem_euclid(12) + 1);
                let (yy, mm) = (i32::try_from(yy).unwrap_or(i32::MAX), u32::try_from(mm).unwrap_or(1));
                let day = (*d).min(days_in_month(yy, mm));
                (Value::Num(date_to_serial(yy, mm, day)), style.clone())
            }
            Self::Trend { icpt, slope, styles } => {
                let n = i64::try_from(styles.len()).unwrap_or(1);
                let i = usize::try_from(k.rem_euclid(n)).unwrap_or(0);
                (Value::Num(round15(icpt + slope * int(pos(n)))), styles[i].clone())
            }
            Self::Words { list, start, step, n, sample, style } => {
                let len = i64::try_from(list.len()).unwrap_or(1);
                let st = i64::try_from(*start).unwrap_or(0) + i64::try_from(*step).unwrap_or(1) * pos(*n);
                let i = usize::try_from(st.rem_euclid(len)).unwrap_or(0);
                (Value::Text(match_case(sample, &list.word(i)).into()), style.clone())
            }
            Self::Numbered { prefix, start, step, width, zeros, n, style } => {
                let mut v = start + step * int(pos(*n));
                if v < 0.0 {
                    v = -v;
                }
                let mut ns = js_string(v);
                if *width > ns.len() && *zeros {
                    ns = format!("{}{ns}", "0".repeat(width - ns.len()));
                }
                (Value::Text(format!("{prefix}{ns}").into()), style.clone())
            }
        }
    }
}

/// A small count as a float (exact).
#[allow(clippy::cast_precision_loss)]
const fn idx(i: usize) -> f64 {
    i as f64
}

/// A position as a float (exact for any realistic fill).
#[allow(clippy::cast_precision_loss)]
const fn int(i: i64) -> f64 {
    i as f64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[allow(clippy::unnecessary_wraps)] // sources are Option<Cell>
    fn text(t: &str) -> Option<Cell> {
        Some(Cell { content: Content::Value(Value::Text(t.into())), ..Cell::default() })
    }

    #[allow(clippy::unnecessary_wraps)]
    fn num(x: f64) -> Option<Cell> {
        Some(Cell { content: Content::Value(Value::Num(x)), ..Cell::default() })
    }

    fn shown(s: &Series, k: i64) -> String {
        match s.at(k).0 {
            Value::Num(x) => js_string(x),
            Value::Text(t) => t.to_string(),
            _ => "?".into(),
        }
    }

    #[test]
    fn continues_series_as_v0() {
        let s = Series::new(&[num(1.0), num(3.0)], false).expect("trend");
        assert_eq!((shown(&s, 0), shown(&s, 1), shown(&s, -1)), ("5".into(), "7".into(), "-1".into()));
        assert!(Series::new(&[num(4.0)], false).is_none(), "a lone number is copied");
        let s = Series::new(&[text("Mar")], false).expect("months");
        assert_eq!((shown(&s, 0), shown(&s, 10)), ("Apr".into(), "Feb".into()));
        let s = Series::new(&[text("MONDAY"), text("wednesday")], false).expect("days");
        assert_eq!(shown(&s, 0), "FRIDAY");
        let s = Series::new(&[text("q4")], false).expect("quarters");
        assert_eq!(shown(&s, 0), "q1");
        let s = Series::new(&[text("Item 007")], false).expect("numbered");
        assert_eq!((shown(&s, 0), shown(&s, -8)), ("Item 008".into(), "Item 001".into()));
        assert!(Series::new(&[text("Item 1"), text("Box 2")], false).is_none(), "different prefixes are copied");
        assert!(Series::new(&[text("a\n1")], false).is_none());
        let date = Style::one("nf", "m/d/yyyy".into());
        let jan31 = Some(Cell {
            content: Content::Value(Value::Num(date_to_serial(2024, 1, 31))),
            style: date.clone(),
            ..Cell::default()
        });
        let feb29 = Some(Cell {
            content: Content::Value(Value::Num(date_to_serial(2024, 2, 29))),
            style: date,
            ..Cell::default()
        });
        assert!(Series::new(&[jan31.clone(), feb29], false).is_some_and(|s| matches!(s.0, Kind::Trend { .. })));
        let s = Series::new(&[jan31], false).expect("days");
        assert_eq!(s.at(0).0, Value::Num(date_to_serial(2024, 2, 1)));
    }
}
