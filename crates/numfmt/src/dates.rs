// SPDX-License-Identifier: MIT OR Apache-2.0
//! The 1900 date system: serial 1 is 1900-01-01 and serial 60 is the non-existent 1900-02-29, kept for
//! compatibility with files written by other spreadsheet applications.

/// True for leap years, including 1900 (the compatibility leap day).
pub const fn is_leap_year(y: i32) -> bool {
    (y % 4 == 0 && y % 100 != 0) || y % 400 == 0 || y == 1900
}

/// Days in month `m` (1–12) of year `y`, counting 1900-02-29.
pub const fn days_in_month(y: i32, m: u32) -> u32 {
    const DAYS: [u32; 12] = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if m == 2 {
        if is_leap_year(y) {
            29
        } else {
            28
        }
    } else {
        DAYS[(m - 1) as usize]
    }
}

/// Days from 1970-01-01 to the given proleptic Gregorian date (Howard Hinnant's algorithm).
const fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Serial number of a calendar date, as `DATE(y, m, d)` computes it for an in-range `y` (1900–9999) and
/// `m` (1–12). The day may run past the month end; it is added in serial space so 1900-02-29 is serial 60.
pub fn date_to_serial(y: i32, m: u32, d: u32) -> f64 {
    let y = if (0..1900).contains(&y) { y + 1900 } else { y };
    let mut days = days_from_civil(i64::from(y), i64::from(m), 1) - days_from_civil(1899, 12, 31);
    if days >= 60 {
        days += 1;
    }
    // Serials stay far below 2^53, so the conversion is exact.
    #[allow(clippy::cast_precision_loss)]
    let serial = (days + i64::from(d) - 1) as f64;
    serial
}

/// Fraction of a day for a time of day; hours may exceed 23 for durations.
pub fn time_to_serial(h: f64, mi: f64, s: f64) -> f64 {
    (h * 3600.0 + mi * 60.0 + s) / 86400.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serials_match_the_1900_system() {
        assert_eq!(date_to_serial(1900, 1, 1), 1.0);
        assert_eq!(date_to_serial(1900, 2, 28), 59.0);
        assert_eq!(date_to_serial(1900, 2, 29), 60.0);
        assert_eq!(date_to_serial(1900, 3, 1), 61.0);
        assert_eq!(date_to_serial(2024, 2, 20), 45342.0);
        assert_eq!(date_to_serial(9999, 12, 31), 2_958_465.0);
    }

    #[test]
    fn month_lengths() {
        assert_eq!(days_in_month(1900, 2), 29);
        assert_eq!(days_in_month(2000, 2), 29);
        assert_eq!(days_in_month(2100, 2), 28);
        assert_eq!(days_in_month(2023, 4), 30);
    }

    #[test]
    fn times() {
        assert_eq!(time_to_serial(12.0, 0.0, 0.0), 0.5);
        assert_eq!(time_to_serial(6.0, 0.0, 0.0), 0.25);
    }
}
