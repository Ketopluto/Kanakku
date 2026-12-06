/* Math & trigonometry functions (beyond the core set in base.js), matrix functions, SUBTOTAL and AGGREGATE. */
(function (OX) {
  'use strict';
  const FH = OX.FH, def = FH.def;
  const Err = OX.Err;
  const num = FH.num;
  const r15 = OX.round15;
  function one() { return { scalar: true, min: 1, max: 1 }; }
  function opts(min, max) { return { scalar: true, min: min, max: max }; }

  // ---------- sums of squares ----------
  def('SUMSQ', function (a) { let s = 0; FH.numbers(a).forEach(function (x) { s += x * x; }); return s; }, { min: 1 });
  function pairSum(a, f) {
    const x = FH.flatten(a[0]), y = FH.flatten(a[1]);
    const dx = FH.dims(a[0]), dy = FH.dims(a[1]);
    if (dx[0] * dx[1] !== dy[0] * dy[1] || x.length !== y.length) throw Err.NA;
    let s = 0;
    for (let i = 0; i < x.length; i++) {
      if (x[i] instanceof OX.FormulaError) throw x[i];
      if (y[i] instanceof OX.FormulaError) throw y[i];
      if (typeof x[i] === 'number' && typeof y[i] === 'number') s += f(x[i], y[i]);
    }
    return s;
  }
  def('SUMX2MY2', function (a) { return pairSum(a, function (x, y) { return x * x - y * y; }); }, { min: 2, max: 2 });
  def('SUMX2PY2', function (a) { return pairSum(a, function (x, y) { return x * x + y * y; }); }, { min: 2, max: 2 });
  def('SUMXMY2', function (a) { return pairSum(a, function (x, y) { return (x - y) * (x - y); }); }, { min: 2, max: 2 });

  // ---------- integer functions ----------
  def('QUOTIENT', function (a) {
    const n = num(a[0]), d = num(a[1]);
    if (d === 0) throw Err.DIV0;
    return Math.trunc(r15(n / d));
  }, opts(2, 2));
  function intArgs(a) {
    const xs = FH.numbers(a);
    return xs.map(function (x) {
      if (x < 0 || x >= 9007199254740992) throw Err.NUM;
      return Math.floor(x);
    });
  }
  function gcd2(x, y) { while (y) { const t = x % y; x = y; y = t; } return x; }
  def('GCD', function (a) { return intArgs(a).reduce(gcd2, 0); }, { min: 1 });
  def('LCM', function (a) {
    const xs = intArgs(a);
    let l = 1;
    for (let i = 0; i < xs.length; i++) {
      if (xs[i] === 0) return 0;
      l = l / gcd2(l, xs[i]) * xs[i];
      if (l >= 9007199254740992) throw Err.NUM;
    }
    return l;
  }, { min: 1 });
  function fact(n) { let f = 1; for (let i = 2; i <= n; i++) f *= i; return f; }
  def('FACT', function (a) {
    const n = Math.trunc(num(a[0]));
    if (n < 0 || n > 170) throw Err.NUM;
    return fact(n);
  }, one());
  def('FACTDOUBLE', function (a) {
    const n = Math.trunc(num(a[0]));
    if (n < -1 || n > 300) throw Err.NUM;
    let f = 1;
    for (let i = n; i > 1; i -= 2) f *= i;
    return FH.checkNum(f);
  }, one());
  function combin(n, k) {
    k = Math.min(k, n - k);
    let c = 1;
    for (let i = 1; i <= k && c !== Infinity; i++) c = c * (n - k + i) / i; // non-decreasing: stop once infinite
    return c < 9007199254740992 ? Math.round(c) : c;
  }
  def('COMBIN', function (a) {
    const n = Math.trunc(num(a[0])), k = Math.trunc(num(a[1]));
    if (n < 0 || k < 0 || n < k) throw Err.NUM;
    return FH.checkNum(combin(n, k));
  }, opts(2, 2));
  def('COMBINA', function (a) {
    const n = Math.trunc(num(a[0])), k = Math.trunc(num(a[1]));
    if (n < 0 || k < 0 || (n === 0 && k > 0)) throw Err.NUM;
    if (k === 0) return 1;
    return FH.checkNum(combin(n + k - 1, k));
  }, opts(2, 2));
  def('PERMUT', function (a) {
    const n = Math.trunc(num(a[0])), k = Math.trunc(num(a[1]));
    if (n <= 0 || k < 0 || n < k) throw Err.NUM;
    let p = 1;
    for (let i = 0; i < k && p !== Infinity; i++) p *= n - i; // non-decreasing: stop once infinite
    return FH.checkNum(p);
  }, opts(2, 2));
  def('PERMUTATIONA', function (a) {
    const n = Math.trunc(num(a[0])), k = Math.trunc(num(a[1]));
    if (n < 0 || k < 0) throw Err.NUM;
    return FH.checkNum(Math.pow(n, k));
  }, opts(2, 2));
  def('MULTINOMIAL', function (a) {
    const xs = FH.numbers(a).map(function (x) { if (x < 0) throw Err.NUM; return Math.trunc(x); });
    // While nothing has been counted, a run of steps leaves r exactly 1 (r * j / j), so it is skipped. Other
    // runs are stepped through, up to 10 million steps (a bigger count is #NUM!, not a frozen sheet).
    let total = 0, r = 1, steps = 0;
    for (let i = 0; i < xs.length && r !== Infinity; i++) {
      if (total === 0) { total = xs[i]; continue; }
      steps += xs[i];
      if (steps > 1e7) throw Err.NUM;
      for (let j = 1; j <= xs[i] && r !== Infinity; j++) { total++; r = r * total / j; }
    }
    return FH.checkNum(r < 9007199254740992 ? Math.round(r) : r);
  }, { min: 1 });

  // ---------- exponentials & logs ----------
  def('EXP', function (a) { return FH.checkNum(Math.exp(num(a[0]))); }, one());
  def('LN', function (a) { const x = num(a[0]); if (x <= 0) throw Err.NUM; return Math.log(x); }, one());
  def('LOG10', function (a) { const x = num(a[0]); if (x <= 0) throw Err.NUM; return Math.log10(x); }, one());
  def('LOG', function (a) {
    const x = num(a[0]), b = FH.isMissing(a[1]) ? 10 : num(a[1]);
    if (x <= 0 || b <= 0) throw Err.NUM;
    if (b === 1) throw Err.DIV0;
    if (b === 10) return Math.log10(x);
    if (b === 2) return Math.log2(x);
    const r = Math.log(x) / Math.log(b);
    const rr = Math.round(r);
    return Math.abs(r - rr) < 1e-14 * Math.max(1, Math.abs(r)) && Math.pow(b, rr) === x ? rr : r;
  }, opts(1, 2));

  // ---------- rounding to multiples ----------
  function snapMul(q, s) { return r15(q * s); }
  def('CEILING', function (a) {
    const x = num(a[0]), s = num(a[1]);
    if (x > 0 && s < 0) throw Err.NUM;
    if (s === 0 || x === 0) return 0;
    return snapMul(Math.ceil(r15(x / s)), s);
  }, opts(2, 2));
  def('FLOOR', function (a) {
    const x = num(a[0]), s = num(a[1]);
    if (x > 0 && s < 0) throw Err.NUM;
    if (x === 0) return 0;
    if (s === 0) throw Err.DIV0;
    return snapMul(Math.floor(r15(x / s)), s);
  }, opts(2, 2));
  function precise(a, up) {
    const x = num(a[0]);
    const s = Math.abs(FH.isMissing(a[1]) ? 1 : num(a[1]));
    if (s === 0 || x === 0) return 0;
    const q = r15(x / s);
    return snapMul(up ? Math.ceil(q) : Math.floor(q), s);
  }
  def('CEILING.PRECISE', function (a) { return precise(a, true); }, opts(1, 2));
  def('ISO.CEILING', function (a) { return precise(a, true); }, opts(1, 2));
  def('FLOOR.PRECISE', function (a) { return precise(a, false); }, opts(1, 2));
  def('CEILING.MATH', function (a) {
    const x = num(a[0]);
    const s = Math.abs(FH.isMissing(a[1]) ? 1 : num(a[1]));
    const mode = FH.isMissing(a[2]) ? 0 : num(a[2]);
    if (s === 0 || x === 0) return 0;
    const q = r15(x / s);
    return snapMul(x < 0 && mode !== 0 ? Math.floor(q) : Math.ceil(q), s);
  }, opts(1, 3));
  def('FLOOR.MATH', function (a) {
    const x = num(a[0]);
    const s = Math.abs(FH.isMissing(a[1]) ? 1 : num(a[1]));
    const mode = FH.isMissing(a[2]) ? 0 : num(a[2]);
    if (s === 0 || x === 0) return 0;
    const q = r15(x / s);
    return snapMul(x < 0 && mode !== 0 ? Math.ceil(q) : Math.floor(q), s);
  }, opts(1, 3));
  def('MROUND', function (a) {
    const x = num(a[0]), m = num(a[1]);
    if (m === 0 || x === 0) return 0;
    if ((x > 0 && m < 0) || (x < 0 && m > 0)) throw Err.NUM;
    return snapMul(OX.roundHalfAway(r15(x / m), 0), m);
  }, opts(2, 2));
  def('EVEN', function (a) {
    const x = num(a[0]);
    const v = Math.ceil(r15(Math.abs(x) / 2)) * 2;
    return x < 0 ? -v : v;
  }, one());
  def('ODD', function (a) {
    const x = num(a[0]);
    let v = Math.ceil(r15(Math.abs(x)));
    if (v % 2 === 0) v += 1;
    return x < 0 ? -v : v;
  }, one());

  // ---------- random ----------
  def('RAND', function () { return Math.random(); }, { min: 0, max: 0, volatile: true });
  def('RANDBETWEEN', function (a) {
    const lo = Math.ceil(num(a[0])), hi = Math.floor(num(a[1]));
    if (lo > hi) throw Err.NUM;
    return lo + Math.floor(Math.random() * (hi - lo + 1));
  }, { scalar: true, min: 2, max: 2, volatile: true });

  // ---------- trigonometry ----------
  const TRIG_MAX = 134217728; // 2^27
  function trig(f) { return function (a) { const x = num(a[0]); if (Math.abs(x) >= TRIG_MAX) throw Err.NUM; return f(x); }; }
  def('SIN', trig(Math.sin), one());
  def('COS', trig(Math.cos), one());
  def('TAN', trig(Math.tan), one());
  def('COT', trig(function (x) { if (x === 0) throw Err.DIV0; return 1 / Math.tan(x); }), one());
  def('CSC', trig(function (x) { if (x === 0) throw Err.DIV0; return 1 / Math.sin(x); }), one());
  def('SEC', trig(function (x) { return 1 / Math.cos(x); }), one());
  def('ASIN', function (a) { const x = num(a[0]); if (x < -1 || x > 1) throw Err.NUM; return Math.asin(x); }, one());
  def('ACOS', function (a) { const x = num(a[0]); if (x < -1 || x > 1) throw Err.NUM; return Math.acos(x); }, one());
  def('ATAN', function (a) { return Math.atan(num(a[0])); }, one());
  def('ATAN2', function (a) {
    const x = num(a[0]), y = num(a[1]);
    if (x === 0 && y === 0) throw Err.DIV0;
    return Math.atan2(y, x);
  }, opts(2, 2));
  def('ACOT', function (a) { return Math.PI / 2 - Math.atan(num(a[0])); }, one());
  def('SINH', function (a) { return FH.checkNum(Math.sinh(num(a[0]))); }, one());
  def('COSH', function (a) { return FH.checkNum(Math.cosh(num(a[0]))); }, one());
  def('TANH', function (a) { return Math.tanh(num(a[0])); }, one());
  def('COTH', function (a) { const x = num(a[0]); if (x === 0) throw Err.DIV0; return 1 / Math.tanh(x); }, one());
  def('CSCH', function (a) { const x = num(a[0]); if (x === 0) throw Err.DIV0; return 1 / Math.sinh(x); }, one());
  def('SECH', function (a) { return 1 / Math.cosh(num(a[0])); }, one());
  def('ASINH', function (a) { return Math.asinh(num(a[0])); }, one());
  def('ACOSH', function (a) { const x = num(a[0]); if (x < 1) throw Err.NUM; return Math.acosh(x); }, one());
  def('ATANH', function (a) { const x = num(a[0]); if (x <= -1 || x >= 1) throw Err.NUM; return Math.atanh(x); }, one());
  def('ACOTH', function (a) { const x = num(a[0]); if (Math.abs(x) <= 1) throw Err.NUM; return 0.5 * Math.log((x + 1) / (x - 1)); }, one());
  def('DEGREES', function (a) { return num(a[0]) * 180 / Math.PI; }, one());
  def('RADIANS', function (a) { return num(a[0]) * Math.PI / 180; }, one());
  def('SQRTPI', function (a) { const x = num(a[0]); if (x < 0) throw Err.NUM; return Math.sqrt(x * Math.PI); }, one());

  // ---------- number systems ----------
  const RCH = ['M', 'D', 'C', 'L', 'X', 'V', 'I'];
  const RVAL = [1000, 500, 100, 50, 10, 5, 1];
  def('ROMAN', function (a) {
    let n = Math.trunc(num(a[0]));
    let form = 0;
    if (!FH.isMissing(a[1])) {
      const f = FH.scalar(a[1]);
      form = typeof f === 'boolean' ? (f ? 0 : 4) : (f === null ? 0 : Math.trunc(OX.toNumber(f)));
    }
    if (n < 0 || n > 3999 || form < 0 || form > 4) throw Err.VALUE;
    let out = '';
    for (let i = 0; i <= 3; i++) {
      let idx = 2 * i;
      const digit = Math.floor(n / RVAL[idx]);
      if (digit % 5 === 4) {
        const idx2 = digit === 4 ? idx - 1 : idx - 2;
        let steps = 0;
        while (steps < form && idx < 6) {
          steps++;
          if (RVAL[idx2] - RVAL[idx + 1] <= n) idx++;
          else steps = form;
        }
        out += RCH[idx] + RCH[idx2];
        n = n + RVAL[idx] - RVAL[idx2];
      } else {
        if (digit > 4) out += RCH[idx - 1];
        out += RCH[idx].repeat(digit % 5);
        n %= RVAL[idx];
      }
    }
    return out;
  }, opts(1, 2));
  const RMAP = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
  def('ARABIC', function (a) {
    let s = FH.str(a[0]).trim().toUpperCase();
    if (s.length > 255) throw Err.VALUE;
    let sign = 1;
    if (s[0] === '-') { sign = -1; s = s.slice(1); }
    let total = 0;
    for (let i = 0; i < s.length; i++) {
      const v = RMAP[s[i]], nx = i + 1 < s.length ? RMAP[s[i + 1]] : 0;
      if (v === undefined || nx === undefined) throw Err.VALUE;
      total += v < nx ? -v : v;
    }
    return sign * total;
  }, one());
  const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  def('BASE', function (a) {
    let n = Math.trunc(num(a[0]));
    const radix = Math.trunc(num(a[1]));
    const minLen = FH.isMissing(a[2]) ? 0 : Math.trunc(num(a[2]));
    if (n < 0 || n >= 9007199254740992 || radix < 2 || radix > 36 || minLen < 0 || minLen > 255) throw Err.NUM;
    let s = '';
    do { s = DIGITS[n % radix] + s; n = Math.floor(n / radix); } while (n > 0);
    while (s.length < minLen) s = '0' + s;
    return s;
  }, opts(2, 3));
  def('DECIMAL', function (a) {
    const s = FH.str(a[0]).trim().toUpperCase();
    const radix = Math.trunc(num(a[1]));
    if (radix < 2 || radix > 36 || s.length > 255) throw Err.NUM;
    let v = 0;
    for (let i = 0; i < s.length; i++) {
      const d = DIGITS.indexOf(s[i]);
      if (d < 0 || d >= radix) throw Err.NUM;
      v = v * radix + d;
    }
    if (v >= 9007199254740992) throw Err.NUM;
    return v;
  }, opts(2, 2));

  def('SERIESSUM', function (a) {
    const x = num(a[0]), n = num(a[1]), m = num(a[2]);
    const cs = FH.flatten(a[3]);
    let s = 0;
    for (let i = 0; i < cs.length; i++) {
      let c = cs[i];
      if (c instanceof OX.FormulaError) throw c;
      if (typeof c !== 'number') throw Err.VALUE;
      s += c * Math.pow(x, n + i * m);
    }
    return FH.checkNum(s);
  }, { scalar: true, arrayArgs: [3], min: 4, max: 4 });

  // ---------- matrices ----------
  function numMatrix(v) {
    if (v instanceof OX.FormulaError) throw v;
    return FH.matrix(v).map(function (row) {
      return row.map(function (x) {
        if (x instanceof OX.FormulaError) throw x;
        if (typeof x !== 'number') throw Err.VALUE;
        return x;
      });
    });
  }
  function square(v) {
    const d = FH.dims(v);
    if (d[0] !== d[1]) throw Err.VALUE;
    return numMatrix(v);
  }
  def('MDETERM', function (a) {
    const M = square(a[0]).map(function (r) { return r.slice(); });
    const n = M.length;
    let det = 1;
    for (let c = 0; c < n; c++) {
      let p = c;
      for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
      if (M[p][c] === 0) return 0;
      if (p !== c) { const t = M[p]; M[p] = M[c]; M[c] = t; det = -det; }
      det *= M[c][c];
      for (let r = c + 1; r < n; r++) {
        const f = M[r][c] / M[c][c];
        for (let k = c; k < n; k++) M[r][k] -= f * M[c][k];
      }
    }
    return r15(det);
  }, { min: 1, max: 1 });
  def('MINVERSE', function (a) {
    const A = square(a[0]);
    const n = A.length;
    const M = A.map(function (r, i) { const row = r.slice(); for (let j = 0; j < n; j++) row.push(i === j ? 1 : 0); return row; });
    let scale = 0;
    A.forEach(function (r) { r.forEach(function (x) { scale = Math.max(scale, Math.abs(x)); }); });
    for (let c = 0; c < n; c++) {
      let p = c;
      for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
      if (Math.abs(M[p][c]) <= scale * 1e-15) throw Err.NUM;
      if (p !== c) { const t = M[p]; M[p] = M[c]; M[c] = t; }
      const pv = M[c][c];
      for (let k = 0; k < 2 * n; k++) M[c][k] /= pv;
      for (let r = 0; r < n; r++) {
        if (r === c || M[r][c] === 0) continue;
        const f = M[r][c];
        for (let k = 0; k < 2 * n; k++) M[r][k] -= f * M[c][k];
      }
    }
    const inv = M.map(function (row) { return row.slice(n); });
    let big = 0;
    inv.forEach(function (r) { r.forEach(function (x) { big = Math.max(big, Math.abs(x)); }); });
    // snap rounding noise (relative to the largest entry) to zero
    return inv.map(function (r) { return r.map(function (x) { return Math.abs(x) < big * 1e-15 ? 0 : x; }); });
  }, { min: 1, max: 1 });
  def('MMULT', function (a) {
    const A = numMatrix(a[0]), B = numMatrix(a[1]);
    if (A[0].length !== B.length) throw Err.VALUE;
    const out = [];
    for (let i = 0; i < A.length; i++) {
      const row = [];
      for (let j = 0; j < B[0].length; j++) {
        let s = 0;
        for (let k = 0; k < B.length; k++) s += A[i][k] * B[k][j];
        row.push(s);
      }
      out.push(row);
    }
    return out;
  }, { min: 2, max: 2 });
  def('MUNIT', function (a) {
    const n = Math.trunc(num(a[0]));
    if (n < 1) throw Err.VALUE;
    if (n * n > 1e7) throw Err.NUM; // over 10 million cells: v0 ran out of memory
    const out = [];
    for (let i = 0; i < n; i++) { const row = new Array(n).fill(0); row[i] = 1; out.push(row); }
    return out;
  }, { min: 1, max: 1 });

  // ---------- SUBTOTAL / AGGREGATE ----------
  function hasSubtotal(node) {
    if (!node || typeof node !== 'object') return false;
    if (node.t === 'fn' && (node.name === 'SUBTOTAL' || node.name === 'AGGREGATE')) return true;
    if (node.args) for (let i = 0; i < node.args.length; i++) if (hasSubtotal(node.args[i])) return true;
    if (node.a && hasSubtotal(node.a)) return true;
    if (node.b && hasSubtotal(node.b)) return true;
    if (node.rows) for (let i = 0; i < node.rows.length; i++) for (let j = 0; j < node.rows[i].length; j++) if (hasSubtotal(node.rows[i][j])) return true;
    return false;
  }
  const subCache = new WeakMap(); // formula AST -> contains SUBTOTAL/AGGREGATE
  function isSubtotalCell(sheet, r, c) {
    const cell = sheet.getCell(r, c);
    if (!cell || !cell.f || typeof cell.f !== 'object') return false;
    let v = subCache.get(cell.f);
    if (v === undefined) { v = hasSubtotal(cell.f); subCache.set(cell.f, v); }
    return v;
  }
  /**
   * Collect values from SUBTOTAL/AGGREGATE arguments.
   * o: { skipHidden, skipFiltered, skipNested, ignoreErrors, all (keep non-numbers for COUNTA) }
   */
  function collect(args, o) {
    const out = [];
    FH.eachValue(args, function (v, direct, r, c, sheet) {
      if (sheet) {
        if (o.skipHidden && sheet.isRowHidden(r)) return;
        if (o.skipFiltered && sheet.isRowFiltered(r)) return;
        if (o.skipNested && isSubtotalCell(sheet, r, c)) return;
      }
      if (v instanceof OX.FormulaError) { if (o.ignoreErrors) return; if (o.all) { out.push(v); return; } throw v; }
      if (o.all) { if (v !== null) out.push(v); return; }
      if (typeof v === 'number') out.push(v);
      else if (direct && v !== null) out.push(OX.toNumber(v));
    });
    return out;
  }
  function countNums(args, o) {
    let n = 0;
    FH.eachValue(args, function (v, direct, r, c, sheet) {
      if (sheet) {
        if (o.skipHidden && sheet.isRowHidden(r)) return;
        if (o.skipFiltered && sheet.isRowFiltered(r)) return;
        if (o.skipNested && isSubtotalCell(sheet, r, c)) return;
      }
      if (typeof v === 'number') n++;
    });
    return n;
  }
  function basicAgg(fn, args, o) {
    const S = OX.Stats;
    switch (fn) {
      case 1: return S.mean(collect(args, o));
      case 2: return countNums(args, o);
      case 3: return collect(args, Object.assign({}, o, { all: true, ignoreErrors: o.ignoreErrors })).length;
      case 4: return S.max(collect(args, o));
      case 5: return S.min(collect(args, o));
      case 6: return S.product(collect(args, o));
      case 7: return S.stdev(collect(args, o), true);
      case 8: return S.stdev(collect(args, o), false);
      case 9: return S.sum(collect(args, o));
      case 10: return S.variance(collect(args, o), true);
      case 11: return S.variance(collect(args, o), false);
      case 12: return S.median(collect(args, o));
      case 13: return S.modeSngl(collect(args, o));
    }
    throw Err.VALUE;
  }
  def('SUBTOTAL', function (a) {
    const f = Math.trunc(num(a[0]));
    const base = f > 100 ? f - 100 : f;
    if (base < 1 || base > 11) throw Err.VALUE;
    const refs = a.slice(1);
    refs.forEach(function (r) { if (r instanceof OX.FormulaError) throw r; });
    return basicAgg(base, refs, { skipHidden: f > 100, skipFiltered: true, skipNested: true });
  }, { min: 2 });
  def('AGGREGATE', function (a) {
    const f = Math.trunc(num(a[0]));
    const opt = FH.isMissing(a[1]) ? 0 : Math.trunc(num(a[1]));
    if (f < 1 || f > 19 || opt < 0 || opt > 7) throw Err.VALUE;
    const o = {
      skipNested: opt <= 3,
      skipHidden: opt === 1 || opt === 3 || opt === 5 || opt === 7,
      ignoreErrors: opt === 2 || opt === 3 || opt === 6 || opt === 7
    };
    if (f <= 13) {
      const refs = a.slice(2);
      if (!refs.length) throw Err.VALUE;
      refs.forEach(function (r) { if (r instanceof OX.FormulaError) throw r; });
      return basicAgg(f, refs, o);
    }
    if (a.length < 4 || FH.isMissing(a[3])) throw Err.VALUE;
    if (a[2] instanceof OX.FormulaError) throw a[2];
    const xs = collect([a[2]], o);
    const k = num(a[3]);
    const S = OX.Stats;
    switch (f) {
      case 14: return S.large(xs, k);
      case 15: return S.small(xs, k);
      case 16: return S.pctInc(xs, k);
      case 17: return S.quartInc(xs, k);
      case 18: return S.pctExc(xs, k);
      case 19: return S.quartExc(xs, k);
    }
    throw Err.VALUE;
  }, { min: 3 });
})(globalThis.OX = globalThis.OX || {});
