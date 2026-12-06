/* Statistical functions: descriptive statistics, ranking/percentiles, regression and probability
 * distributions. Numerical kernels are exposed on OX.Stats (used by SUBTOTAL/AGGREGATE in math.js). */
(function (OX) {
  'use strict';
  const FH = OX.FH, def = FH.def, alias = FH.alias;
  const Err = OX.Err;
  const num = FH.num, bool = FH.bool;
  const S = OX.Stats = {};

  // =====================================================================
  // Special functions
  // =====================================================================
  const LANCZOS = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  const LN_SQRT_2PI = 0.9189385332046727;

  /** ln|Gamma(x)| */
  function gammaln(x) {
    if (x < 0.5) return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * x))) - gammaln(1 - x);
    if (x === 1 || x === 2) return 0;
    if (x > 1e7) return (x - 0.5) * Math.log(x) - x + LN_SQRT_2PI + 1 / (12 * x);
    x -= 1;
    let a = LANCZOS[0];
    const t = x + 7.5;
    for (let i = 1; i < 9; i++) a += LANCZOS[i] / (x + i);
    return LN_SQRT_2PI + (x + 0.5) * Math.log(t) - t + Math.log(a);
  }
  function gamma(x) {
    if (x === Math.floor(x)) {
      if (x <= 0) return NaN;
      if (x <= 171) { let f = 1; for (let i = 2; i < x; i++) f *= i; return f; }
      return Infinity;
    }
    if (x < 0.5) return Math.PI / (Math.sin(Math.PI * x) * gamma(1 - x));
    if (x > 171.7) return Infinity;
    x -= 1;
    let a = LANCZOS[0];
    const t = x + 7.5;
    for (let i = 1; i < 9; i++) a += LANCZOS[i] / (x + i);
    const p = Math.pow(t, (x + 0.5) / 2);
    return Math.sqrt(2 * Math.PI) * p * (Math.exp(-t) * p) * a;
  }
  S.gammaln = gammaln; S.gamma = gamma;

  // Regularized incomplete gamma P(a,x) and Q(a,x) = 1 - P(a,x)
  function gammaPrefix(a, x) { return Math.exp(-x + a * Math.log(x) - gammaln(a)); }
  function gser(a, x) {
    let ap = a, sum = 1 / a, del = sum;
    for (let n = 0; n < 100000; n++) {
      ap += 1; del *= x / ap; sum += del;
      if (Math.abs(del) < Math.abs(sum) * 1e-17) break;
    }
    return sum * gammaPrefix(a, x);
  }
  function gcf(a, x) {
    const FPMIN = 1e-300;
    let b = x + 1 - a, c = 1 / FPMIN, d = 1 / b, h = d;
    for (let i = 1; i < 100000; i++) {
      const an = -i * (i - a);
      b += 2;
      d = an * d + b; if (Math.abs(d) < FPMIN) d = FPMIN;
      c = b + an / c; if (Math.abs(c) < FPMIN) c = FPMIN;
      d = 1 / d;
      const del = d * c;
      h *= del;
      if (Math.abs(del - 1) < 1e-16) break;
    }
    return gammaPrefix(a, x) * h;
  }
  function gammaP(a, x) { if (x <= 0) return 0; return x < a + 1 ? gser(a, x) : 1 - gcf(a, x); }
  function gammaQ(a, x) { if (x <= 0) return 1; return x < a + 1 ? 1 - gser(a, x) : gcf(a, x); }
  S.gammaP = gammaP; S.gammaQ = gammaQ;

  // Regularized incomplete beta I_x(a,b). y = 1 - x may be supplied for precision.
  function betacf(x, a, b) {
    const FPMIN = 1e-300;
    const qab = a + b, qap = a + 1, qam = a - 1;
    let c = 1, d = 1 - qab * x / qap;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    d = 1 / d;
    let h = d;
    for (let m = 1; m < 100000; m++) {
      const m2 = 2 * m;
      let aa = m * (b - m) * x / ((qam + m2) * (a + m2));
      d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
      c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
      d = 1 / d; h *= d * c;
      aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2));
      d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
      c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
      d = 1 / d;
      const del = d * c;
      h *= del;
      if (Math.abs(del - 1) < 1e-16) break;
    }
    return h;
  }
  function ibeta(x, a, b, y) {
    if (y === undefined) y = 1 - x;
    if (x <= 0) return 0;
    if (y <= 0) return 1;
    const lbt = gammaln(a + b) - gammaln(a) - gammaln(b) + a * Math.log(x) + b * Math.log(y);
    if (x < (a + 1) / (a + b + 2)) return Math.exp(lbt) * betacf(x, a, b) / a;
    return 1 - Math.exp(lbt) * betacf(y, b, a) / b;
  }
  /** Upper tail 1 - I_x(a,b) computed without cancellation. */
  function ibetac(x, a, b, y) { if (y === undefined) y = 1 - x; return ibeta(y, b, a, x); }
  S.ibeta = ibeta; S.ibetac = ibetac;

  // erf / erfc via incomplete gamma (accurate in both tails)
  function erf(x) { if (x === 0) return 0; const p = gammaP(0.5, x * x); return x < 0 ? -p : p; }
  function erfc(x) { if (x === 0) return 1; return x < 0 ? 1 + gammaP(0.5, x * x) : gammaQ(0.5, x * x); }
  S.erf = erf; S.erfc = erfc;

  function normPdf(z) { return Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI); }
  function normCdf(z) { return 0.5 * erfc(-z / Math.SQRT2); }
  function normInv(p) {
    if (p <= 0 || p >= 1) return NaN;
    if (p === 0.5) return 0;
    // Acklam's rational approximation, refined with Halley steps on erfc
    const a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02, 1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00];
    const b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02, 6.680131188771972e+01, -1.328068155288572e+01];
    const c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00, -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00];
    const d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00, 3.754408661907416e+00];
    const plow = 0.02425;
    let x;
    if (p < plow) {
      const q = Math.sqrt(-2 * Math.log(p));
      x = (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
    } else if (p <= 1 - plow) {
      const q = p - 0.5, r = q * q;
      x = (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
    } else {
      const q = Math.sqrt(-2 * Math.log(1 - p));
      x = -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
    }
    for (let i = 0; i < 3; i++) {
      // work in the smaller tail for precision
      const e = p < 0.5 ? normCdf(x) - p : (1 - p) - normCdf(-x);
      const u = e * Math.sqrt(2 * Math.PI) * Math.exp(x * x / 2);
      const nx = x - u / (1 + x * u / 2);
      if (!isFinite(nx)) break;
      x = nx;
    }
    return x;
  }
  S.normPdf = normPdf; S.normCdf = normCdf; S.normInv = normInv;

  /** Solve f(x) = target for monotone f on [lo, hi] (hi expanded if `expand`). inc: f increasing. */
  function solve(f, target, lo, hi, inc, expand) {
    if (expand) {
      let n = 0;
      while (n++ < 2000) {
        const v = f(hi);
        if (inc ? v >= target : v <= target) break;
        lo = hi; hi *= 2;
        if (!isFinite(hi)) return NaN;
      }
    }
    for (let i = 0; i < 3000; i++) {
      const mid = lo + (hi - lo) / 2;
      if (mid <= lo || mid >= hi) break;
      const v = f(mid);
      if (v === target) return mid;
      if ((v < target) === inc) lo = mid; else hi = mid;
    }
    return lo + (hi - lo) / 2;
  }
  S.solve = solve;

  // ---- distribution kernels ----
  function tCdf(t, v) {
    const x = v / (v + t * t), y = t * t / (v + t * t);
    const tail = 0.5 * ibeta(x, v / 2, 0.5, y); // P(T > |t|)
    return t > 0 ? 1 - tail : tail;
  }
  function t2Tail(t, v) { t = Math.abs(t); return ibeta(v / (v + t * t), v / 2, 0.5, t * t / (v + t * t)); }
  function tPdf(t, v) { return Math.exp(gammaln((v + 1) / 2) - gammaln(v / 2) - 0.5 * Math.log(v * Math.PI) - (v + 1) / 2 * Math.log1p(t * t / v)); }
  function tInv2T(p, v) { // |t| such that two-tailed prob = p
    if (p >= 1) return 0;
    return solve(function (t) { return t2Tail(t, v); }, p, 0, 1, false, true);
  }
  function fCdf(x, d1, d2) { if (x <= 0) return 0; const den = d1 * x + d2; return ibeta(d1 * x / den, d1 / 2, d2 / 2, d2 / den); }
  function fUpper(x, d1, d2) { if (x <= 0) return 1; const den = d1 * x + d2; return ibetac(d1 * x / den, d1 / 2, d2 / 2, d2 / den); }
  function fPdf(x, d1, d2) {
    if (x === 0) return d1 < 2 ? Infinity : d1 === 2 ? 1 : 0;
    return Math.exp(0.5 * d1 * Math.log(d1 * x) + 0.5 * d2 * Math.log(d2) - 0.5 * (d1 + d2) * Math.log(d1 * x + d2) - Math.log(x) -
      (gammaln(d1 / 2) + gammaln(d2 / 2) - gammaln((d1 + d2) / 2)));
  }
  function gammaPdf(x, a, b) {
    if (x === 0) return a < 1 ? Infinity : a === 1 ? 1 / b : 0;
    return Math.exp((a - 1) * Math.log(x) - x / b - gammaln(a) - a * Math.log(b));
  }
  function betaPdf(x, a, b) {
    if (x === 0) return a < 1 ? Infinity : a === 1 ? b : 0;
    if (x === 1) return b < 1 ? Infinity : b === 1 ? a : 0;
    return Math.exp((a - 1) * Math.log(x) + (b - 1) * Math.log1p(-x) - (gammaln(a) + gammaln(b) - gammaln(a + b)));
  }
  function lnComb(n, k) { return gammaln(n + 1) - gammaln(k + 1) - gammaln(n - k + 1); }
  function binomPmf(k, n, p) {
    if (k < 0 || k > n) return 0;
    if (p === 0) return k === 0 ? 1 : 0;
    if (p === 1) return k === n ? 1 : 0;
    return Math.exp(lnComb(n, k) + k * Math.log(p) + (n - k) * Math.log1p(-p));
  }
  function binomCdf(k, n, p) {
    if (k < 0) return 0;
    if (k >= n) return 1;
    if (p === 0) return 1;
    if (p === 1) return 0;
    return ibeta(1 - p, n - k, k + 1, p);
  }
  function poissonPmf(k, m) {
    if (m === 0) return k === 0 ? 1 : 0;
    return Math.exp(k * Math.log(m) - m - gammaln(k + 1));
  }
  S.tCdf = tCdf; S.tInv2T = tInv2T; S.fCdf = fCdf; S.binomPmf = binomPmf; S.binomCdf = binomCdf;

  // =====================================================================
  // Value collection & descriptive kernels
  // =====================================================================
  function nums(args) { return FH.numbers(args); }
  function numsA(args) { return FH.numbers(args, { textAsZero: true }); }
  S.nums = nums; S.numsA = numsA;

  function sum(xs) { let s = 0; for (let i = 0; i < xs.length; i++) s += xs[i]; return s; }
  function mean(xs) { if (!xs.length) throw Err.DIV0; return sum(xs) / xs.length; }
  function devsq(xs) { const m = mean(xs); let s = 0; for (let i = 0; i < xs.length; i++) { const d = xs[i] - m; s += d * d; } return s; }
  function variance(xs, sample) {
    const n = xs.length;
    if (n < (sample ? 2 : 1)) throw Err.DIV0;
    return devsq(xs) / (sample ? n - 1 : n);
  }
  function sorted(xs) { return xs.slice().sort(function (a, b) { return a - b; }); }
  function median(xs) {
    if (!xs.length) throw Err.NUM;
    const s = sorted(xs), n = s.length, h = n >> 1;
    return n % 2 ? s[h] : (s[h - 1] + s[h]) / 2;
  }
  function modes(xs) {
    const counts = new Map();
    let best = 1;
    for (let i = 0; i < xs.length; i++) { const c = (counts.get(xs[i]) || 0) + 1; counts.set(xs[i], c); if (c > best) best = c; }
    if (best < 2) throw Err.NA;
    const out = [], seen = new Set();
    for (let i = 0; i < xs.length; i++) if (counts.get(xs[i]) === best && !seen.has(xs[i])) { seen.add(xs[i]); out.push(xs[i]); }
    return out;
  }
  function modeSngl(xs) { return modes(xs)[0]; }
  function kth(xs, k, largest) {
    k = Math.ceil(OX.round15(k));
    if (!xs.length || k < 1 || k > xs.length) throw Err.NUM;
    const s = sorted(xs);
    return largest ? s[s.length - k] : s[k - 1];
  }
  function pctInc(xs, k) {
    if (!xs.length || k < 0 || k > 1) throw Err.NUM;
    const s = sorted(xs), pos = k * (s.length - 1), lo = Math.floor(pos), f = pos - lo;
    return lo + 1 < s.length ? s[lo] + f * (s[lo + 1] - s[lo]) : s[lo];
  }
  function pctExc(xs, k) {
    const n = xs.length;
    if (!n || k <= 0 || k >= 1) throw Err.NUM;
    const pos = k * (n + 1);
    if (pos < 1 || pos > n) throw Err.NUM;
    const s = sorted(xs), lo = Math.floor(pos), f = pos - lo;
    return lo < n ? s[lo - 1] + f * (s[lo] - s[lo - 1]) : s[lo - 1];
  }
  function quartInc(xs, q) { q = Math.trunc(q); if (q < 0 || q > 4) throw Err.NUM; return pctInc(xs, q / 4); }
  function quartExc(xs, q) { q = Math.trunc(q); if (q <= 0 || q >= 4) throw Err.NUM; return pctExc(xs, q / 4); }
  function product(xs) { if (!xs.length) return 0; let p = 1; for (let i = 0; i < xs.length; i++) p *= xs[i]; return p; }
  function maxOf(xs) { let m = -Infinity; for (let i = 0; i < xs.length; i++) if (xs[i] > m) m = xs[i]; return xs.length ? m : 0; }
  function minOf(xs) { let m = Infinity; for (let i = 0; i < xs.length; i++) if (xs[i] < m) m = xs[i]; return xs.length ? m : 0; }
  Object.assign(S, {
    sum: sum, mean: mean, devsq: devsq, variance: variance, median: median, modeSngl: modeSngl, modes: modes,
    large: function (xs, k) { return kth(xs, k, true); }, small: function (xs, k) { return kth(xs, k, false); },
    pctInc: pctInc, pctExc: pctExc, quartInc: quartInc, quartExc: quartExc, product: product, max: maxOf, min: minOf,
    stdev: function (xs, sample) { return Math.sqrt(variance(xs, sample)); }
  });

  // ---- descriptive functions ----
  def('MEDIAN', function (a) { return median(nums(a)); }, { min: 1 });
  def('MODE.SNGL', function (a) { return modeSngl(nums(a)); }, { min: 1 });
  alias('MODE', 'MODE.SNGL');
  def('MODE.MULT', function (a) { return modes(nums(a)).map(function (x) { return [x]; }); }, { min: 1 });
  def('AVERAGEA', function (a) { return mean(numsA(a)); }, { min: 1 });
  def('MAXA', function (a) { return maxOf(numsA(a)); }, { min: 1 });
  def('MINA', function (a) { return minOf(numsA(a)); }, { min: 1 });
  def('STDEV.S', function (a) { return Math.sqrt(variance(nums(a), true)); }, { min: 1 });
  def('STDEV.P', function (a) { return Math.sqrt(variance(nums(a), false)); }, { min: 1 });
  def('VAR.S', function (a) { return variance(nums(a), true); }, { min: 1 });
  def('VAR.P', function (a) { return variance(nums(a), false); }, { min: 1 });
  alias('STDEV', 'STDEV.S'); alias('STDEVP', 'STDEV.P'); alias('VAR', 'VAR.S'); alias('VARP', 'VAR.P');
  def('STDEVA', function (a) { return Math.sqrt(variance(numsA(a), true)); }, { min: 1 });
  def('STDEVPA', function (a) { return Math.sqrt(variance(numsA(a), false)); }, { min: 1 });
  def('VARA', function (a) { return variance(numsA(a), true); }, { min: 1 });
  def('VARPA', function (a) { return variance(numsA(a), false); }, { min: 1 });
  def('DEVSQ', function (a) { const xs = nums(a); if (!xs.length) throw Err.NUM; return devsq(xs); }, { min: 1 });
  def('AVEDEV', function (a) {
    const xs = nums(a);
    if (!xs.length) throw Err.NUM;
    const m = mean(xs);
    let s = 0; xs.forEach(function (x) { s += Math.abs(x - m); });
    return s / xs.length;
  }, { min: 1 });
  def('GEOMEAN', function (a) {
    const xs = nums(a);
    if (!xs.length) throw Err.NUM;
    let s = 0;
    xs.forEach(function (x) { if (x <= 0) throw Err.NUM; s += Math.log(x); });
    return Math.exp(s / xs.length);
  }, { min: 1 });
  def('HARMEAN', function (a) {
    const xs = nums(a);
    if (!xs.length) throw Err.NUM;
    let s = 0;
    xs.forEach(function (x) { if (x <= 0) throw Err.NUM; s += 1 / x; });
    return xs.length / s;
  }, { min: 1 });
  def('KURT', function (a) {
    const xs = nums(a), n = xs.length;
    if (n < 4) throw Err.DIV0;
    const m = mean(xs), sd = Math.sqrt(variance(xs, true));
    if (sd === 0) throw Err.DIV0;
    let s = 0; xs.forEach(function (x) { s += Math.pow((x - m) / sd, 4); });
    return n * (n + 1) / ((n - 1) * (n - 2) * (n - 3)) * s - 3 * (n - 1) * (n - 1) / ((n - 2) * (n - 3));
  }, { min: 1 });
  def('SKEW', function (a) {
    const xs = nums(a), n = xs.length;
    if (n < 3) throw Err.DIV0;
    const m = mean(xs), sd = Math.sqrt(variance(xs, true));
    if (sd === 0) throw Err.DIV0;
    let s = 0; xs.forEach(function (x) { s += Math.pow((x - m) / sd, 3); });
    return n / ((n - 1) * (n - 2)) * s;
  }, { min: 1 });
  def('SKEW.P', function (a) {
    const xs = nums(a), n = xs.length;
    if (n < 1) throw Err.DIV0;
    const m = mean(xs), sd = Math.sqrt(variance(xs, false));
    if (sd === 0) throw Err.DIV0;
    let s = 0; xs.forEach(function (x) { s += Math.pow((x - m) / sd, 3); });
    return s / n;
  }, { min: 1 });
  def('STANDARDIZE', function (a) {
    const x = num(a[0]), m = num(a[1]), sd = num(a[2]);
    if (sd <= 0) throw Err.NUM;
    return (x - m) / sd;
  }, { scalar: true, min: 3, max: 3 });
  def('TRIMMEAN', function (a) {
    const xs = nums([a[0]]), p = num(a[1]);
    if (p < 0 || p >= 1 || !xs.length) throw Err.NUM;
    const k = Math.floor(OX.round15(xs.length * p) / 2);
    const s = sorted(xs).slice(k, xs.length - k);
    return mean(s);
  }, { min: 2, max: 2 });

  // ---- order statistics ----
  def('LARGE', function (a) { return kth(nums([a[0]]), num(a[1]), true); }, { scalar: true, arrayArgs: [0], min: 2, max: 2 });
  def('SMALL', function (a) { return kth(nums([a[0]]), num(a[1]), false); }, { scalar: true, arrayArgs: [0], min: 2, max: 2 });
  def('PERCENTILE.INC', function (a) { return pctInc(nums([a[0]]), num(a[1])); }, { scalar: true, arrayArgs: [0], min: 2, max: 2 });
  def('PERCENTILE.EXC', function (a) { return pctExc(nums([a[0]]), num(a[1])); }, { scalar: true, arrayArgs: [0], min: 2, max: 2 });
  def('QUARTILE.INC', function (a) { return quartInc(nums([a[0]]), num(a[1])); }, { scalar: true, arrayArgs: [0], min: 2, max: 2 });
  def('QUARTILE.EXC', function (a) { return quartExc(nums([a[0]]), num(a[1])); }, { scalar: true, arrayArgs: [0], min: 2, max: 2 });
  alias('PERCENTILE', 'PERCENTILE.INC'); alias('QUARTILE', 'QUARTILE.INC');

  function rankArgs(a) {
    const x = num(a[0]);
    const ref = a[1];
    if (ref instanceof OX.FormulaError) throw ref;
    const xs = nums([ref]);
    const asc = FH.isMissing(a[2]) ? false : num(a[2]) !== 0;
    let less = 0, greater = 0, eq = 0;
    xs.forEach(function (v) { if (v === x) eq++; else if (v < x) less++; else greater++; });
    if (!eq) throw Err.NA;
    return { first: (asc ? less : greater) + 1, eq: eq };
  }
  def('RANK.EQ', function (a) { return rankArgs(a).first; }, { scalar: true, arrayArgs: [1], min: 2, max: 3 });
  alias('RANK', 'RANK.EQ');
  def('RANK.AVG', function (a) { const r = rankArgs(a); return r.first + (r.eq - 1) / 2; }, { scalar: true, arrayArgs: [1], min: 2, max: 3 });

  function percentRank(a, inclusive) {
    const xs = sorted(nums([a[0]]));
    const x = num(a[1]);
    const sig = FH.isMissing(a[2]) ? 3 : Math.trunc(num(a[2]));
    if (sig < 1) throw Err.NUM;
    const n = xs.length;
    if (!n) throw Err.NUM;
    if (x < xs[0] || x > xs[n - 1]) throw Err.NA;
    let res;
    if (n === 1) res = 1;
    else {
      let i = 0;
      while (i < n && xs[i] < x) i++;
      if (xs[i] === x) res = inclusive ? i / (n - 1) : (i + 1) / (n + 1);
      else {
        // xs[i-1] < x < xs[i]
        const f = (x - xs[i - 1]) / (xs[i] - xs[i - 1]);
        res = inclusive ? (i - 1 + f) / (n - 1) : (i + f) / (n + 1);
      }
    }
    const p = Math.pow(10, sig);
    return Math.floor(OX.round15(res * p)) / p;
  }
  def('PERCENTRANK.INC', function (a) { return percentRank(a, true); }, { scalar: true, arrayArgs: [0], min: 2, max: 3 });
  def('PERCENTRANK.EXC', function (a) { return percentRank(a, false); }, { scalar: true, arrayArgs: [0], min: 2, max: 3 });
  alias('PERCENTRANK', 'PERCENTRANK.INC');

  def('FREQUENCY', function (a) {
    const data = nums([a[0]]);
    const bins = nums([a[1]]);
    const order = bins.map(function (b, i) { return i; }).sort(function (i, j) { return bins[i] - bins[j] || i - j; });
    const counts = new Array(bins.length + 1).fill(0);
    const sb = order.map(function (i) { return bins[i]; });
    data.forEach(function (x) {
      // first sorted bin >= x
      let lo = 0, hi = sb.length;
      while (lo < hi) { const m = (lo + hi) >> 1; if (sb[m] < x) lo = m + 1; else hi = m; }
      if (lo === sb.length) counts[bins.length]++;
      else counts[order[lo]]++;
    });
    return counts.map(function (c) { return [c]; });
  }, { min: 2, max: 2 });

  def('PROB', function (a) {
    const xm = FH.flatten(a[0]), pm = FH.flatten(a[1]);
    if (xm.length !== pm.length) throw Err.NA;
    const lo = num(a[2]), hi = FH.isMissing(a[3]) ? lo : num(a[3]);
    let total = 0, s = 0;
    for (let i = 0; i < xm.length; i++) {
      const x = xm[i], p = pm[i];
      if (x instanceof OX.FormulaError) throw x;
      if (p instanceof OX.FormulaError) throw p;
      if (typeof p !== 'number' || typeof x !== 'number') continue;
      if (p < 0 || p > 1) throw Err.NUM;
      total += p;
      if (x >= lo && x <= hi) s += p;
    }
    if (Math.abs(total - 1) > 1e-7) throw Err.NUM;
    return s;
  }, { min: 3, max: 4 });

  // ---- paired data ----
  function pairData(a1, a2) {
    if (a1 instanceof OX.FormulaError) throw a1;
    if (a2 instanceof OX.FormulaError) throw a2;
    const x = FH.flatten(a1), y = FH.flatten(a2);
    if (x.length !== y.length) throw Err.NA;
    const xs = [], ys = [];
    for (let i = 0; i < x.length; i++) {
      if (x[i] instanceof OX.FormulaError) throw x[i];
      if (y[i] instanceof OX.FormulaError) throw y[i];
      if (typeof x[i] === 'number' && typeof y[i] === 'number') { xs.push(x[i]); ys.push(y[i]); }
    }
    return { x: xs, y: ys };
  }
  function moments(d) {
    const n = d.x.length;
    if (!n) throw Err.DIV0;
    const mx = sum(d.x) / n, my = sum(d.y) / n;
    let sxx = 0, syy = 0, sxy = 0;
    for (let i = 0; i < n; i++) {
      const dx = d.x[i] - mx, dy = d.y[i] - my;
      sxx += dx * dx; syy += dy * dy; sxy += dx * dy;
    }
    return { n: n, mx: mx, my: my, sxx: sxx, syy: syy, sxy: sxy };
  }
  function correl(a) {
    const m = moments(pairData(a[0], a[1]));
    if (m.sxx === 0 || m.syy === 0) throw Err.DIV0;
    return m.sxy / Math.sqrt(m.sxx * m.syy);
  }
  def('CORREL', correl, { min: 2, max: 2 });
  def('PEARSON', correl, { min: 2, max: 2 });
  def('RSQ', function (a) { const r = correl(a); return r * r; }, { min: 2, max: 2 });
  def('COVARIANCE.P', function (a) { const m = moments(pairData(a[0], a[1])); return m.sxy / m.n; }, { min: 2, max: 2 });
  alias('COVAR', 'COVARIANCE.P');
  def('COVARIANCE.S', function (a) { const m = moments(pairData(a[0], a[1])); if (m.n < 2) throw Err.DIV0; return m.sxy / (m.n - 1); }, { min: 2, max: 2 });
  function slopeOf(a) {
    const m = moments(pairData(a[1], a[0])); // known_y's first, known_x's second
    if (m.sxx === 0) throw Err.DIV0;
    return { m: m, slope: m.sxy / m.sxx };
  }
  def('SLOPE', function (a) { return slopeOf(a).slope; }, { min: 2, max: 2 });
  def('INTERCEPT', function (a) { const r = slopeOf(a); return r.m.my - r.slope * r.m.mx; }, { min: 2, max: 2 });
  def('STEYX', function (a) {
    const m = moments(pairData(a[1], a[0]));
    if (m.n < 3 || m.sxx === 0) throw Err.DIV0;
    return Math.sqrt((m.syy - m.sxy * m.sxy / m.sxx) / (m.n - 2));
  }, { min: 2, max: 2 });
  def('FORECAST.LINEAR', function (a) {
    const x = num(a[0]);
    const r = slopeOf([a[1], a[2]]);
    return r.m.my - r.slope * r.m.mx + r.slope * x;
  }, { scalar: true, arrayArgs: [1, 2], min: 3, max: 3 });
  alias('FORECAST', 'FORECAST.LINEAR');

  // ---- linear regression (LINEST/LOGEST/TREND/GROWTH) ----
  function numMatrix(v) {
    if (v instanceof OX.FormulaError) throw v;
    const m = FH.matrix(v);
    return m.map(function (row) {
      return row.map(function (x) {
        if (x instanceof OX.FormulaError) throw x;
        if (typeof x !== 'number') throw Err.VALUE;
        return x;
      });
    });
  }
  /** Parse known_y / known_x into y (n) and X (n x k) plus orientation. */
  function regData(yArg, xArg, logY) {
    const ym = numMatrix(yArg);
    const R = ym.length, C = ym[0].length;
    let y = [], X = [], orient = R === 1 && C > 1 ? 'row' : (C === 1 ? 'col' : 'mat');
    ym.forEach(function (row) { row.forEach(function (v) { y.push(v); }); });
    const n = y.length;
    if (logY) y = y.map(function (v) { if (v <= 0) throw Err.NUM; return Math.log(v); });
    if (FH.isMissing(xArg)) {
      for (let i = 0; i < n; i++) X.push([i + 1]);
      return { y: y, X: X, k: 1, n: n, orient: orient };
    }
    const xm = numMatrix(xArg);
    const xr = xm.length, xc = xm[0].length;
    let k;
    if (orient === 'col' && xr === n) {
      k = xc;
      for (let i = 0; i < n; i++) X.push(xm[i].slice());
    } else if (orient === 'row' && xc === n) {
      k = xr;
      for (let i = 0; i < n; i++) { const r = []; for (let j = 0; j < k; j++) r.push(xm[j][i]); X.push(r); }
    } else if (xr * xc === n && (xr === 1 || xc === 1 || (xr === R && xc === C))) {
      k = 1;
      const fx = [];
      xm.forEach(function (row) { row.forEach(function (v) { fx.push(v); }); });
      for (let i = 0; i < n; i++) X.push([fx[i]]);
    } else throw Err.REF;
    return { y: y, X: X, k: k, n: n, orient: orient };
  }
  /** Least squares via the sweep operator on (centred) normal equations. */
  function regress(d, useConst) {
    const n = d.n, k = d.k, X = d.X, y = d.y;
    const mx = new Array(k).fill(0);
    let my = 0;
    if (useConst) {
      for (let i = 0; i < n; i++) { my += y[i]; for (let j = 0; j < k; j++) mx[j] += X[i][j]; }
      my /= n; for (let j = 0; j < k; j++) mx[j] /= n;
    }
    // augmented cross-product matrix (k+1)x(k+1)
    const A = [];
    for (let i = 0; i <= k; i++) A.push(new Array(k + 1).fill(0));
    for (let r = 0; r < n; r++) {
      const v = [];
      for (let j = 0; j < k; j++) v.push(X[r][j] - mx[j]);
      v.push(y[r] - my);
      for (let i = 0; i <= k; i++) for (let j = 0; j <= k; j++) A[i][j] += v[i] * v[j];
    }
    const diag = A.map(function (row, i) { return row[i]; });
    const sst = A[k][k];
    const dropped = new Array(k).fill(false);
    for (let p = 0; p < k; p++) {
      const dd = A[p][p];
      if (!(Math.abs(dd) > 1e-13 * Math.max(diag[p], 1e-300)) || diag[p] === 0) { dropped[p] = true; continue; }
      for (let i = 0; i <= k; i++) {
        if (i === p) continue;
        for (let j = 0; j <= k; j++) { if (j !== p) A[i][j] -= A[i][p] * A[p][j] / dd; }
      }
      for (let i = 0; i <= k; i++) { if (i !== p) { A[i][p] /= dd; A[p][i] /= dd; } }
      A[p][p] = -1 / dd;
    }
    const coef = [];
    for (let j = 0; j < k; j++) coef.push(dropped[j] ? 0 : A[j][k]);
    let b = 0;
    if (useConst) { b = my; for (let j = 0; j < k; j++) b -= coef[j] * mx[j]; }
    const ssresid = Math.max(0, A[k][k]);
    const kEff = dropped.filter(function (x) { return !x; }).length;
    return { coef: coef, b: b, A: A, dropped: dropped, ssresid: ssresid, sst: sst, kEff: kEff, mx: mx, n: n, k: k, useConst: useConst };
  }
  function linestResult(d, useConst, stats, logMode) {
    const r = regress(d, useConst);
    const k = d.k;
    const row1 = [];
    for (let j = k - 1; j >= 0; j--) row1.push(logMode ? Math.exp(r.coef[j]) : r.coef[j]);
    row1.push(logMode ? Math.exp(r.b) : r.b);
    if (!stats) return [row1];
    const df = r.n - r.kEff - (useConst ? 1 : 0);
    const ssreg = r.sst - r.ssresid;
    const NA = Err.NA;
    const fill = function (a, b) { const row = [a, b]; while (row.length < k + 1) row.push(NA); return row.slice(0, k + 1); };
    if (df < 0) throw Err.NUM;
    const sey2 = df > 0 ? r.ssresid / df : NaN;
    const sey = Math.sqrt(sey2);
    const row2 = [];
    for (let j = k - 1; j >= 0; j--) row2.push(r.dropped[j] ? 0 : (df > 0 ? Math.sqrt(-r.A[j][j] * sey2) : Err.NUM));
    if (useConst) {
      // var(b) = sey2 * (1/n + mx' (Xc'Xc)^-1 mx)
      let q = 1 / r.n;
      for (let i = 0; i < k; i++) for (let j = 0; j < k; j++) if (!r.dropped[i] && !r.dropped[j]) q += r.mx[i] * -r.A[i][j] * r.mx[j];
      row2.push(df > 0 ? Math.sqrt(q * sey2) : Err.NUM);
    } else row2.push(NA);
    const r2 = r.sst === 0 ? Err.NUM : ssreg / r.sst;
    const F = df > 0 && r.kEff > 0 ? (r.ssresid === 0 ? Err.NUM : (ssreg / r.kEff) / (r.ssresid / df)) : Err.NUM;
    const out = [row1, row2, fill(r2, df > 0 ? sey : Err.NUM), fill(F, df), fill(ssreg, r.ssresid)];
    return out;
  }
  def('LINEST', function (a) {
    const d = regData(a[0], a[1], false);
    return linestResult(d, FH.isMissing(a[2]) ? true : bool(a[2]), FH.isMissing(a[3]) ? false : bool(a[3]), false);
  }, { min: 1, max: 4 });
  def('LOGEST', function (a) {
    const d = regData(a[0], a[1], true);
    return linestResult(d, FH.isMissing(a[2]) ? true : bool(a[2]), FH.isMissing(a[3]) ? false : bool(a[3]), true);
  }, { min: 1, max: 4 });
  function trend(a, logMode) {
    const d = regData(a[0], a[1], logMode);
    const useConst = FH.isMissing(a[3]) ? true : bool(a[3]);
    const r = regress(d, useConst);
    const pred = function (xs) {
      let v = r.b;
      for (let j = 0; j < d.k; j++) v += r.coef[j] * xs[j];
      return logMode ? Math.exp(v) : v;
    };
    let nx;
    if (FH.isMissing(a[2])) {
      if (FH.isMissing(a[1])) {
        const dims = FH.dims(a[0]);
        nx = [];
        let c = 1;
        for (let i = 0; i < dims[0]; i++) { const row = []; for (let j = 0; j < dims[1]; j++) row.push(c++); nx.push(row); }
      } else nx = numMatrix(a[1]);
    } else nx = numMatrix(a[2]);
    if (d.k === 1) return nx.map(function (row) { return row.map(function (x) { return pred([x]); }); });
    if (d.orient === 'col') {
      if (nx[0].length !== d.k) throw Err.REF;
      return nx.map(function (row) { return [pred(row)]; });
    }
    if (nx.length !== d.k) throw Err.REF;
    const out = [];
    for (let j = 0; j < nx[0].length; j++) { const xs = []; for (let i = 0; i < d.k; i++) xs.push(nx[i][j]); out.push(pred(xs)); }
    return [out];
  }
  def('TREND', function (a) { return trend(a, false); }, { min: 1, max: 4 });
  def('GROWTH', function (a) { return trend(a, true); }, { min: 1, max: 4 });

  // =====================================================================
  // Distributions
  // =====================================================================
  function opts(min, max) { return { scalar: true, min: min, max: max }; }
  function cum(v) { return bool(v); }

  // ---- normal ----
  function normDist(a) {
    const x = num(a[0]), m = num(a[1]), sd = num(a[2]), c = cum(a[3]);
    if (sd <= 0) throw Err.NUM;
    const z = (x - m) / sd;
    return c ? normCdf(z) : normPdf(z) / sd;
  }
  def('NORM.DIST', normDist, opts(4, 4));
  def('NORMDIST', normDist, opts(4, 4));
  function normInvF(a) {
    const p = num(a[0]), m = num(a[1]), sd = num(a[2]);
    if (p <= 0 || p >= 1 || sd <= 0) throw Err.NUM;
    return m + sd * normInv(p);
  }
  def('NORM.INV', normInvF, opts(3, 3));
  def('NORMINV', normInvF, opts(3, 3));
  def('NORM.S.DIST', function (a) { const z = num(a[0]); return cum(a[1]) ? normCdf(z) : normPdf(z); }, opts(2, 2));
  def('NORMSDIST', function (a) { return normCdf(num(a[0])); }, opts(1, 1));
  function normSInv(a) { const p = num(a[0]); if (p <= 0 || p >= 1) throw Err.NUM; return normInv(p); }
  def('NORM.S.INV', normSInv, opts(1, 1));
  def('NORMSINV', normSInv, opts(1, 1));
  def('PHI', function (a) { return normPdf(num(a[0])); }, opts(1, 1));
  def('GAUSS', function (a) { const z = num(a[0]); return z < 0 ? -(0.5 - normCdf(z)) : 0.5 - normCdf(-z); }, opts(1, 1));
  def('FISHER', function (a) { const x = num(a[0]); if (x <= -1 || x >= 1) throw Err.NUM; return 0.5 * Math.log((1 + x) / (1 - x)); }, opts(1, 1));
  def('FISHERINV', function (a) { const y = num(a[0]); const e = Math.exp(2 * y); return (e - 1) / (e + 1); }, opts(1, 1));

  // ---- lognormal ----
  def('LOGNORM.DIST', function (a) {
    const x = num(a[0]), m = num(a[1]), sd = num(a[2]), c = cum(a[3]);
    if (x <= 0 || sd <= 0) throw Err.NUM;
    const z = (Math.log(x) - m) / sd;
    return c ? normCdf(z) : normPdf(z) / (x * sd);
  }, opts(4, 4));
  def('LOGNORMDIST', function (a) {
    const x = num(a[0]), m = num(a[1]), sd = num(a[2]);
    if (x <= 0 || sd <= 0) throw Err.NUM;
    return normCdf((Math.log(x) - m) / sd);
  }, opts(3, 3));
  function logInv(a) {
    const p = num(a[0]), m = num(a[1]), sd = num(a[2]);
    if (p <= 0 || p >= 1 || sd <= 0) throw Err.NUM;
    return Math.exp(m + sd * normInv(p));
  }
  def('LOGNORM.INV', logInv, opts(3, 3));
  def('LOGINV', logInv, opts(3, 3));

  // ---- binomial family ----
  function binomDist(a) {
    const k = Math.trunc(num(a[0])), n = Math.trunc(num(a[1])), p = num(a[2]), c = cum(a[3]);
    if (k < 0 || k > n || p < 0 || p > 1) throw Err.NUM;
    return c ? binomCdf(k, n, p) : binomPmf(k, n, p);
  }
  def('BINOM.DIST', binomDist, opts(4, 4));
  def('BINOMDIST', binomDist, opts(4, 4));
  def('BINOM.DIST.RANGE', function (a) {
    const n = Math.trunc(num(a[0])), p = num(a[1]), s = Math.trunc(num(a[2]));
    const s2 = FH.isMissing(a[3]) ? s : Math.trunc(num(a[3]));
    if (n < 0 || p < 0 || p > 1 || s < 0 || s > n || s2 < s || s2 > n) throw Err.NUM;
    if (s2 - s >= 1e7) throw Err.NUM; // more than 10 million terms: #NUM!, not a frozen sheet
    let t = 0;
    for (let k = s; k <= s2; k++) t += binomPmf(k, n, p);
    return t;
  }, opts(3, 4));
  function binomInv(a) {
    const n = Math.trunc(num(a[0])), p = num(a[1]), alpha = num(a[2]);
    if (n < 0 || p < 0 || p > 1 || alpha < 0 || alpha > 1) throw Err.NUM;
    let c = 0;
    for (let k = 0; k <= n; k++) {
      if (k >= 1e7) throw Err.NUM; // more than 10 million steps: #NUM!, not a frozen sheet
      c += binomPmf(k, n, p);
      if (c >= alpha * (1 - 1e-15)) return k;
    }
    return n;
  }
  def('BINOM.INV', binomInv, opts(3, 3));
  def('CRITBINOM', binomInv, opts(3, 3));
  function negBinom(a, cumulative) {
    const f = Math.trunc(num(a[0])), s = Math.trunc(num(a[1])), p = num(a[2]);
    if (p < 0 || p > 1 || f < 0 || s < 1) throw Err.NUM;
    if (cumulative) return ibeta(p, s, f + 1, 1 - p);
    if (p === 0) return 0;
    if (p === 1) return f === 0 ? 1 : 0;
    return Math.exp(lnComb(f + s - 1, s - 1) + s * Math.log(p) + f * Math.log1p(-p));
  }
  def('NEGBINOM.DIST', function (a) { return negBinom(a, cum(a[3])); }, opts(4, 4));
  def('NEGBINOMDIST', function (a) { return negBinom(a, false); }, opts(3, 3));
  function hypgeom(a, cumulative) {
    const k = Math.trunc(num(a[0])), n = Math.trunc(num(a[1])), M = Math.trunc(num(a[2])), N = Math.trunc(num(a[3]));
    if (k < 0 || k > n || k > M || n <= 0 || n > N || M <= 0 || M > N || N <= 0 || k < n - N + M) throw Err.NUM;
    const pmf = function (x) { return Math.exp(lnComb(M, x) + lnComb(N - M, n - x) - lnComb(N, n)); };
    if (!cumulative) return pmf(k);
    let s = 0;
    const start = Math.max(0, n - N + M);
    if (k - start >= 1e7) throw Err.NUM; // more than 10 million terms: #NUM!, not a frozen sheet
    for (let x = start; x <= k; x++) s += pmf(x);
    return Math.min(1, s);
  }
  def('HYPGEOM.DIST', function (a) { return hypgeom(a, cum(a[4])); }, opts(5, 5));
  def('HYPGEOMDIST', function (a) { return hypgeom(a, false); }, opts(4, 4));

  // ---- Poisson / exponential / Weibull ----
  function poisson(a) {
    const k = Math.trunc(num(a[0])), m = num(a[1]), c = cum(a[2]);
    if (k < 0 || m < 0) throw Err.NUM;
    if (!c) return poissonPmf(k, m);
    if (m === 0) return 1;
    return gammaQ(k + 1, m);
  }
  def('POISSON.DIST', poisson, opts(3, 3));
  def('POISSON', poisson, opts(3, 3));
  function expon(a) {
    const x = num(a[0]), l = num(a[1]), c = cum(a[2]);
    if (x < 0 || l <= 0) throw Err.NUM;
    return c ? -Math.expm1(-l * x) : l * Math.exp(-l * x);
  }
  def('EXPON.DIST', expon, opts(3, 3));
  def('EXPONDIST', expon, opts(3, 3));
  function weibull(a) {
    const x = num(a[0]), al = num(a[1]), be = num(a[2]), c = cum(a[3]);
    if (x < 0 || al <= 0 || be <= 0) throw Err.NUM;
    const t = Math.pow(x / be, al);
    return c ? -Math.expm1(-t) : al / Math.pow(be, al) * Math.pow(x, al - 1) * Math.exp(-t);
  }
  def('WEIBULL.DIST', weibull, opts(4, 4));
  def('WEIBULL', weibull, opts(4, 4));

  // ---- gamma ----
  def('GAMMA', function (a) {
    const x = num(a[0]);
    if (x === Math.floor(x) && x <= 0) throw Err.NUM;
    return FH.checkNum(gamma(x));
  }, opts(1, 1));
  function gammaLnF(a) { const x = num(a[0]); if (x <= 0) throw Err.NUM; return gammaln(x); }
  def('GAMMALN', gammaLnF, opts(1, 1));
  def('GAMMALN.PRECISE', gammaLnF, opts(1, 1));
  function gammaDist(a) {
    const x = num(a[0]), al = num(a[1]), be = num(a[2]), c = cum(a[3]);
    if (x < 0 || al <= 0 || be <= 0) throw Err.NUM;
    return c ? gammaP(al, x / be) : gammaPdf(x, al, be);
  }
  def('GAMMA.DIST', gammaDist, opts(4, 4));
  def('GAMMADIST', gammaDist, opts(4, 4));
  function gammaInv(a) {
    const p = num(a[0]), al = num(a[1]), be = num(a[2]);
    if (p < 0 || p >= 1 || al <= 0 || be <= 0) throw Err.NUM;
    if (p === 0) return 0;
    return be * solve(function (x) { return gammaP(al, x); }, p, 0, Math.max(1, al), true, true);
  }
  def('GAMMA.INV', gammaInv, opts(3, 3));
  def('GAMMAINV', gammaInv, opts(3, 3));

  // ---- chi-squared ----
  function chiDf(v) { const df = Math.trunc(num(v)); if (df < 1 || df > 1e10) throw Err.NUM; return df; }
  def('CHISQ.DIST', function (a) {
    const x = num(a[0]), df = chiDf(a[1]), c = cum(a[2]);
    if (x < 0) throw Err.NUM;
    return c ? gammaP(df / 2, x / 2) : gammaPdf(x, df / 2, 2);
  }, opts(3, 3));
  function chiRt(a) { const x = num(a[0]), df = chiDf(a[1]); if (x < 0) throw Err.NUM; return gammaQ(df / 2, x / 2); }
  def('CHISQ.DIST.RT', chiRt, opts(2, 2));
  def('CHIDIST', chiRt, opts(2, 2));
  def('CHISQ.INV', function (a) {
    const p = num(a[0]), df = chiDf(a[1]);
    if (p < 0 || p >= 1) throw Err.NUM;
    if (p === 0) return 0;
    return 2 * solve(function (x) { return gammaP(df / 2, x); }, p, 0, df, true, true);
  }, opts(2, 2));
  function chiInvRt(a) {
    const p = num(a[0]), df = chiDf(a[1]);
    if (p <= 0 || p > 1) throw Err.NUM;
    if (p === 1) return 0;
    return 2 * solve(function (x) { return gammaQ(df / 2, x); }, p, 0, df, false, true);
  }
  def('CHISQ.INV.RT', chiInvRt, opts(2, 2));
  def('CHIINV', chiInvRt, opts(2, 2));
  function chiTest(a) {
    const am = FH.matrix(a[0]), em = FH.matrix(a[1]);
    const R = am.length, C = am[0].length;
    if (em.length !== R || em[0].length !== C) throw Err.NA;
    let chi = 0;
    for (let i = 0; i < R; i++) for (let j = 0; j < C; j++) {
      const x = am[i][j], e = em[i][j];
      if (x instanceof OX.FormulaError) throw x;
      if (e instanceof OX.FormulaError) throw e;
      if (typeof x !== 'number' || typeof e !== 'number') continue;
      if (e === 0) throw Err.DIV0;
      chi += (x - e) * (x - e) / e;
    }
    const df = R > 1 && C > 1 ? (R - 1) * (C - 1) : R * C - 1;
    if (df < 1) throw Err.NA;
    if (chi < 0) throw Err.NUM;
    return gammaQ(df / 2, chi / 2);
  }
  def('CHISQ.TEST', chiTest, { min: 2, max: 2 });
  def('CHITEST', chiTest, { min: 2, max: 2 });

  // ---- Student t ----
  function tDf(v) { const df = Math.trunc(num(v)); if (df < 1) throw Err.NUM; return df; }
  def('T.DIST', function (a) {
    const x = num(a[0]), df = tDf(a[1]), c = cum(a[2]);
    return c ? tCdf(x, df) : tPdf(x, df);
  }, opts(3, 3));
  def('T.DIST.2T', function (a) { const x = num(a[0]), df = tDf(a[1]); if (x < 0) throw Err.NUM; return t2Tail(x, df); }, opts(2, 2));
  def('T.DIST.RT', function (a) {
    const x = num(a[0]), df = tDf(a[1]);
    return x >= 0 ? 0.5 * t2Tail(x, df) : 1 - 0.5 * t2Tail(x, df);
  }, opts(2, 2));
  def('TDIST', function (a) {
    const x = num(a[0]), df = tDf(a[1]), tails = Math.trunc(num(a[2]));
    if (x < 0 || (tails !== 1 && tails !== 2)) throw Err.NUM;
    return tails === 2 ? t2Tail(x, df) : 0.5 * t2Tail(x, df);
  }, opts(3, 3));
  def('T.INV', function (a) {
    const p = num(a[0]), df = tDf(a[1]);
    if (p <= 0 || p >= 1) throw Err.NUM;
    if (p === 0.5) return 0;
    const t = tInv2T(2 * Math.min(p, 1 - p), df);
    return p < 0.5 ? -t : t;
  }, opts(2, 2));
  function tInv2(a) {
    const p = num(a[0]), df = tDf(a[1]);
    if (p <= 0 || p > 1) throw Err.NUM;
    return tInv2T(p, df);
  }
  def('T.INV.2T', tInv2, opts(2, 2));
  def('TINV', tInv2, opts(2, 2));
  function tTest(a) {
    const tails = Math.trunc(num(a[2])), type = Math.trunc(num(a[3]));
    if ((tails !== 1 && tails !== 2) || type < 1 || type > 3) throw Err.NUM;
    let t, df;
    if (type === 1) {
      const d = pairData(a[0], a[1]);
      const diffs = d.x.map(function (x, i) { return x - d.y[i]; });
      const n = diffs.length;
      if (n < 2) throw Err.DIV0;
      const sd = Math.sqrt(variance(diffs, true));
      if (sd === 0) throw Err.DIV0;
      t = mean(diffs) / (sd / Math.sqrt(n));
      df = n - 1;
    } else {
      const x = nums([a[0]]), y = nums([a[1]]);
      const n1 = x.length, n2 = y.length;
      if (n1 < 2 || n2 < 2) throw Err.DIV0;
      const v1 = variance(x, true), v2 = variance(y, true), d = mean(x) - mean(y);
      if (type === 2) {
        df = n1 + n2 - 2;
        const sp = ((n1 - 1) * v1 + (n2 - 1) * v2) / df;
        if (sp === 0) throw Err.DIV0;
        t = d / Math.sqrt(sp * (1 / n1 + 1 / n2));
      } else {
        const s1 = v1 / n1, s2 = v2 / n2;
        if (s1 + s2 === 0) throw Err.DIV0;
        t = d / Math.sqrt(s1 + s2);
        df = (s1 + s2) * (s1 + s2) / (s1 * s1 / (n1 - 1) + s2 * s2 / (n2 - 1));
      }
    }
    return tails * 0.5 * t2Tail(t, df);
  }
  def('T.TEST', tTest, { min: 4, max: 4 });
  def('TTEST', tTest, { min: 4, max: 4 });

  // ---- F ----
  function fDfs(a1, a2) {
    const d1 = Math.trunc(num(a1)), d2 = Math.trunc(num(a2));
    if (d1 < 1 || d2 < 1 || d1 >= 1e10 || d2 >= 1e10) throw Err.NUM;
    return [d1, d2];
  }
  def('F.DIST', function (a) {
    const x = num(a[0]), d = fDfs(a[1], a[2]), c = cum(a[3]);
    if (x < 0) throw Err.NUM;
    return c ? fCdf(x, d[0], d[1]) : fPdf(x, d[0], d[1]);
  }, opts(4, 4));
  function fRt(a) { const x = num(a[0]), d = fDfs(a[1], a[2]); if (x < 0) throw Err.NUM; return fUpper(x, d[0], d[1]); }
  def('F.DIST.RT', fRt, opts(3, 3));
  def('FDIST', fRt, opts(3, 3));
  def('F.INV', function (a) {
    const p = num(a[0]), d = fDfs(a[1], a[2]);
    if (p < 0 || p >= 1) throw Err.NUM;
    if (p === 0) return 0;
    return solve(function (x) { return fCdf(x, d[0], d[1]); }, p, 0, 1, true, true);
  }, opts(3, 3));
  function fInvRt(a) {
    const p = num(a[0]), d = fDfs(a[1], a[2]);
    if (p <= 0 || p > 1) throw Err.NUM;
    if (p === 1) return 0;
    return solve(function (x) { return fUpper(x, d[0], d[1]); }, p, 0, 1, false, true);
  }
  def('F.INV.RT', fInvRt, opts(3, 3));
  def('FINV', fInvRt, opts(3, 3));
  function fTest(a) {
    const x = nums([a[0]]), y = nums([a[1]]);
    if (x.length < 2 || y.length < 2) throw Err.DIV0;
    const v1 = variance(x, true), v2 = variance(y, true);
    if (v1 === 0 || v2 === 0) throw Err.DIV0;
    const f = v1 / v2, d1 = x.length - 1, d2 = y.length - 1;
    return Math.min(1, 2 * Math.min(fCdf(f, d1, d2), fUpper(f, d1, d2)));
  }
  def('F.TEST', fTest, { min: 2, max: 2 });
  def('FTEST', fTest, { min: 2, max: 2 });

  // ---- beta ----
  function betaBounds(a, i) {
    const A = FH.isMissing(a[i]) ? 0 : num(a[i]), B = FH.isMissing(a[i + 1]) ? 1 : num(a[i + 1]);
    if (A >= B) throw Err.NUM;
    return [A, B];
  }
  def('BETA.DIST', function (a) {
    const x = num(a[0]), al = num(a[1]), be = num(a[2]), c = cum(a[3]);
    const ab = betaBounds(a, 4);
    if (al <= 0 || be <= 0 || x < ab[0] || x > ab[1]) throw Err.NUM;
    const w = ab[1] - ab[0], t = (x - ab[0]) / w;
    return c ? ibeta(t, al, be, (ab[1] - x) / w) : betaPdf(t, al, be) / w;
  }, opts(4, 6));
  def('BETADIST', function (a) {
    const x = num(a[0]), al = num(a[1]), be = num(a[2]);
    const ab = betaBounds(a, 3);
    if (al <= 0 || be <= 0 || x < ab[0] || x > ab[1]) throw Err.NUM;
    const w = ab[1] - ab[0];
    return ibeta((x - ab[0]) / w, al, be, (ab[1] - x) / w);
  }, opts(3, 5));
  function betaInv(a) {
    const p = num(a[0]), al = num(a[1]), be = num(a[2]);
    const ab = betaBounds(a, 3);
    if (p <= 0 || p > 1 || al <= 0 || be <= 0) throw Err.NUM;
    const t = p === 1 ? 1 : solve(function (x) { return ibeta(x, al, be); }, p, 0, 1, true, false);
    return ab[0] + t * (ab[1] - ab[0]);
  }
  def('BETA.INV', betaInv, opts(3, 5));
  def('BETAINV', betaInv, opts(3, 5));

  // ---- confidence & z-test ----
  function confNorm(a) {
    const al = num(a[0]), sd = num(a[1]), n = Math.trunc(num(a[2]));
    if (al <= 0 || al >= 1 || sd <= 0 || n < 1) throw Err.NUM;
    return normInv(1 - al / 2) * sd / Math.sqrt(n);
  }
  def('CONFIDENCE.NORM', confNorm, opts(3, 3));
  def('CONFIDENCE', confNorm, opts(3, 3));
  def('CONFIDENCE.T', function (a) {
    const al = num(a[0]), sd = num(a[1]), n = Math.trunc(num(a[2]));
    if (al <= 0 || al >= 1 || sd <= 0 || n < 1) throw Err.NUM;
    if (n === 1) throw Err.DIV0;
    return tInv2T(al, n - 1) * sd / Math.sqrt(n);
  }, opts(3, 3));
  function zTest(a) {
    const xs = nums([a[0]]), x = num(a[1]);
    const n = xs.length;
    if (!n) throw Err.NA;
    const sigma = FH.isMissing(a[2]) ? Math.sqrt(variance(xs, true)) : num(a[2]);
    if (sigma <= 0) throw sigma === 0 ? Err.DIV0 : Err.NUM;
    return 1 - normCdf((mean(xs) - x) / (sigma / Math.sqrt(n)));
  }
  def('Z.TEST', zTest, { scalar: true, arrayArgs: [0], min: 2, max: 3 });
  def('ZTEST', zTest, { scalar: true, arrayArgs: [0], min: 2, max: 3 });
})(globalThis.OX = globalThis.OX || {});
