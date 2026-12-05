/* Date & time functions (1900 date system, including the fictitious 1900-02-29 = serial 60).
 * Conventions: see functions/base.js. */
(function (OX) {
  'use strict';
  const FH = OX.FH, def = FH.def, Err = OX.Err, MISSING = OX.MISSING;
  const num = FH.num, str = FH.str;
  const MAX_SERIAL = 2958465; // 9999-12-31

  function given(a, i) { return i < a.length && a[i] !== MISSING; }

  /** Coerce an argument to a date serial (text is parsed like DATEVALUE). Range-checked, not truncated. */
  function serialArg(v) {
    v = FH.scalar(v);
    let n;
    if (v === null) n = 0;
    else if (typeof v === 'number') n = v;
    else if (typeof v === 'boolean') n = v ? 1 : 0;
    else {
      n = OX.parseNumberLike(v);
      if (n === null) throw Err.VALUE;
    }
    if (n < 0 || n >= MAX_SERIAL + 1) throw Err.NUM;
    return n;
  }
  function dayArg(v) { return Math.floor(serialArg(v)); }
  function parts(serial) { const d = OX.serialToDate(serial); if (!d) throw Err.NUM; return d; }
  function checkSerial(s) { if (!(s >= 0 && s <= MAX_SERIAL)) throw Err.NUM; return s; }
  // Excel's weekday (0 = Sunday) for a serial: serial 1 (1900-01-01) is a Sunday by Excel's reckoning
  function dow(serial) { return ((Math.floor(serial) + 6) % 7 + 7) % 7; }
  OX.excelDow = dow;
  function ymd(y, m, d) { return OX.dateToSerial(y, m, d); }
  function isLastOfMonth(p) { return p.d === OX.daysInMonth(p.y, p.m); }

  // ----- constructors -----
  def('DATE', function (a) {
    let y = Math.trunc(num(a[0])), m = Math.trunc(num(a[1])), d = Math.trunc(num(a[2]));
    if (y < 0 || y > 9999) throw Err.NUM;
    if (y < 1900) y += 1900;
    // normalise month first so years < 1900 offset happens before month roll-over
    const s = OX.dateToSerial(y, m, d);
    return checkSerial(s);
  }, { scalar: true, min: 3, max: 3 });

  def('TIME', function (a) {
    const h = Math.trunc(num(a[0])), m = Math.trunc(num(a[1])), s = Math.trunc(num(a[2]));
    if (h > 32767 || m > 32767 || s > 32767) throw Err.NUM;
    const total = h * 3600 + m * 60 + s;
    if (total < 0) throw Err.NUM;
    return (total % 86400) / 86400;
  }, { scalar: true, min: 3, max: 3 });

  def('TODAY', function () { return OX.todaySerial(); }, { min: 0, max: 0, volatile: true });
  def('NOW', function () { return OX.nowSerial(); }, { min: 0, max: 0, volatile: true });

  // ----- parts -----
  def('YEAR', function (a) { return parts(dayArg(a[0])).y; }, { scalar: true, min: 1, max: 1 });
  def('MONTH', function (a) { return parts(dayArg(a[0])).m; }, { scalar: true, min: 1, max: 1 });
  def('DAY', function (a) { return parts(dayArg(a[0])).d; }, { scalar: true, min: 1, max: 1 });
  /** Seconds since midnight, rounded to the nearest second (as Excel's HOUR/MINUTE/SECOND do). */
  function secs(v) {
    const s = serialArg(v);
    let t = Math.round((s - Math.floor(s)) * 86400);
    if (t >= 86400) t -= 86400;
    return t;
  }
  def('HOUR', function (a) { return Math.floor(secs(a[0]) / 3600); }, { scalar: true, min: 1, max: 1 });
  def('MINUTE', function (a) { return Math.floor(secs(a[0]) / 60) % 60; }, { scalar: true, min: 1, max: 1 });
  def('SECOND', function (a) { return secs(a[0]) % 60; }, { scalar: true, min: 1, max: 1 });

  def('WEEKDAY', function (a) {
    const w = dow(dayArg(a[0])); // 0 = Sunday
    const t = given(a, 1) ? Math.trunc(num(a[1])) : 1;
    switch (t) {
      case 1: case 17: return w + 1;
      case 2: case 11: return (w + 6) % 7 + 1;
      case 3: return (w + 6) % 7;
      case 12: case 13: case 14: case 15: case 16: {
        const start = t - 10; // 12 -> Tuesday (2) ... 16 -> Saturday (6)
        return (w - start + 7) % 7 + 1;
      }
    }
    throw Err.NUM;
  }, { scalar: true, min: 1, max: 2 });

  function isoWeek(serial) {
    const p = parts(serial);
    const isoDow = (dow(serial) + 6) % 7; // Monday = 0
    const thu = serial - isoDow + 3;
    const ty = thu < 1 ? p.y : parts(thu).y;
    const jan1 = ymd(ty, 1, 1);
    return Math.floor((thu - jan1) / 7) + 1;
  }
  def('WEEKNUM', function (a) {
    const s = dayArg(a[0]);
    const t = given(a, 1) ? Math.trunc(num(a[1])) : 1;
    let start; // weekday the week starts on, 0 = Sunday
    if (t === 1 || t === 17) start = 0;
    else if (t === 2 || t === 11) start = 1;
    else if (t >= 12 && t <= 16) start = t - 10;
    else if (t === 21) return isoWeek(s);
    else throw Err.NUM;
    const y = parts(s).y;
    const jan1 = ymd(y, 1, 1);
    const off = (dow(jan1) - start + 7) % 7;
    return Math.floor((s - jan1 + off) / 7) + 1;
  }, { scalar: true, min: 1, max: 2 });
  def('ISOWEEKNUM', function (a) { return isoWeek(dayArg(a[0])); }, { scalar: true, min: 1, max: 1 });

  // ----- text -> date/time -----
  function parseDateText(v) {
    v = FH.scalar(v);
    if (typeof v !== 'string') throw Err.VALUE;
    const p = OX.NumFmt.parseInput(v.trim());
    if (!p || typeof p.value !== 'number' || !p.fmt) throw Err.VALUE;
    return p;
  }
  def('DATEVALUE', function (a) {
    const p = parseDateText(a[0]);
    // time-only inputs (h:mm, [h]:mm:ss, h:mm AM/PM) carry no day/year part
    if (!OX.NumFmt.isDateFormat(p.fmt) || !/[dy]/i.test(p.fmt)) throw Err.VALUE;
    return checkSerial(Math.floor(p.value));
  }, { scalar: true, min: 1, max: 1 });
  def('TIMEVALUE', function (a) {
    const p = parseDateText(a[0]);
    if (!OX.NumFmt.isDateFormat(p.fmt)) throw Err.VALUE;
    return p.value - Math.floor(p.value);
  }, { scalar: true, min: 1, max: 1 });

  // ----- arithmetic -----
  function addMonths(serial, months, eom) {
    const p = parts(serial);
    let m = p.m + months, y = p.y;
    y += Math.floor((m - 1) / 12);
    m = ((m - 1) % 12 + 12) % 12 + 1;
    if (y < 1900 || y > 9999) throw Err.NUM;
    const dim = OX.daysInMonth(y, m);
    return checkSerial(ymd(y, m, eom ? dim : Math.min(p.d, dim)));
  }
  def('EDATE', function (a) { return addMonths(dayArg(a[0]), Math.trunc(num(a[1])), false); }, { scalar: true, min: 2, max: 2 });
  def('EOMONTH', function (a) { return addMonths(dayArg(a[0]), Math.trunc(num(a[1])), true); }, { scalar: true, min: 2, max: 2 });

  def('DAYS', function (a) { return dayArg(a[0]) - dayArg(a[1]); }, { scalar: true, min: 2, max: 2 });

  def('DAYS360', function (a) {
    const s = parts(dayArg(a[0])), e = parts(dayArg(a[1]));
    const eu = given(a, 2) ? FH.bool(a[2]) : false;
    let sd = s.d, ed = e.d, em = e.m, ey = e.y;
    if (eu) {
      if (sd === 31) sd = 30;
      if (ed === 31) ed = 30;
    } else {
      if (isLastOfMonth(s)) sd = 30;
      if (ed === 31) {
        if (sd < 30) { ed = 1; em += 1; if (em > 12) { em = 1; ey++; } } else ed = 30;
      }
    }
    return (ey - s.y) * 360 + (em - s.m) * 30 + (ed - sd);
  }, { scalar: true, min: 2, max: 3 });

  def('DATEDIF', function (a) {
    const s = dayArg(a[0]), e = dayArg(a[1]);
    const unit = str(a[2]).toUpperCase();
    if (s > e) throw Err.NUM;
    const p = parts(s), q = parts(e);
    switch (unit) {
      case 'D': return e - s;
      case 'Y': {
        let y = q.y - p.y;
        if (q.m < p.m || (q.m === p.m && q.d < p.d)) y--;
        return y;
      }
      case 'M': {
        let m = (q.y - p.y) * 12 + q.m - p.m;
        if (q.d < p.d) m--;
        return m;
      }
      case 'YM': {
        let m = q.m - p.m;
        if (q.d < p.d) m--;
        return (m + 12) % 12;
      }
      case 'MD': {
        if (q.d >= p.d) return q.d - p.d;
        return e - ymd(q.y, q.m - 1, p.d);
      }
      case 'YD': {
        let s2 = ymd(q.y, p.m, p.d);
        if (s2 > e) s2 = ymd(q.y - 1, p.m, p.d);
        return e - s2;
      }
    }
    throw Err.NUM;
  }, { scalar: true, min: 3, max: 3 });

  // YEARFRAC, following the documented reverse-engineering of Excel's algorithm (D. A. Wheeler)
  function yearFrac(s, e, basis) {
    if (s > e) { const t = s; s = e; e = t; }
    const p = parts(s), q = parts(e);
    switch (basis) {
      case 0: {
        let d1 = p.d, d2 = q.d;
        if (d1 === 31 && d2 === 31) { d1 = 30; d2 = 30; }
        else if (d1 === 31) d1 = 30;
        else if (d1 === 30 && d2 === 31) d2 = 30;
        else if (p.m === 2 && q.m === 2 && isLastOfMonth(p) && isLastOfMonth(q)) { d1 = 30; d2 = 30; }
        else if (p.m === 2 && isLastOfMonth(p)) d1 = 30;
        return ((q.y - p.y) * 360 + (q.m - p.m) * 30 + (d2 - d1)) / 360;
      }
      case 1: {
        if (s === e) return 0;
        const leY = p.y === q.y || (q.y === p.y + 1 && (p.m > q.m || (p.m === q.m && p.d >= q.d)));
        if (leY) {
          let len = 365;
          if (p.y === q.y && OX.isLeapYear(p.y)) len = 366;
          else if (feb29Between(s, e, p, q) || (q.m === 2 && q.d === 29)) len = 366;
          return (e - s) / len;
        }
        const nYears = q.y - p.y + 1;
        const days = ymd(q.y + 1, 1, 1) - ymd(p.y, 1, 1);
        return (e - s) / (days / nYears);
      }
      case 2: return (e - s) / 360;
      case 3: return (e - s) / 365;
      case 4: {
        const d1 = Math.min(p.d, 30), d2 = Math.min(q.d, 30);
        return ((q.y - p.y) * 360 + (q.m - p.m) * 30 + (d2 - d1)) / 360;
      }
    }
    throw Err.NUM;
  }
  function feb29Between(s, e, p, q) {
    if (OX.isLeapYear(p.y) && s < ymd(p.y, 3, 1)) return true;
    if (OX.isLeapYear(q.y) && e >= ymd(q.y, 3, 1)) return true;
    return false;
  }
  OX.yearFrac = yearFrac;
  def('YEARFRAC', function (a) {
    const s = dayArg(a[0]), e = dayArg(a[1]);
    const b = given(a, 2) ? Math.trunc(num(a[2])) : 0;
    if (b < 0 || b > 4) throw Err.NUM;
    return yearFrac(s, e, b);
  }, { scalar: true, min: 2, max: 3 });

  // ----- working days -----
  /** Weekend mask indexed by Excel weekday (0 = Sunday). */
  function weekendMask(v, isWorkday) {
    const mask = [false, false, false, false, false, false, false];
    if (FH.isMissing(v)) { mask[0] = mask[6] = true; return mask; }
    v = FH.scalar(v);
    if (typeof v === 'string') {
      if (!/^[01]{7}$/.test(v)) throw Err.VALUE;
      if (v === '1111111' && isWorkday) throw Err.VALUE;
      for (let i = 0; i < 7; i++) mask[(i + 1) % 7] = v[i] === '1'; // string starts on Monday
      return mask;
    }
    const n = v === null ? 1 : Math.trunc(OX.toNumber(v));
    if (n >= 1 && n <= 7) {
      // 1: Sat+Sun, 2: Sun+Mon, ... 7: Fri+Sat
      const a1 = (n + 5) % 7, a2 = (n + 6) % 7;
      mask[a1] = mask[a2] = true;
    } else if (n >= 11 && n <= 17) {
      mask[(n - 11) % 7] = true; // 11: Sunday, 12: Monday, ... 17: Saturday
    } else throw Err.NUM;
    return mask;
  }
  function holidaySet(v) {
    const set = new Set();
    if (FH.isMissing(v)) return set;
    FH.flatten(v).forEach(function (x) {
      if (x === null || x === MISSING) return;
      if (x instanceof OX.FormulaError) throw x;
      let n;
      if (typeof x === 'number') n = x;
      else if (typeof x === 'string') { n = OX.parseNumberLike(x); if (n === null) throw Err.VALUE; }
      else throw Err.VALUE;
      if (n < 0 || n > MAX_SERIAL) throw Err.NUM;
      set.add(Math.floor(n));
    });
    return set;
  }
  function networkDays(s, e, mask, hol) {
    const sign = s <= e ? 1 : -1;
    if (sign < 0) { const t = s; s = e; e = t; }
    const workPerWeek = mask.filter(function (x) { return !x; }).length;
    const total = e - s + 1;
    const weeks = Math.floor(total / 7);
    let n = weeks * workPerWeek;
    for (let d = s + weeks * 7; d <= e; d++) if (!mask[dow(d)]) n++;
    hol.forEach(function (h) { if (h >= s && h <= e && !mask[dow(h)]) n--; });
    return sign * n;
  }
  def('NETWORKDAYS', function (a) {
    return networkDays(dayArg(a[0]), dayArg(a[1]), weekendMask(MISSING), holidaySet(a[2]));
  }, { scalar: true, arrayArgs: [2], min: 2, max: 3 });
  def('NETWORKDAYS.INTL', function (a) {
    return networkDays(dayArg(a[0]), dayArg(a[1]), weekendMask(a[2], false), holidaySet(a[3]));
  }, { scalar: true, arrayArgs: [3], min: 2, max: 4 });

  function workday(s, days, mask, hol) {
    if (mask.every(function (x) { return x; })) throw Err.VALUE;
    let d = s;
    const step = days < 0 ? -1 : 1;
    let left = Math.abs(days);
    while (left > 0) {
      d += step;
      if (d < 0 || d > MAX_SERIAL) throw Err.NUM;
      if (!mask[dow(d)] && !hol.has(d)) left--;
    }
    return d;
  }
  def('WORKDAY', function (a) {
    return workday(dayArg(a[0]), Math.trunc(num(a[1])), weekendMask(MISSING), holidaySet(a[2]));
  }, { scalar: true, arrayArgs: [2], min: 2, max: 3 });
  def('WORKDAY.INTL', function (a) {
    return workday(dayArg(a[0]), Math.trunc(num(a[1])), weekendMask(a[2], true), holidaySet(a[3]));
  }, { scalar: true, arrayArgs: [3], min: 2, max: 4 });
})(globalThis.OX = globalThis.OX || {});
