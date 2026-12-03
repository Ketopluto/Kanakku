/* Excel 1900 date system: serial numbers <-> calendar dates.
 * Serial 1 = 1900-01-01, serial 60 = the (non-existent) 1900-02-29 kept for Lotus/Excel compatibility. */
(function (OX) {
  'use strict';
  const DAY_MS = 86400000;
  const BASE = Date.UTC(1899, 11, 31); // serial 0 => "1900-01-00"

  // DATE(y, m, d) semantics: month/day overflow rolls over, years 0..1899 are offset by 1900
  OX.dateToSerial = function (y, m, d) {
    if (y >= 0 && y < 1900) y += 1900;
    // Serial of the 1st of the (normalised) month, then add the day offset in serial space so the
    // fake 1900-02-29 (serial 60) is counted like Excel does.
    const first = Date.UTC(y, m - 1, 1);
    let days = Math.round((first - BASE) / DAY_MS);
    if (days >= 60) days += 1;
    return days + (d - 1);
  };

  OX.timeToSerial = function (h, mi, s) {
    return (h * 3600 + mi * 60 + s) / 86400;
  };

  // Returns {y, m, d, H, M, S, ms, dow(0=Sunday)} ; null if out of Excel's range
  OX.serialToDate = function (serial) {
    if (typeof serial !== 'number' || !isFinite(serial) || serial < 0 || serial >= 2958466) return null;
    let day = Math.floor(serial);
    let ms = Math.round((serial - day) * DAY_MS);
    if (ms >= DAY_MS) { day += 1; ms -= DAY_MS; }
    const H = Math.floor(ms / 3600000), M = Math.floor((ms % 3600000) / 60000), S = Math.floor((ms % 60000) / 1000), MS = ms % 1000;
    let y, m, d, dow;
    dow = (day + 6) % 7; // serial 1 (1900-01-01) is reported as Sunday by Excel
    if (day === 60) { y = 1900; m = 2; d = 29; }
    else if (day === 0) { y = 1900; m = 1; d = 0; }
    else {
      const days = day > 60 ? day - 1 : day;
      const dt = new Date(BASE + days * DAY_MS);
      y = dt.getUTCFullYear(); m = dt.getUTCMonth() + 1; d = dt.getUTCDate();
    }
    return { y: y, m: m, d: d, H: H, M: M, S: S, ms: MS, dow: dow };
  };

  OX.isLeapYear = function (y) { return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 || y === 1900; };
  OX.daysInMonth = function (y, m) {
    if (m === 2) return OX.isLeapYear(y) ? 29 : 28;
    return [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
  };

  // Current local date/time as a serial (what NOW() returns)
  OX.nowSerial = function () {
    const n = new Date();
    return OX.dateToSerial(n.getFullYear(), n.getMonth() + 1, n.getDate()) +
      OX.timeToSerial(n.getHours(), n.getMinutes(), n.getSeconds() + n.getMilliseconds() / 1000);
  };
  OX.todaySerial = function () {
    const n = new Date();
    return OX.dateToSerial(n.getFullYear(), n.getMonth() + 1, n.getDate());
  };

  OX.MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  OX.DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
})(globalThis.OX = globalThis.OX || {});
