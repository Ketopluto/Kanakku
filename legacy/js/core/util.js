/* Kanakku core utilities: addressing, error values, value coercion & comparison.
 * Pure JS, no DOM. Shared global namespace: globalThis.OX */
(function (OX) {
  'use strict';

  OX.MAX_ROWS = 1048576;
  OX.MAX_COLS = 16384;

  // ---------- Addressing (all indices are 0-based internally) ----------
  const colNames = [];
  OX.colToName = function (c) {
    const hit = colNames[c];
    if (hit !== undefined) return hit;
    const c0 = c;
    let s = '';
    c = c + 1;
    while (c > 0) {
      const m = (c - 1) % 26;
      s = String.fromCharCode(65 + m) + s;
      c = Math.floor((c - 1) / 26);
    }
    if (c0 >= 0 && c0 < 16384 && c0 === Math.floor(c0)) colNames[c0] = s; // formulas name the same columns again and again
    return s;
  };

  OX.nameToCol = function (name) {
    let c = 0;
    name = name.toUpperCase();
    for (let i = 0; i < name.length; i++) {
      const code = name.charCodeAt(i);
      if (code < 65 || code > 90) return -1;
      c = c * 26 + (code - 64);
    }
    return c - 1;
  };

  OX.addr = function (r, c) { return OX.colToName(c) + (r + 1); };

  OX.rangeAddr = function (r1, c1, r2, c2) {
    if (r1 === r2 && c1 === c2) return OX.addr(r1, c1);
    if (r1 === 0 && r2 === OX.MAX_ROWS - 1) return OX.colToName(c1) + ':' + OX.colToName(c2);
    if (c1 === 0 && c2 === OX.MAX_COLS - 1) return (r1 + 1) + ':' + (r2 + 1);
    return OX.addr(r1, c1) + ':' + OX.addr(r2, c2);
  };

  // Parses "A1" / "$A$1" -> {r, c} or null
  OX.parseAddr = function (s) {
    const m = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/.exec(String(s).trim());
    if (!m) return null;
    const c = OX.nameToCol(m[1]);
    const r = parseInt(m[2], 10) - 1;
    if (c < 0 || c >= OX.MAX_COLS || r < 0 || r >= OX.MAX_ROWS) return null;
    return { r: r, c: c };
  };

  // Parses "A1:B2", "A:A", "1:3", "A1" -> {r1,c1,r2,c2} or null (no sheet part)
  OX.parseRange = function (s) {
    s = String(s).trim();
    const parts = s.split(':');
    if (parts.length === 1) {
      const a = OX.parseAddr(parts[0]);
      return a ? { r1: a.r, c1: a.c, r2: a.r, c2: a.c } : null;
    }
    if (parts.length !== 2) return null;
    const a = OX.parseAddr(parts[0]), b = OX.parseAddr(parts[1]);
    if (a && b) {
      return { r1: Math.min(a.r, b.r), c1: Math.min(a.c, b.c), r2: Math.max(a.r, b.r), c2: Math.max(a.c, b.c) };
    }
    const colRe = /^\$?([A-Za-z]{1,3})$/, rowRe = /^\$?(\d{1,7})$/;
    const ca = colRe.exec(parts[0]), cb = colRe.exec(parts[1]);
    if (ca && cb) {
      const x = OX.nameToCol(ca[1]), y = OX.nameToCol(cb[1]);
      if (x < 0 || y < 0 || x >= OX.MAX_COLS || y >= OX.MAX_COLS) return null;
      return { r1: 0, c1: Math.min(x, y), r2: OX.MAX_ROWS - 1, c2: Math.max(x, y) };
    }
    const ra = rowRe.exec(parts[0]), rb = rowRe.exec(parts[1]);
    if (ra && rb) {
      const x = parseInt(ra[1], 10) - 1, y = parseInt(rb[1], 10) - 1;
      if (x < 0 || y < 0 || x >= OX.MAX_ROWS || y >= OX.MAX_ROWS) return null;
      return { r1: Math.min(x, y), c1: 0, r2: Math.max(x, y), c2: OX.MAX_COLS - 1 };
    }
    return null;
  };

  OX.key = function (r, c) { return r * 16384 + c; };
  OX.keyRow = function (k) { return Math.floor(k / 16384); };
  OX.keyCol = function (k) { return k % 16384; };

  // Sheet names needing quotes in formulas
  OX.quoteSheetName = function (name) {
    if (/^[A-Za-z_À-￿][A-Za-z0-9_.À-￿]*$/.test(name) &&
        !/^[A-Za-z]{1,3}\d+$/.test(name) && !/^(R\d*C\d*|TRUE|FALSE)$/i.test(name)) {
      return name;
    }
    return "'" + name.replace(/'/g, "''") + "'";
  };

  // ---------- Error values ----------
  class FormulaError {
    constructor(code) { this.code = code; }
    toString() { return this.code; }
  }
  OX.FormulaError = FormulaError;
  OX.ERRORS = ['#NULL!', '#DIV/0!', '#VALUE!', '#REF!', '#NAME?', '#NUM!', '#N/A', '#SPILL!', '#CALC!', '#GETTING_DATA'];
  const errInstances = {};
  OX.ERRORS.forEach(function (c) { errInstances[c] = new FormulaError(c); });
  OX.err = function (code) { return errInstances[code] || new FormulaError(code); };
  OX.Err = {
    NULL: errInstances['#NULL!'], DIV0: errInstances['#DIV/0!'], VALUE: errInstances['#VALUE!'],
    REF: errInstances['#REF!'], NAME: errInstances['#NAME?'], NUM: errInstances['#NUM!'],
    NA: errInstances['#N/A'], SPILL: errInstances['#SPILL!'], CALC: errInstances['#CALC!']
  };
  OX.isErr = function (v) { return v instanceof FormulaError; };
  OX.ERROR_TYPE_NUM = { '#NULL!': 1, '#DIV/0!': 2, '#VALUE!': 3, '#REF!': 4, '#NAME?': 5, '#NUM!': 6, '#N/A': 7, '#GETTING_DATA': 8, '#SPILL!': 9, '#CALC!': 14 };

  // ---------- Numbers ----------
  // Round to 15 significant digits (Excel's precision)
  OX.round15 = function (x) {
    if (!isFinite(x) || x === 0) return x;
    return parseFloat(x.toPrecision(15));
  };

  // Excel treats numbers equal at 15 significant digits as equal in comparisons
  OX.numEq = function (a, b) { return a === b || OX.round15(a) === OX.round15(b); };

  OX.isNumericString = function (s) {
    return /^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?\s*$/.test(s);
  };

  // Represent a number as text the way Excel does in formulas/TEXT conversions (15 sig digits)
  OX.numToString = function (n) {
    if (!isFinite(n)) return '#NUM!';
    if (n === 0) return '0';
    // whole numbers of up to 15 digits print as they are (rounding to 15 significant digits keeps them)
    if (Number.isInteger(n) && n < 1e15 && n > -1e15) return String(n);
    const r = OX.round15(n);
    const abs = Math.abs(r);
    if (abs >= 1e15 || abs < 1e-9) return formatExp(r);
    const ex = r.toExponential(14); // d.dddddddddddddde+X
    const m = /^(-?)(\d)\.(\d+)e([+-]\d+)$/.exec(ex);
    let digits = (m[2] + m[3]).replace(/0+$/, '') || '0';
    const e = parseInt(m[4], 10); // value = d.ddd * 10^e
    let s;
    if (e >= 0) {
      if (digits.length <= e + 1) s = digits + '0'.repeat(e + 1 - digits.length);
      else s = digits.slice(0, e + 1) + '.' + digits.slice(e + 1);
    } else {
      s = '0.' + '0'.repeat(-e - 1) + digits;
    }
    return m[1] + s;
  };
  function formatExp(n) {
    const s = n.toExponential(14);
    const m = /^(-?)(\d)\.(\d+)e([+-])(\d+)$/.exec(s);
    if (!m) return s;
    const frac = m[3].replace(/0+$/, '');
    return m[1] + m[2] + (frac ? '.' + frac : '') + 'E' + m[4] + (m[5].length < 2 ? '0' + m[5] : m[5]);
  }

  // ---------- Coercion (throw FormulaError on failure; caller catches) ----------
  OX.toNumber = function (v) {
    if (typeof v === 'number') return v;
    if (v === null || v === undefined || v === '') return v === '' ? throwErr(OX.Err.VALUE) : 0;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (v instanceof FormulaError) throw v;
    if (typeof v === 'string') {
      const n = OX.parseNumberLike(v);
      if (n === null) throw OX.Err.VALUE;
      return n;
    }
    throw OX.Err.VALUE;
  };
  function throwErr(e) { throw e; }

  // Parses text that Excel would coerce to a number: "12", "1,234.5", "50%", "$10", "1/2/2020", "10:30"
  OX.parseNumberLike = function (s) {
    s = String(s).trim();
    if (s === '') return null;
    // text too large for a number (1e400, a thousand digits) is not a number (Excel: #VALUE!)
    if (OX.isNumericString(s)) { const v = parseFloat(s); return isFinite(v) ? v : null; }
    if (OX.NumFmt && OX.NumFmt.parseInput) {
      const p = OX.NumFmt.parseInput(s);
      if (p && typeof p.value === 'number' && isFinite(p.value)) return p.value;
    }
    return null;
  };

  OX.toText = function (v) {
    if (v === null || v === undefined) return '';
    if (typeof v === 'string') return v;
    if (typeof v === 'number') return OX.numToString(v);
    if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
    if (v instanceof FormulaError) throw v;
    return String(v);
  };

  OX.toBool = function (v) {
    if (typeof v === 'boolean') return v;
    if (typeof v === 'number') return v !== 0;
    if (v === null || v === undefined) return false;
    if (v instanceof FormulaError) throw v;
    if (typeof v === 'string') {
      const u = v.trim().toUpperCase();
      if (u === 'TRUE') return true;
      if (u === 'FALSE') return false;
      throw OX.Err.VALUE;
    }
    throw OX.Err.VALUE;
  };

  // Type rank used by Excel when comparing values of different types: numbers < text < logicals
  function typeRank(v) {
    if (typeof v === 'number') return 1;
    if (typeof v === 'string') return 2;
    if (typeof v === 'boolean') return 3;
    return 0;
  }
  OX.typeRank = typeRank;

  // Compare two scalar values Excel-style. Returns -1/0/1. Blanks act as 0 / "" / FALSE depending on other side.
  OX.compare = function (a, b) {
    if (a === null || a === undefined) {
      a = typeof b === 'string' ? '' : typeof b === 'boolean' ? false : 0;
    }
    if (b === null || b === undefined) {
      b = typeof a === 'string' ? '' : typeof a === 'boolean' ? false : 0;
    }
    const ta = typeRank(a), tb = typeRank(b);
    if (ta !== tb) return ta < tb ? -1 : 1;
    if (ta === 1) {
      if (OX.numEq(a, b)) return 0;
      return a < b ? -1 : 1;
    }
    if (ta === 2) {
      const x = a.toLowerCase(), y = b.toLowerCase();
      return x === y ? 0 : (x < y ? -1 : 1);
    }
    if (ta === 3) return a === b ? 0 : (a ? 1 : -1);
    return 0;
  };

  // Text comparers built once: String.localeCompare with options builds a collator on every call, which made a
  // sort of 35,000 rows of text take seconds
  const TEXT_BASE = typeof Intl !== 'undefined' ? new Intl.Collator(undefined, { sensitivity: 'base', numeric: false }) : null;
  const TEXT_NUMERIC = typeof Intl !== 'undefined' ? new Intl.Collator(undefined, { sensitivity: 'base', numeric: true }) : null;
  /** Text order for sorting (case and accents ignored). */
  OX.textCompare = TEXT_BASE ? TEXT_BASE.compare : function (a, b) { return a.localeCompare(b, undefined, { sensitivity: 'base', numeric: false }); };
  /** Text order with digit runs compared as numbers (item2 before item10), as filter lists show values. */
  OX.textCompareNumeric = TEXT_NUMERIC ? TEXT_NUMERIC.compare : function (a, b) { return a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true }); };

  // Sorting comparator: numbers < text < logicals < errors < blanks (blanks always last)
  OX.sortCompare = function (a, b) {
    const ba = a === null || a === undefined || a === '', bb = b === null || b === undefined || b === '';
    if (ba || bb) return ba === bb ? 0 : (ba ? 1 : -1);
    const ea = a instanceof FormulaError, eb = b instanceof FormulaError;
    if (ea || eb) return ea === eb ? 0 : (ea ? 1 : -1);
    const ta = typeRank(a), tb = typeRank(b);
    if (ta !== tb) return ta - tb;
    if (ta === 2) return OX.textCompare(a, b);
    return OX.compare(a, b);
  };

  OX.deepClone = function (o) {
    if (o === null || typeof o !== 'object') return o;
    if (o instanceof FormulaError) return o;
    if (Array.isArray(o)) return o.map(OX.deepClone);
    if (o instanceof Map) { const m = new Map(); o.forEach(function (v, k) { m.set(k, OX.deepClone(v)); }); return m; }
    if (o instanceof Set) return new Set(o);
    const r = {};
    for (const k in o) if (Object.prototype.hasOwnProperty.call(o, k)) r[k] = OX.deepClone(o[k]);
    return r;
  };

  OX.isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
})(globalThis.OX = globalThis.OX || {});
