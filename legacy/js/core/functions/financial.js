/* Financial functions: time value of money, cash-flow analysis, depreciation, and securities (bonds/T-bills). */
(function (OX) {
  'use strict';
  const FH = OX.FH, def = FH.def;
  const Err = OX.Err;
  const num = FH.num;
  function opts(min, max) { return { scalar: true, min: min, max: max }; }
  function typeArg(v) { return FH.isMissing(v) ? 0 : (num(v) !== 0 ? 1 : 0); }
  const chk = FH.checkNum;
  // period-by-period loops (CUMIPMT, CUMPRINC, DB, VDB) stop at a million periods with #NUM! instead of
  // running for hours (=VDB(1,0,1E14,0,1E14) used to hang)
  const MAX_PERIODS = 1000000;

  // ---------- time value of money kernels ----------
  function pmt(r, n, pv, fv, t) {
    if (n === 0) throw Err.NUM;
    if (r === 0) return -(pv + fv) / n;
    const g = Math.pow(1 + r, n);
    return -(r * (fv + pv * g)) / ((1 + r * t) * (g - 1));
  }
  function fv(r, n, p, pv, t) {
    if (r === 0) return -(pv + p * n);
    const g = Math.pow(1 + r, n);
    return -(pv * g + p * (1 + r * t) * (g - 1) / r);
  }
  function pv(r, n, p, f, t) {
    if (r === 0) return -(f + p * n);
    const g = Math.pow(1 + r, n);
    return -(f + p * (1 + r * t) * (g - 1) / r) / g;
  }
  function ipmt(r, per, n, pv0, f, t) {
    const p = pmt(r, n, pv0, f, t);
    let i;
    if (per === 1) i = t === 1 ? 0 : -pv0;
    else i = t === 1 ? fv(r, per - 2, p, pv0, 1) - p : fv(r, per - 1, p, pv0, 0);
    return i * r;
  }
  OX.Fin = { pmt: pmt, fv: fv, pv: pv, ipmt: ipmt };

  def('PMT', function (a) {
    return chk(pmt(num(a[0]), num(a[1]), num(a[2]), num(a[3], 0), typeArg(a[4])));
  }, opts(3, 5));
  def('FV', function (a) {
    return chk(fv(num(a[0]), num(a[1]), num(a[2]), num(a[3], 0), typeArg(a[4])));
  }, opts(3, 5));
  def('PV', function (a) {
    return chk(pv(num(a[0]), num(a[1]), num(a[2]), num(a[3], 0), typeArg(a[4])));
  }, opts(3, 5));
  def('NPER', function (a) {
    const r = num(a[0]), p = num(a[1]), pv0 = num(a[2]), f = num(a[3], 0), t = typeArg(a[4]);
    if (r === 0) {
      if (p === 0) throw Err.NUM;
      return -(pv0 + f) / p;
    }
    const num1 = p * (1 + r * t) - f * r, den = p * (1 + r * t) + pv0 * r;
    if (den === 0) throw Err.NUM;
    const q = num1 / den;
    if (q <= 0) throw Err.NUM;
    return chk(Math.log(q) / Math.log(1 + r));
  }, opts(3, 5));
  def('IPMT', function (a) {
    const r = num(a[0]), per = num(a[1]), n = num(a[2]), pv0 = num(a[3]), f = num(a[4], 0), t = typeArg(a[5]);
    if (per < 1 || per > n) throw Err.NUM;
    return chk(ipmt(r, per, n, pv0, f, t));
  }, opts(4, 6));
  def('PPMT', function (a) {
    const r = num(a[0]), per = num(a[1]), n = num(a[2]), pv0 = num(a[3]), f = num(a[4], 0), t = typeArg(a[5]);
    if (per < 1 || per > n) throw Err.NUM;
    return chk(pmt(r, n, pv0, f, t) - ipmt(r, per, n, pv0, f, t));
  }, opts(4, 6));
  def('ISPMT', function (a) {
    const r = num(a[0]), per = num(a[1]), n = num(a[2]), pv0 = num(a[3]);
    if (n === 0) throw Err.DIV0;
    return pv0 * r * (per / n - 1);
  }, opts(4, 4));
  function cumArgs(a) {
    const r = num(a[0]), n = num(a[1]), pv0 = num(a[2]);
    const s = Math.trunc(num(a[3])), e = Math.trunc(num(a[4])), t = num(a[5]);
    if (r <= 0 || n <= 0 || pv0 <= 0 || s < 1 || e < 1 || s > e || e > n || (t !== 0 && t !== 1)) throw Err.NUM;
    if (e - s >= MAX_PERIODS) throw Err.NUM;
    return { r: r, n: n, pv: pv0, s: s, e: e, t: t };
  }
  def('CUMIPMT', function (a) {
    const c = cumArgs(a);
    let s = 0;
    for (let i = c.s; i <= c.e; i++) s += ipmt(c.r, i, c.n, c.pv, 0, c.t);
    return s;
  }, opts(6, 6));
  def('CUMPRINC', function (a) {
    const c = cumArgs(a);
    const p = pmt(c.r, c.n, c.pv, 0, c.t);
    let s = 0;
    for (let i = c.s; i <= c.e; i++) s += p - ipmt(c.r, i, c.n, c.pv, 0, c.t);
    return s;
  }, opts(6, 6));

  /** Root finder: Newton from guess, falling back to a bracketing scan + bisection. */
  function findRoot(f, guess, lo, hi) {
    let x = guess;
    for (let i = 0; i < 100; i++) {
      const y = f(x);
      if (!isFinite(y)) break;
      if (Math.abs(y) < 1e-12) return x;
      const h = Math.max(1e-7, Math.abs(x) * 1e-7);
      const d = (f(x + h) - f(x - h)) / (2 * h);
      if (!isFinite(d) || d === 0) break;
      const nx = x - y / d;
      if (!isFinite(nx) || nx <= lo) break;
      if (Math.abs(nx - x) < 1e-13 * Math.max(1, Math.abs(x))) return nx;
      x = nx;
    }
    // bracketing fallback: scan outward from the guess
    const pts = [];
    for (let v = lo + 1e-6; v < hi; v = v < 0 ? v + 0.01 : (v < 1 ? v + 0.01 : v * 1.1)) pts.push(v);
    let best = null;
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i], b = pts[i + 1], fa = f(a), fb = f(b);
      if (!isFinite(fa) || !isFinite(fb)) continue;
      if (fa === 0) { best = pick(best, a); continue; }
      if (fa * fb < 0) {
        let l = a, r = b, fl = fa;
        for (let k = 0; k < 200; k++) {
          const m = (l + r) / 2, fm = f(m);
          if (m <= l || m >= r || fm === 0) { l = r = m; break; }
          if ((fm < 0) === (fl < 0)) { l = m; fl = fm; } else r = m;
        }
        best = pick(best, (l + r) / 2);
      }
    }
    if (best === null) throw Err.NUM;
    return best;
    function pick(cur, v) { return cur === null || Math.abs(v - guess) < Math.abs(cur - guess) ? v : cur; }
  }

  def('RATE', function (a) {
    const n = num(a[0]), p = num(a[1]), pv0 = num(a[2]), f = num(a[3], 0), t = typeArg(a[4]);
    const guess = FH.isMissing(a[5]) ? 0.1 : num(a[5]);
    if (n <= 0) throw Err.NUM;
    const fn = function (r) {
      if (Math.abs(r) < 1e-12) return pv0 + p * n + f;
      // (1+r)^n - 1 without subtracting two nearly equal numbers, so rates near 0 come out exact
      const gm1 = r > -1 ? Math.expm1(n * Math.log1p(r)) : Math.pow(1 + r, n) - 1;
      return pv0 * (1 + gm1) + p * (1 + r * t) * gm1 / r + f;
    };
    return findRoot(fn, guess, -1, 1000);
  }, opts(3, 6));

  // ---------- cash flows ----------
  function npv(r, xs) {
    let s = 0;
    for (let i = 0; i < xs.length; i++) s += xs[i] / Math.pow(1 + r, i + 1);
    return s;
  }
  def('NPV', function (a) {
    const r = num(a[0]);
    if (r === -1) throw Err.DIV0;
    return chk(npv(r, FH.numbers(a.slice(1))));
  }, { min: 2 });
  function flowNums(v) {
    if (v instanceof OX.FormulaError) throw v;
    return FH.numbers([v]);
  }
  def('IRR', function (a) {
    const xs = flowNums(a[0]);
    const guess = FH.isMissing(a[1]) ? 0.1 : num(a[1]);
    if (!xs.some(function (x) { return x > 0; }) || !xs.some(function (x) { return x < 0; })) throw Err.NUM;
    const f = function (r) { let s = 0; for (let i = 0; i < xs.length; i++) s += xs[i] / Math.pow(1 + r, i); return s; };
    return findRoot(f, guess, -1, 1000);
  }, { min: 1, max: 2 });
  def('MIRR', function (a) {
    const xs = flowNums(a[0]);
    const fr = num(a[1]), rr = num(a[2]);
    const n = xs.length;
    if (fr === -1 || rr === -1) throw Err.DIV0;
    let pos = 0, neg = 0;
    for (let i = 0; i < n; i++) {
      if (xs[i] > 0) pos += xs[i] * Math.pow(1 + rr, n - 1 - i);
      else neg += xs[i] / Math.pow(1 + fr, i);
    }
    if (pos === 0 || neg === 0) throw Err.DIV0;
    return chk(Math.pow(-pos / neg, 1 / (n - 1)) - 1);
  }, { min: 3, max: 3 });
  function xflows(vArg, dArg) {
    if (vArg instanceof OX.FormulaError) throw vArg;
    if (dArg instanceof OX.FormulaError) throw dArg;
    const vs = FH.flatten(vArg), ds = FH.flatten(dArg);
    if (vs.length !== ds.length) throw Err.NUM;
    const v = [], d = [];
    for (let i = 0; i < vs.length; i++) {
      if (vs[i] instanceof OX.FormulaError) throw vs[i];
      if (ds[i] instanceof OX.FormulaError) throw ds[i];
      if (typeof vs[i] !== 'number') throw Err.VALUE;
      const dd = typeof ds[i] === 'number' ? ds[i] : OX.toNumber(ds[i]);
      v.push(vs[i]); d.push(Math.trunc(dd));
    }
    if (!v.length) throw Err.NUM;
    for (let i = 0; i < d.length; i++) if (d[i] < 0 || d[i] < d[0]) throw Err.NUM;
    return { v: v, d: d };
  }
  function xnpv(r, c) {
    let s = 0;
    for (let i = 0; i < c.v.length; i++) s += c.v[i] / Math.pow(1 + r, (c.d[i] - c.d[0]) / 365);
    return s;
  }
  def('XNPV', function (a) {
    const r = num(a[0]);
    const c = xflows(a[1], a[2]);
    if (r <= -1) throw Err.NUM;
    return chk(xnpv(r, c));
  }, { min: 3, max: 3 });
  def('XIRR', function (a) {
    const c = xflows(a[0], a[1]);
    const guess = FH.isMissing(a[2]) ? 0.1 : num(a[2]);
    if (!c.v.some(function (x) { return x > 0; }) || !c.v.some(function (x) { return x < 0; })) throw Err.NUM;
    return findRoot(function (r) { return xnpv(r, c); }, guess, -1, 1000);
  }, { min: 2, max: 3 });
  def('FVSCHEDULE', function (a) {
    let p = num(a[0]);
    const xs = FH.flatten(a[1]);
    for (let i = 0; i < xs.length; i++) {
      const x = xs[i];
      if (x instanceof OX.FormulaError) throw x;
      if (x === null) continue;
      if (typeof x !== 'number') throw Err.VALUE;
      p *= 1 + x;
    }
    return chk(p);
  }, { scalar: true, arrayArgs: [1], min: 2, max: 2 });

  // ---------- interest rates ----------
  def('EFFECT', function (a) {
    const r = num(a[0]), n = Math.trunc(num(a[1]));
    if (r <= 0 || n < 1) throw Err.NUM;
    return Math.pow(1 + r / n, n) - 1;
  }, opts(2, 2));
  def('NOMINAL', function (a) {
    const r = num(a[0]), n = Math.trunc(num(a[1]));
    if (r <= 0 || n < 1) throw Err.NUM;
    return (Math.pow(1 + r, 1 / n) - 1) * n;
  }, opts(2, 2));
  def('PDURATION', function (a) {
    const r = num(a[0]), p = num(a[1]), f = num(a[2]);
    if (r <= 0 || p <= 0 || f <= 0) throw Err.NUM;
    return (Math.log(f) - Math.log(p)) / Math.log(1 + r);
  }, opts(3, 3));
  def('RRI', function (a) {
    const n = num(a[0]), p = num(a[1]), f = num(a[2]);
    if (n <= 0) throw Err.NUM;
    if (p === 0) throw Err.NUM;
    return chk(Math.pow(f / p, 1 / n) - 1);
  }, opts(3, 3));

  // ---------- depreciation ----------
  def('SLN', function (a) {
    const c = num(a[0]), s = num(a[1]), l = num(a[2]);
    if (l === 0) throw Err.DIV0;
    return (c - s) / l;
  }, opts(3, 3));
  def('SYD', function (a) {
    const c = num(a[0]), s = num(a[1]), l = num(a[2]), p = num(a[3]);
    if (l <= 0 || p <= 0 || p > l) throw Err.NUM;
    return (c - s) * (l - p + 1) * 2 / (l * (l + 1));
  }, opts(4, 4));
  def('DB', function (a) {
    const c = num(a[0]), s = num(a[1]), l = num(a[2]), p = Math.trunc(num(a[3]));
    const m = FH.isMissing(a[4]) ? 12 : Math.trunc(num(a[4]));
    if (c < 0 || s < 0 || l <= 0 || p <= 0 || m < 1 || m > 12 || p > l + (m < 12 ? 1 : 0)) throw Err.NUM;
    if (c === 0) return 0;
    const rate = Math.round((1 - Math.pow(s / c, 1 / l)) * 1000) / 1000;
    let total = c * rate * m / 12;
    if (p === 1) return total;
    if (Math.min(p, l) > MAX_PERIODS) throw Err.NUM;
    let dep = 0;
    for (let i = 2; i <= Math.min(p, l); i++) { dep = (c - total) * rate; total += dep; }
    if (p > l) dep = (c - total) * rate * (12 - m) / 12;
    return dep;
  }, opts(4, 5));
  function ddbAt(c, s, l, p, f) {
    let rate = f / l, oldV;
    if (rate >= 1) { rate = 1; oldV = p === 1 ? c : 0; }
    else oldV = c * Math.pow(1 - rate, p - 1);
    const newV = c * Math.pow(1 - rate, p);
    const d = newV < s ? oldV - s : oldV - newV;
    return d < 0 ? 0 : d;
  }
  def('DDB', function (a) {
    const c = num(a[0]), s = num(a[1]), l = num(a[2]), p = num(a[3]);
    const f = FH.isMissing(a[4]) ? 2 : num(a[4]);
    if (c < 0 || s < 0 || l <= 0 || p <= 0 || f <= 0 || p > l) throw Err.NUM;
    return ddbAt(c, s, l, p, f);
  }, opts(4, 5));
  function interVdb(c, s, life, life1, period, f) {
    let vdb = 0, sln = 0, nowSln = false, salvageValue = c - s;
    const intEnd = Math.ceil(period);
    for (let i = 1; i <= intEnd; i++) {
      let term;
      if (!nowSln) {
        const ddb = ddbAt(c, s, life, i, f);
        sln = salvageValue / (life1 - (i - 1));
        if (sln > ddb) { term = sln; nowSln = true; }
        else { term = ddb; salvageValue -= ddb; }
      } else term = sln;
      if (i === intEnd) term *= period + 1 - intEnd;
      vdb += term;
    }
    return vdb;
  }
  def('VDB', function (a) {
    let c = num(a[0]);
    const s = num(a[1]), l = num(a[2]), st = num(a[3]), en = num(a[4]);
    const f = FH.isMissing(a[5]) ? 2 : num(a[5]);
    const noSwitch = FH.isMissing(a[6]) ? false : FH.bool(a[6]);
    if (st < 0 || en < st || en > l || c < 0 || s < 0 || f <= 0 || l <= 0) throw Err.NUM;
    if (Math.ceil(en) > MAX_PERIODS) throw Err.NUM;
    const iS = Math.floor(st), iE = Math.ceil(en);
    let vdb = 0;
    if (noSwitch) {
      for (let i = iS + 1; i <= iE; i++) {
        let term = ddbAt(c, s, l, i, f);
        if (i === iS + 1) term *= Math.min(en, iS + 1) - st;
        else if (i === iE) term *= en + 1 - iE;
        vdb += term;
      }
      return vdb;
    }
    let part = 0;
    if (st !== iS) {
      const tv = c - interVdb(c, s, l, l, iS, f);
      part += (st - iS) * interVdb(tv, s, l, l - iS, 1, f);
    }
    if (en !== iE) {
      const tv = c - interVdb(c, s, l, l, iE - 1, f);
      part += (iE - en) * interVdb(tv, s, l, l - (iE - 1), 1, f);
    }
    c -= interVdb(c, s, l, l, iS, f);
    vdb = interVdb(c, s, l, l - iS, iE - iS, f);
    return vdb - part;
  }, opts(5, 7));

  // ---------- fractional dollar prices ----------
  function fracDigits(f) { return Math.pow(10, Math.ceil(Math.log10(f) - 1e-12)); }
  def('DOLLARDE', function (a) {
    const x = num(a[0]), f = Math.trunc(num(a[1]));
    if (f < 0) throw Err.NUM;
    if (f === 0) throw Err.DIV0;
    const ip = Math.trunc(x), fp = OX.round15(x - ip);
    return OX.round15(ip + fp * fracDigits(f) / f);
  }, opts(2, 2));
  def('DOLLARFR', function (a) {
    const x = num(a[0]), f = Math.trunc(num(a[1]));
    if (f < 0) throw Err.NUM;
    if (f === 0) throw Err.DIV0;
    const ip = Math.trunc(x), fp = OX.round15(x - ip);
    return OX.round15(ip + fp * f / fracDigits(f));
  }, opts(2, 2));

  // =====================================================================
  // Securities
  // =====================================================================
  function dateArg(v) {
    const d = Math.trunc(num(v));
    if (d < 0 || d >= 2958466) throw Err.NUM;
    return d;
  }
  function basisArg(v) {
    const b = FH.isMissing(v) ? 0 : Math.trunc(num(v));
    if (b < 0 || b > 4) throw Err.NUM;
    return b;
  }
  function freqArg(v) {
    const f = Math.trunc(num(v));
    if (f !== 1 && f !== 2 && f !== 4) throw Err.NUM;
    return f;
  }
  // a coupon date shifted outside the calendar is #NUM! (v0 used to fail with a TypeError)
  function ymd(s) { const d = OX.serialToDate(s); if (!d) throw Err.NUM; return d; }
  function d360(s1, s2, european) {
    const a = ymd(s1), b = ymd(s2);
    let d1 = a.d, d2 = b.d;
    if (european) {
      if (d1 === 31) d1 = 30;
      if (d2 === 31) d2 = 30;
    } else {
      const lf1 = a.m === 2 && d1 === OX.daysInMonth(a.y, 2), lf2 = b.m === 2 && d2 === OX.daysInMonth(b.y, 2);
      if (lf1 && lf2) d2 = 30;
      if (lf1) d1 = 30;
      if (d2 === 31 && d1 >= 30) d2 = 30;
      if (d1 === 31) d1 = 30;
    }
    return (b.y - a.y) * 360 + (b.m - a.m) * 30 + (d2 - d1);
  }
  function dayCount(s1, s2, basis) {
    if (basis === 0) return d360(s1, s2, false);
    if (basis === 4) return d360(s1, s2, true);
    return s2 - s1;
  }
  function isLeap(y) { return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0; }
  /** Excel YEARFRAC semantics (start <= end). */
  function yearFrac(s1, s2, basis) {
    if (s1 > s2) { const t = s1; s1 = s2; s2 = t; }
    switch (basis) {
      case 0: return d360(s1, s2, false) / 360;
      case 2: return (s2 - s1) / 360;
      case 3: return (s2 - s1) / 365;
      case 4: return d360(s1, s2, true) / 360;
    }
    const a = ymd(s1), b = ymd(s2);
    const oneYearLater = OX.dateToSerial(a.y + 1, a.m, a.d);
    if (a.y === b.y || s2 <= oneYearLater) {
      let denom;
      if (a.y === b.y) denom = isLeap(a.y) ? 366 : 365;
      else {
        const feb29a = isLeap(a.y) && (a.m < 2 || (a.m === 2 && a.d <= 29));
        const feb29b = isLeap(b.y) && (b.m > 2 || (b.m === 2 && b.d === 29));
        denom = feb29a || feb29b ? 366 : 365;
      }
      return (s2 - s1) / denom;
    }
    const years = b.y - a.y + 1;
    const total = OX.dateToSerial(b.y + 1, 1, 1) - OX.dateToSerial(a.y, 1, 1);
    return (s2 - s1) / (total / years);
  }
  function yearDays(basis) { return basis === 3 ? 365 : 360; }

  // coupon schedule (dates derived from maturity, end-of-month rule)
  /** anchor shifted by `months` (may be negative); end-of-month anchors stay at month end. */
  function shiftMonths(anchor, months) {
    const m = ymd(anchor);
    const eom = m.d === OX.daysInMonth(m.y, m.m);
    const t = m.y * 12 + (m.m - 1) + months;
    const yy = Math.floor(t / 12), mm = t - yy * 12 + 1;
    const dim = OX.daysInMonth(yy, mm);
    return OX.dateToSerial(yy, mm, eom ? dim : Math.min(m.d, dim));
  }
  function couponDate(mat, monthsBack) { return shiftMonths(mat, -monthsBack); }
  function coupons(settle, mat, freq) {
    if (settle >= mat) throw Err.NUM;
    const step = 12 / freq;
    let k = 1, pcd = couponDate(mat, step);
    while (pcd > settle) { k++; pcd = couponDate(mat, step * k); }
    return { pcd: pcd, ncd: couponDate(mat, step * (k - 1)), num: k };
  }
  function coupDays(c, freq, basis) {
    if (basis === 1) return c.ncd - c.pcd;
    return yearDays(basis) / freq;
  }
  function coupDayBs(c, settle, basis) { return dayCount(c.pcd, settle, basis); }
  function coupDaysNc(c, settle, freq, basis) {
    if (basis === 0) return coupDays(c, freq, basis) - coupDayBs(c, settle, basis);
    return dayCount(settle, c.ncd, basis);
  }
  function coupArgs(a) {
    const settle = dateArg(a[0]), mat = dateArg(a[1]), freq = freqArg(a[2]), basis = basisArg(a[3]);
    const c = coupons(settle, mat, freq);
    return { settle: settle, mat: mat, freq: freq, basis: basis, c: c };
  }
  def('COUPPCD', function (a) { return coupArgs(a).c.pcd; }, opts(3, 4));
  def('COUPNCD', function (a) { return coupArgs(a).c.ncd; }, opts(3, 4));
  def('COUPNUM', function (a) { return coupArgs(a).c.num; }, opts(3, 4));
  def('COUPDAYS', function (a) { const x = coupArgs(a); return coupDays(x.c, x.freq, x.basis); }, opts(3, 4));
  def('COUPDAYBS', function (a) { const x = coupArgs(a); return coupDayBs(x.c, x.settle, x.basis); }, opts(3, 4));
  def('COUPDAYSNC', function (a) { const x = coupArgs(a); return coupDaysNc(x.c, x.settle, x.freq, x.basis); }, opts(3, 4));

  function bondPrice(settle, mat, rate, yld, red, freq, basis) {
    const c = coupons(settle, mat, freq);
    const E = coupDays(c, freq, basis), A = coupDayBs(c, settle, basis), DSC = coupDaysNc(c, settle, freq, basis);
    const N = c.num, cpn = 100 * rate / freq, yf = yld / freq;
    if (N === 1) return (red + cpn) / (1 + DSC / E * yf) - cpn * A / E;
    let p = red / Math.pow(1 + yf, N - 1 + DSC / E);
    for (let k = 1; k <= N; k++) p += cpn / Math.pow(1 + yf, k - 1 + DSC / E);
    return p - cpn * A / E;
  }
  function bondArgs(a, yieldGiven) {
    const settle = dateArg(a[0]), mat = dateArg(a[1]);
    const rate = num(a[2]), x = num(a[3]), red = num(a[4]);
    const freq = freqArg(a[5]), basis = basisArg(a[6]);
    if (settle >= mat || rate < 0 || red <= 0 || (yieldGiven ? x < 0 : x <= 0)) throw Err.NUM;
    return { settle: settle, mat: mat, rate: rate, x: x, red: red, freq: freq, basis: basis };
  }
  def('PRICE', function (a) {
    const b = bondArgs(a, true);
    return chk(bondPrice(b.settle, b.mat, b.rate, b.x, b.red, b.freq, b.basis));
  }, opts(6, 7));
  def('YIELD', function (a) {
    const b = bondArgs(a, false);
    const c = coupons(b.settle, b.mat, b.freq);
    if (c.num === 1) {
      const E = coupDays(c, b.freq, b.basis), A = coupDayBs(c, b.settle, b.basis), DSR = coupDaysNc(c, b.settle, b.freq, b.basis);
      const cf = b.rate / b.freq;
      const t1 = b.red / 100 + cf, t2 = b.x / 100 + A / E * cf;
      return (t1 - t2) / t2 * b.freq * E / DSR;
    }
    return findRoot(function (y) { return bondPrice(b.settle, b.mat, b.rate, y, b.red, b.freq, b.basis) - b.x; }, 0.1, -b.freq, 1000);
  }, opts(6, 7));
  function duration(a) {
    const settle = dateArg(a[0]), mat = dateArg(a[1]);
    const cpnRate = num(a[2]), yld = num(a[3]), freq = freqArg(a[4]), basis = basisArg(a[5]);
    if (settle >= mat || cpnRate < 0 || yld < 0) throw Err.NUM;
    const c = coupons(settle, mat, freq);
    const E = coupDays(c, freq, basis), DSC = coupDaysNc(c, settle, freq, basis);
    const x = DSC / E, N = c.num, cpn = 100 * cpnRate / freq, yf = 1 + yld / freq;
    let pvSum = 0, tSum = 0;
    for (let k = 1; k <= N; k++) {
      const cf = cpn + (k === N ? 100 : 0);
      const t = k - 1 + x;
      const v = cf / Math.pow(yf, t);
      pvSum += v; tSum += t * v;
    }
    return { d: tSum / pvSum / freq, yf: yf };
  }
  def('DURATION', function (a) { return duration(a).d; }, opts(5, 6));
  def('MDURATION', function (a) { const r = duration(a); return r.d / r.yf; }, opts(5, 6));

  def('ACCRINT', function (a) {
    const issue = dateArg(a[0]), first = dateArg(a[1]), settle = dateArg(a[2]);
    const rate = num(a[3]), par = FH.isMissing(a[4]) ? 1000 : num(a[4]);
    const freq = freqArg(a[5]), basis = basisArg(a[6]);
    const calcMethod = FH.isMissing(a[7]) ? true : FH.bool(a[7]);
    if (rate <= 0 || par <= 0 || issue >= settle) throw Err.NUM;
    const start = (!calcMethod && settle > first) ? first : issue;
    const step = 12 / freq;
    // quasi-coupon periods anchored on first_interest
    let j = 0;
    while (shiftMonths(first, j * step) > start) j--;
    let total = 0;
    for (let guard = 0; guard < 100000; guard++, j++) {
      const ps = shiftMonths(first, j * step), pe = shiftMonths(first, (j + 1) * step);
      const from = Math.max(start, ps), to = Math.min(settle, pe);
      if (to > from) {
        const E = basis === 1 ? pe - ps : yearDays(basis) / freq;
        total += dayCount(from, to, basis) / E;
      }
      if (pe >= settle) break;
    }
    return par * rate / freq * total;
  }, opts(6, 8));
  def('ACCRINTM', function (a) {
    const issue = dateArg(a[0]), settle = dateArg(a[1]);
    const rate = num(a[2]), par = FH.isMissing(a[3]) ? 1000 : num(a[3]), basis = basisArg(a[4]);
    if (rate <= 0 || par <= 0 || issue >= settle) throw Err.NUM;
    return par * rate * yearFrac(issue, settle, basis);
  }, opts(3, 5));

  function discArgs(a) {
    const settle = dateArg(a[0]), mat = dateArg(a[1]);
    const x = num(a[2]), y = num(a[3]), basis = basisArg(a[4]);
    if (settle >= mat || x <= 0 || y <= 0) throw Err.NUM;
    return { settle: settle, mat: mat, x: x, y: y, basis: basis, yf: yearFrac(settle, mat, basis) };
  }
  def('DISC', function (a) { const d = discArgs(a); return (d.y - d.x) / d.y / d.yf; }, opts(4, 5));
  def('INTRATE', function (a) { const d = discArgs(a); return (d.y - d.x) / d.x / d.yf; }, opts(4, 5));
  def('RECEIVED', function (a) {
    const d = discArgs(a);
    const den = 1 - d.y * d.yf;
    if (den <= 0) throw Err.NUM;
    return d.x / den;
  }, opts(4, 5));
  def('PRICEDISC', function (a) { const d = discArgs(a); return d.y - d.x * d.y * d.yf; }, opts(4, 5));
  def('YIELDDISC', function (a) { const d = discArgs(a); return (d.y - d.x) / d.x / d.yf; }, opts(4, 5));
  function matArgs(a) {
    const settle = dateArg(a[0]), mat = dateArg(a[1]), issue = dateArg(a[2]);
    const rate = num(a[3]), x = num(a[4]), basis = basisArg(a[5]);
    if (settle >= mat || rate < 0 || x < 0 || issue > settle) throw Err.NUM;
    const B = yearDays(basis);
    const dim = basis === 1 ? yearFrac(issue, mat, 1) : dayCount(issue, mat, basis) / B;
    const ai = basis === 1 ? yearFrac(issue, settle, 1) : dayCount(issue, settle, basis) / B;
    const dsm = basis === 1 ? yearFrac(settle, mat, 1) : dayCount(settle, mat, basis) / B;
    return { rate: rate, x: x, dim: dim, a: ai, dsm: dsm };
  }
  def('PRICEMAT', function (a) {
    const m = matArgs(a);
    return (100 + m.dim * m.rate * 100) / (1 + m.dsm * m.x) - m.a * m.rate * 100;
  }, opts(5, 6));
  def('YIELDMAT', function (a) {
    const m = matArgs(a);
    if (m.x === 0) throw Err.NUM;
    return ((1 + m.dim * m.rate) / (m.x / 100 + m.a * m.rate) - 1) / m.dsm;
  }, opts(5, 6));

  function tbillArgs(a) {
    const settle = dateArg(a[0]), mat = dateArg(a[1]), x = num(a[2]);
    const dsm = mat - settle;
    if (dsm <= 0 || dsm > 366 || x <= 0) throw Err.NUM;
    return { dsm: dsm, x: x };
  }
  def('TBILLPRICE', function (a) {
    const t = tbillArgs(a);
    const p = 100 * (1 - t.x * t.dsm / 360);
    if (p <= 0) throw Err.NUM;
    return p;
  }, opts(3, 3));
  def('TBILLYIELD', function (a) {
    const t = tbillArgs(a);
    return (100 - t.x) / t.x * 360 / t.dsm;
  }, opts(3, 3));
  def('TBILLEQ', function (a) {
    const t = tbillArgs(a);
    if (t.dsm <= 182) return 365 * t.x / (360 - t.x * t.dsm);
    const price = 100 * (1 - t.x * t.dsm / 360);
    if (price <= 0) throw Err.NUM;
    const y = t.dsm / 365;
    return (-y + Math.sqrt(y * y - (2 * y - 1) * (1 - 100 / price))) / (y - 0.5);
  }, opts(3, 3));
})(globalThis.OX = globalThis.OX || {});
