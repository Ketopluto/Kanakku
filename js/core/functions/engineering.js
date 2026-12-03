/* Engineering functions: base conversions, bitwise ops, ERF family, DELTA/GESTEP, CONVERT and complex numbers. */
(function (OX) {
  'use strict';
  const FH = OX.FH, def = FH.def;
  const Err = OX.Err;
  const num = FH.num;
  function opts(min, max) { return { scalar: true, min: min, max: max }; }

  // =====================================================================
  // Base conversions (10-digit two's complement)
  // =====================================================================
  const BASES = { BIN: { radix: 2, bits: 10 }, OCT: { radix: 8, bits: 30 }, HEX: { radix: 16, bits: 40 } };
  function srcText(v) {
    const s = FH.scalar(v);
    if (typeof s === 'boolean') throw Err.VALUE;
    if (s === null) return '';
    if (typeof s === 'number') return OX.numToString(s);
    return String(s);
  }
  function parseBase(v, from) {
    const b = BASES[from];
    const s = srcText(v);
    if (s.length > 10) throw Err.NUM;
    if (s === '') return 0;
    const re = from === 'BIN' ? /^[01]+$/ : from === 'OCT' ? /^[0-7]+$/ : /^[0-9A-Fa-f]+$/;
    if (!re.test(s)) throw Err.NUM;
    let n = parseInt(s, b.radix);
    const full = Math.pow(2, b.bits);
    if (s.length === 10 && n >= full / 2) n -= full;
    return n;
  }
  function formatBase(n, to, placesArg) {
    const b = BASES[to];
    const half = Math.pow(2, b.bits - 1);
    if (n < -half || n >= half) throw Err.NUM;
    if (n < 0) return (Math.pow(2, b.bits) + n).toString(b.radix).toUpperCase();
    let s = n.toString(b.radix).toUpperCase();
    if (!FH.isMissing(placesArg)) {
      const p = Math.trunc(num(placesArg));
      if (p <= 0 || p > 10 || s.length > p) throw Err.NUM;
      while (s.length < p) s = '0' + s;
    }
    return s;
  }
  ['BIN', 'OCT', 'HEX'].forEach(function (from) {
    def(from + '2DEC', function (a) { return parseBase(a[0], from); }, opts(1, 1));
    ['BIN', 'OCT', 'HEX'].forEach(function (to) {
      if (to === from) return;
      def(from + '2' + to, function (a) { return formatBase(parseBase(a[0], from), to, a[1]); }, opts(1, 2));
    });
    def('DEC2' + from, function (a) {
      const x = num(a[0]);
      return formatBase(Math.trunc(x), from, a[1]);
    }, opts(1, 2));
  });

  // =====================================================================
  // Bitwise (48-bit unsigned; no JS 32-bit operators)
  // =====================================================================
  const B48 = 281474976710656, B24 = 16777216;
  function bitArg(v) {
    const x = num(v);
    if (x < 0 || x >= B48 || x !== Math.floor(x)) throw Err.NUM;
    return x;
  }
  function bitwise(x, y, op) {
    const xh = Math.floor(x / B24), xl = x % B24, yh = Math.floor(y / B24), yl = y % B24;
    const f = op === 'and' ? function (p, q) { return (p & q) >>> 0; } : op === 'or' ? function (p, q) { return (p | q) >>> 0; } : function (p, q) { return (p ^ q) >>> 0; };
    return f(xh, yh) * B24 + f(xl, yl);
  }
  def('BITAND', function (a) { return bitwise(bitArg(a[0]), bitArg(a[1]), 'and'); }, opts(2, 2));
  def('BITOR', function (a) { return bitwise(bitArg(a[0]), bitArg(a[1]), 'or'); }, opts(2, 2));
  def('BITXOR', function (a) { return bitwise(bitArg(a[0]), bitArg(a[1]), 'xor'); }, opts(2, 2));
  function shift(x, s) {
    s = Math.trunc(s);
    if (Math.abs(s) > 53) throw Err.NUM;
    const r = s >= 0 ? x * Math.pow(2, s) : Math.floor(x / Math.pow(2, -s));
    if (r >= B48) throw Err.NUM;
    return r;
  }
  def('BITLSHIFT', function (a) { return shift(bitArg(a[0]), num(a[1])); }, opts(2, 2));
  def('BITRSHIFT', function (a) { return shift(bitArg(a[0]), -num(a[1])); }, opts(2, 2));

  // =====================================================================
  // DELTA / GESTEP / ERF
  // =====================================================================
  def('DELTA', function (a) { return num(a[0]) === num(a[1], 0) ? 1 : 0; }, opts(1, 2));
  def('GESTEP', function (a) { return num(a[0]) >= num(a[1], 0) ? 1 : 0; }, opts(1, 2));
  function erf(x) { return OX.Stats.erf(x); }
  function erfc(x) { return OX.Stats.erfc(x); }
  def('ERF', function (a) {
    const lo = num(a[0]);
    if (FH.isMissing(a[1])) return erf(lo);
    const hi = num(a[1]);
    return erf(hi) - erf(lo);
  }, opts(1, 2));
  def('ERF.PRECISE', function (a) { return erf(num(a[0])); }, opts(1, 1));
  def('ERFC', function (a) { return erfc(num(a[0])); }, opts(1, 1));
  def('ERFC.PRECISE', function (a) { return erfc(num(a[0])); }, opts(1, 1));

  // =====================================================================
  // CONVERT
  // =====================================================================
  // unit -> [category, factor to base unit, prefixable (true / 'bin' for binary prefixes too)]
  const U = {};
  function unit(names, cat, f, pre) { names.split(' ').forEach(function (n) { U[n] = [cat, f, pre || false]; }); }
  const IN = 0.0254, FT = 0.3048, LY = 9460730472580800, PICA = IN / 72, LBF = 4.4482216152605, SURVEY_FT = 1200 / 3937;
  // mass (gram)
  unit('g', 'mass', 1, true);
  unit('sg', 'mass', 14593.902937206);
  unit('lbm', 'mass', 453.59237);
  unit('u', 'mass', 1.660538782e-24, true);
  unit('ozm', 'mass', 28.349523125);
  unit('grain', 'mass', 0.06479891);
  unit('cwt shweight', 'mass', 45359.237);
  unit('uk_cwt lcwt hweight', 'mass', 50802.34544);
  unit('stone', 'mass', 6350.29318);
  unit('ton', 'mass', 907184.74);
  unit('uk_ton LTON brton', 'mass', 1016046.9088);
  // distance (meter)
  unit('m', 'dist', 1, true);
  unit('mi', 'dist', 1609.344);
  unit('Nmi', 'dist', 1852);
  unit('in', 'dist', IN);
  unit('ft', 'dist', FT);
  unit('yd', 'dist', 0.9144);
  unit('ang', 'dist', 1e-10, true);
  unit('ell', 'dist', 1.143);
  unit('ly', 'dist', LY, true);
  unit('parsec pc', 'dist', 3.08567758128155e16, true);
  unit('Picapt Pica', 'dist', PICA);
  unit('pica', 'dist', IN / 6);
  unit('survey_mi', 'dist', 5280 * SURVEY_FT);
  // time (second)
  unit('yr', 'time', 31557600);
  unit('day d', 'time', 86400);
  unit('hr', 'time', 3600);
  unit('mn min', 'time', 60);
  unit('sec s', 'time', 1, true);
  // pressure (pascal)
  unit('Pa p', 'pres', 1, true);
  unit('atm at', 'pres', 101325, true);
  unit('mmHg', 'pres', 101325 / 760, true);
  unit('psi', 'pres', LBF / (IN * IN));
  unit('Torr', 'pres', 101325 / 760);
  // force (newton)
  unit('N', 'force', 1, true);
  unit('dyn dy', 'force', 1e-5, true);
  unit('lbf', 'force', LBF);
  unit('pond', 'force', 0.00980665, true);
  // energy (joule)
  unit('J', 'energy', 1, true);
  unit('e', 'energy', 1e-7, true);
  unit('c', 'energy', 4.184, true);
  unit('cal', 'energy', 4.1868, true);
  unit('eV ev', 'energy', 1.602176487e-19, true);
  unit('HPh hh', 'energy', 550 * FT * LBF * 3600);
  unit('Wh wh', 'energy', 3600, true);
  unit('flb', 'energy', FT * LBF);
  unit('BTU btu', 'energy', 1055.05585262);
  // power (watt)
  unit('HP h', 'power', 550 * FT * LBF);
  unit('PS', 'power', 735.49875);
  unit('W w', 'power', 1, true);
  // magnetism (tesla)
  unit('T', 'mag', 1, true);
  unit('ga', 'mag', 1e-4, true);
  // temperature (kelvin; handled specially)
  unit('C cel', 'temp', 'C');
  unit('F fah', 'temp', 'F');
  unit('K kel', 'temp', 'K', true);
  unit('Rank', 'temp', 'Rank');
  unit('Reau', 'temp', 'Reau');
  // volume (cubic meter)
  unit('tsp', 'vol', 4.92892159375e-6);
  unit('tspm', 'vol', 5e-6);
  unit('tbs', 'vol', 1.478676478125e-5);
  unit('oz', 'vol', 2.95735295625e-5);
  unit('cup', 'vol', 2.365882365e-4);
  unit('pt us_pt', 'vol', 4.73176473e-4);
  unit('uk_pt', 'vol', 5.6826125e-4);
  unit('qt', 'vol', 9.46352946e-4);
  unit('uk_qt', 'vol', 1.1365225e-3);
  unit('gal', 'vol', 3.785411784e-3);
  unit('uk_gal', 'vol', 4.54609e-3);
  unit('l L lt', 'vol', 1e-3, true);
  unit('ang3 ang^3', 'vol', 1e-30, true);
  unit('barrel', 'vol', 0.158987294928);
  unit('bushel', 'vol', 0.03523907016688);
  unit('ft3 ft^3', 'vol', FT * FT * FT);
  unit('in3 in^3', 'vol', IN * IN * IN);
  unit('ly3 ly^3', 'vol', LY * LY * LY, true);
  unit('m3 m^3', 'vol', 1, true);
  unit('mi3 mi^3', 'vol', Math.pow(1609.344, 3));
  unit('yd3 yd^3', 'vol', Math.pow(0.9144, 3));
  unit('Nmi3 Nmi^3', 'vol', Math.pow(1852, 3));
  unit('Picapt3 Picapt^3 Pica3 Pica^3', 'vol', Math.pow(PICA, 3));
  unit('GRT regton', 'vol', 2.8316846592);
  unit('MTON', 'vol', 1.13267386368);
  // area (square meter)
  unit('uk_acre', 'area', 4046.8564224);
  unit('us_acre', 'area', 43560 * SURVEY_FT * SURVEY_FT);
  unit('ang2 ang^2', 'area', 1e-20, true);
  unit('ar', 'area', 100, true);
  unit('ft2 ft^2', 'area', FT * FT);
  unit('ha', 'area', 10000);
  unit('in2 in^2', 'area', IN * IN);
  unit('ly2 ly^2', 'area', LY * LY, true);
  unit('m2 m^2', 'area', 1, true);
  unit('Morgen', 'area', 2500);
  unit('mi2 mi^2', 'area', 1609.344 * 1609.344);
  unit('Nmi2 Nmi^2', 'area', 1852 * 1852);
  unit('Picapt2 Picapt^2 Pica2 Pica^2', 'area', PICA * PICA);
  unit('yd2 yd^2', 'area', 0.9144 * 0.9144);
  // information (bit)
  unit('bit', 'info', 1, 'bin');
  unit('byte', 'info', 8, 'bin');
  // speed (meter/second)
  unit('admkn', 'speed', 6080 * FT / 3600);
  unit('kn', 'speed', 1852 / 3600);
  unit('m/h m/hr', 'speed', 1 / 3600, true);
  unit('m/s m/sec', 'speed', 1, true);
  unit('mph', 'speed', 1609.344 / 3600);

  const PREFIX = { Y: 1e24, Z: 1e21, E: 1e18, P: 1e15, T: 1e12, G: 1e9, M: 1e6, k: 1e3, h: 1e2, da: 1e1, e: 1e1, d: 1e-1, c: 1e-2, m: 1e-3, u: 1e-6, n: 1e-9, p: 1e-12, f: 1e-15, a: 1e-18, z: 1e-21, y: 1e-24 };
  const BIN_PREFIX = { ki: 1024, Mi: Math.pow(2, 20), Gi: Math.pow(2, 30), Ti: Math.pow(2, 40), Pi: Math.pow(2, 50), Ei: Math.pow(2, 60), Zi: Math.pow(2, 70), Yi: Math.pow(2, 80) };
  function unitPower(name) { const m = /(\^?)([23])$/.exec(name); return m ? parseInt(m[2], 10) : 1; }
  function lookupUnit(name) {
    if (Object.prototype.hasOwnProperty.call(U, name)) return { cat: U[name][0], f: U[name][1], mult: 1 };
    const tryPrefix = function (table, binOnly) {
      for (const p in table) {
        if (name.length > p.length && name.slice(0, p.length) === p) {
          const base = name.slice(p.length);
          if (!Object.prototype.hasOwnProperty.call(U, base)) continue;
          const u = U[base];
          if (!u[2] || (binOnly && u[2] !== 'bin')) continue;
          return { cat: u[0], f: u[1], mult: Math.pow(table[p], unitPower(base)) };
        }
      }
      return null;
    };
    return tryPrefix(BIN_PREFIX, true) || tryPrefix(PREFIX, false);
  }
  function toKelvin(x, kind) {
    switch (kind) {
      case 'C': return x + 273.15;
      case 'F': return (x - 32) * 5 / 9 + 273.15;
      case 'Rank': return x * 5 / 9;
      case 'Reau': return x * 1.25 + 273.15;
    }
    return x;
  }
  function fromKelvin(k, kind) {
    switch (kind) {
      case 'C': return k - 273.15;
      case 'F': return (k - 273.15) * 9 / 5 + 32;
      case 'Rank': return k * 9 / 5;
      case 'Reau': return (k - 273.15) * 0.8;
    }
    return k;
  }
  def('CONVERT', function (a) {
    const x = num(a[0]);
    const fu = lookupUnit(FH.str(a[1])), tu = lookupUnit(FH.str(a[2]));
    if (!fu || !tu || fu.cat !== tu.cat) throw Err.NA;
    let r;
    if (fu.cat === 'temp') r = fromKelvin(toKelvin(x * fu.mult, fu.f), tu.f) / tu.mult;
    else r = x * fu.f * fu.mult / (tu.f * tu.mult);
    return OX.round15(r);
  }, opts(3, 3));

  // =====================================================================
  // Complex numbers
  // =====================================================================
  function parseComplex(v) {
    let s = FH.scalar(v);
    if (typeof s === 'boolean') throw Err.VALUE;
    if (s === null) return { re: 0, im: 0, sfx: 'i' };
    if (typeof s === 'number') return { re: s, im: 0, sfx: 'i' };
    s = String(s);
    if (s === '') return { re: 0, im: 0, sfx: 'i' };
    const NUM = '(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?';
    let m = new RegExp('^([+-]?' + NUM + ')$').exec(s);
    if (m) return { re: parseFloat(m[1]), im: 0, sfx: 'i' };
    m = new RegExp('^([+-]?)(' + NUM + ')?([ij])$').exec(s);
    if (m) return { re: 0, im: (m[1] === '-' ? -1 : 1) * (m[2] === undefined ? 1 : parseFloat(m[2])), sfx: m[3] };
    m = new RegExp('^([+-]?' + NUM + ')([+-])(' + NUM + ')?([ij])$').exec(s);
    if (m) return { re: parseFloat(m[1]), im: (m[2] === '-' ? -1 : 1) * (m[3] === undefined ? 1 : parseFloat(m[3])), sfx: m[4] };
    throw Err.NUM;
  }
  function fmtNum(x) {
    x = OX.round15(x);
    if (Object.is(x, -0)) x = 0;
    return OX.numToString(x);
  }
  function fmtComplex(re, im, sfx) {
    if (!isFinite(re) || !isFinite(im)) throw Err.NUM;
    re = OX.round15(re); im = OX.round15(im);
    if (Math.abs(re) < 1e-300) re = 0;
    if (Math.abs(im) < 1e-300) im = 0;
    sfx = sfx || 'i';
    if (im === 0) return fmtNum(re);
    const imS = im === 1 ? '' : im === -1 ? '-' : fmtNum(im);
    if (re === 0) return imS + sfx;
    return fmtNum(re) + (im > 0 ? '+' : '') + imS + sfx;
  }
  /** Common suffix of complex operands (mixing "i" and "j" is #VALUE!). */
  function sfxOf() {
    let s = null;
    for (let i = 0; i < arguments.length; i++) {
      const z = arguments[i];
      if (z.im === 0) continue;
      if (s && z.sfx !== s) throw Err.VALUE;
      s = z.sfx;
    }
    return s || 'i';
  }
  def('COMPLEX', function (a) {
    const re = num(a[0]), im = num(a[1]);
    let sfx = 'i';
    if (!FH.isMissing(a[2])) {
      sfx = FH.str(a[2]);
      if (sfx === '') sfx = 'i';
      if (sfx !== 'i' && sfx !== 'j') throw Err.VALUE;
    }
    return fmtComplex(re, im, sfx);
  }, opts(2, 3));
  const C = {
    mul: function (a, b) { return { re: a.re * b.re - a.im * b.im, im: a.re * b.im + a.im * b.re }; },
    div: function (a, b) {
      const d = b.re * b.re + b.im * b.im;
      if (d === 0) throw Err.NUM;
      return { re: (a.re * b.re + a.im * b.im) / d, im: (a.im * b.re - a.re * b.im) / d };
    },
    abs: function (z) { return Math.hypot(z.re, z.im); },
    arg: function (z) { return Math.atan2(z.im, z.re); },
    exp: function (z) { const e = Math.exp(z.re); return { re: e * Math.cos(z.im), im: e * Math.sin(z.im) }; },
    ln: function (z) { if (z.re === 0 && z.im === 0) throw Err.NUM; return { re: Math.log(C.abs(z)), im: C.arg(z) }; },
    sin: function (z) { return { re: Math.sin(z.re) * Math.cosh(z.im), im: Math.cos(z.re) * Math.sinh(z.im) }; },
    cos: function (z) { return { re: Math.cos(z.re) * Math.cosh(z.im), im: -Math.sin(z.re) * Math.sinh(z.im) }; },
    sinh: function (z) { return { re: Math.sinh(z.re) * Math.cos(z.im), im: Math.cosh(z.re) * Math.sin(z.im) }; },
    cosh: function (z) { return { re: Math.cosh(z.re) * Math.cos(z.im), im: Math.sinh(z.re) * Math.sin(z.im) }; }
  };
  const ONE = { re: 1, im: 0 };
  function im1(name, f) {
    def(name, function (a) {
      const z = parseComplex(a[0]);
      const r = f(z);
      return typeof r === 'number' ? r : fmtComplex(r.re, r.im, z.sfx);
    }, opts(1, 1));
  }
  im1('IMABS', C.abs);
  im1('IMREAL', function (z) { return z.re; });
  im1('IMAGINARY', function (z) { return z.im; });
  im1('IMARGUMENT', function (z) { if (z.re === 0 && z.im === 0) throw Err.DIV0; return C.arg(z); });
  im1('IMCONJUGATE', function (z) { return { re: z.re, im: -z.im }; });
  im1('IMEXP', C.exp);
  im1('IMLN', C.ln);
  im1('IMLOG10', function (z) { const l = C.ln(z); return { re: l.re / Math.LN10, im: l.im / Math.LN10 }; });
  im1('IMLOG2', function (z) { const l = C.ln(z); return { re: l.re / Math.LN2, im: l.im / Math.LN2 }; });
  im1('IMSQRT', function (z) {
    const r = Math.sqrt(C.abs(z)), t = C.arg(z) / 2;
    return { re: r * Math.cos(t), im: r * Math.sin(t) };
  });
  im1('IMSIN', C.sin);
  im1('IMCOS', C.cos);
  im1('IMTAN', function (z) { return C.div(C.sin(z), C.cos(z)); });
  im1('IMCOT', function (z) { return C.div(C.cos(z), C.sin(z)); });
  im1('IMSEC', function (z) { return C.div(ONE, C.cos(z)); });
  im1('IMCSC', function (z) { return C.div(ONE, C.sin(z)); });
  im1('IMSINH', C.sinh);
  im1('IMCOSH', C.cosh);
  im1('IMSECH', function (z) { return C.div(ONE, C.cosh(z)); });
  im1('IMCSCH', function (z) { return C.div(ONE, C.sinh(z)); });
  def('IMPOWER', function (a) {
    const z = parseComplex(a[0]), n = num(a[1]);
    if (z.re === 0 && z.im === 0) { if (n > 0) return '0'; throw Err.NUM; }
    if (n === Math.round(n) && Math.abs(n) <= 1024) {
      // exact integer powers by repeated squaring
      let p = { re: 1, im: 0 }, b = { re: z.re, im: z.im }, k = Math.abs(n);
      while (k > 0) { if (k % 2) p = C.mul(p, b); b = C.mul(b, b); k = Math.floor(k / 2); }
      if (n < 0) p = C.div(ONE, p);
      return fmtComplex(p.re, p.im, z.sfx);
    }
    const r = Math.pow(C.abs(z), n), t = C.arg(z) * n;
    return fmtComplex(r * Math.cos(t), r * Math.sin(t), z.sfx);
  }, opts(2, 2));
  def('IMDIV', function (a) {
    const x = parseComplex(a[0]), y = parseComplex(a[1]);
    const r = C.div(x, y);
    return fmtComplex(r.re, r.im, sfxOf(x, y));
  }, opts(2, 2));
  def('IMSUB', function (a) {
    const x = parseComplex(a[0]), y = parseComplex(a[1]);
    return fmtComplex(x.re - y.re, x.im - y.im, sfxOf(x, y));
  }, opts(2, 2));
  function complexList(args) {
    const out = [];
    FH.eachValue(args, function (v) {
      if (v instanceof OX.FormulaError) throw v;
      if (v === null) return;
      out.push(parseComplex(v));
    });
    return out;
  }
  def('IMSUM', function (a) {
    const zs = complexList(a);
    let re = 0, im = 0;
    zs.forEach(function (z) { re += z.re; im += z.im; });
    return fmtComplex(re, im, sfxOf.apply(null, zs));
  }, { min: 1 });
  def('IMPRODUCT', function (a) {
    const zs = complexList(a);
    let p = { re: 1, im: 0 };
    zs.forEach(function (z) { p = C.mul(p, z); });
    return fmtComplex(p.re, p.im, sfxOf.apply(null, zs));
  }, { min: 1 });
})(globalThis.OX = globalThis.OX || {});
