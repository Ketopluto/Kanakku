/* Text functions: CONCAT/TEXTJOIN, LEFT/MID/RIGHT, FIND/SEARCH, SUBSTITUTE, TEXT, VALUE,
 * TEXTBEFORE/TEXTAFTER/TEXTSPLIT, CHAR/CODE, etc.
 * Conventions: see functions/base.js. Byte variants (LEFTB, ...) behave like the character versions,
 * as in Excel with a single-byte default language. */
(function (OX) {
  'use strict';
  const FH = OX.FH, def = FH.def, Err = OX.Err, MISSING = OX.MISSING;
  const num = FH.num, str = FH.str, bool = FH.bool;
  const MAX_TEXT = 32767;

  /** Optional argument: default when not supplied at all; an empty argument (MISSING) means 0/""/FALSE. */
  function has(a, i) { return i < a.length; }
  function optNum(a, i, dflt) { return has(a, i) ? num(a[i]) : dflt; }
  function optInt(a, i, dflt) { return has(a, i) ? Math.trunc(num(a[i])) : dflt; }
  /** For newer functions (TEXTBEFORE, TEXTSPLIT, ...) an empty argument also takes the default. */
  function given(a, i) { return i < a.length && a[i] !== MISSING; }
  function lim(s) { if (s.length > MAX_TEXT) throw Err.VALUE; return s; }
  function rawErr(v) { if (v instanceof OX.FormulaError) throw v; return v; }
  /** Text of every value in args (refs/arrays flattened, row-major), errors throw. */
  function eachText(args, fn) {
    args.forEach(function (a) {
      if (a instanceof OX.Ref || Array.isArray(a)) {
        FH.flatten(a).forEach(function (v) { fn(OX.toText(rawErr(v === MISSING ? null : v))); });
      } else {
        fn(OX.toText(rawErr(a === MISSING ? null : a)));
      }
    });
  }

  // ----- joining -----
  def('CONCATENATE', function (a) {
    let s = '';
    for (let i = 0; i < a.length; i++) s += str(a[i]);
    return lim(s);
  }, { scalar: true, min: 1, max: 255 });

  def('CONCAT', function (a) {
    let s = '';
    eachText(a, function (t) { s += t; if (s.length > MAX_TEXT) throw Err.VALUE; });
    return s;
  }, { min: 1, max: 254 });

  def('TEXTJOIN', function (a) {
    const delims = [];
    eachText([a[0]], function (t) { delims.push(t); });
    const ignore = bool(a[1]);
    const parts = [];
    eachText(a.slice(2), function (t) { if (!(ignore && t === '')) parts.push(t); });
    let s = '';
    for (let i = 0; i < parts.length; i++) {
      if (i) s += delims.length ? delims[(i - 1) % delims.length] : '';
      s += parts[i];
      if (s.length > MAX_TEXT) throw Err.VALUE;
    }
    return s;
  }, { min: 3, max: 254 });

  // ----- substrings -----
  function left(a) {
    const s = str(a[0]), n = optInt(a, 1, 1);
    if (n < 0) throw Err.VALUE;
    return Array.from(s).slice(0, n).join('');
  }
  function right(a) {
    const s = Array.from(str(a[0])), n = optInt(a, 1, 1);
    if (n < 0) throw Err.VALUE;
    return n === 0 ? '' : s.slice(Math.max(0, s.length - n)).join('');
  }
  function mid(a) {
    const s = Array.from(str(a[0])), st = Math.trunc(num(a[1])), n = Math.trunc(num(a[2]));
    if (st < 1 || n < 0) throw Err.VALUE;
    return s.slice(st - 1, st - 1 + n).join('');
  }
  function len(a) { return Array.from(str(a[0])).length; }
  def('LEFT', left, { scalar: true, min: 1, max: 2 });
  def('LEFTB', left, { scalar: true, min: 1, max: 2 });
  def('RIGHT', right, { scalar: true, min: 1, max: 2 });
  def('RIGHTB', right, { scalar: true, min: 1, max: 2 });
  def('MID', mid, { scalar: true, min: 3, max: 3 });
  def('MIDB', mid, { scalar: true, min: 3, max: 3 });
  def('LEN', len, { scalar: true, min: 1, max: 1 });
  def('LENB', len, { scalar: true, min: 1, max: 1 });

  // ----- case & cleanup -----
  def('UPPER', function (a) { return str(a[0]).toUpperCase(); }, { scalar: true, min: 1, max: 1 });
  def('LOWER', function (a) { return str(a[0]).toLowerCase(); }, { scalar: true, min: 1, max: 1 });
  function isLetter(ch) { return ch.toLowerCase() !== ch.toUpperCase(); }
  def('PROPER', function (a) {
    const s = str(a[0]);
    let out = '', prevLetter = false;
    for (const ch of s) {
      if (isLetter(ch)) { out += prevLetter ? ch.toLowerCase() : ch.toUpperCase(); prevLetter = true; }
      else { out += ch; prevLetter = false; }
    }
    return out;
  }, { scalar: true, min: 1, max: 1 });
  def('TRIM', function (a) { return str(a[0]).replace(/ +/g, ' ').replace(/^ | $/g, ''); }, { scalar: true, min: 1, max: 1 });
  def('CLEAN', function (a) { return str(a[0]).replace(/[\x00-\x1f]/g, ''); }, { scalar: true, min: 1, max: 1 });

  // ----- replace -----
  def('SUBSTITUTE', function (a) {
    const s = str(a[0]), oldT = str(a[1]), newT = str(a[2]);
    if (oldT === '') return s;
    if (has(a, 3)) {
      const k = Math.trunc(num(a[3]));
      if (k < 1) throw Err.VALUE;
      let pos = -1;
      for (let i = 0; i < k; i++) {
        pos = s.indexOf(oldT, pos < 0 ? 0 : pos + oldT.length);
        if (pos < 0) return s;
      }
      return lim(s.slice(0, pos) + newT + s.slice(pos + oldT.length));
    }
    return lim(s.split(oldT).join(newT));
  }, { scalar: true, min: 3, max: 4 });

  function replace(a) {
    const s = Array.from(str(a[0])), st = Math.trunc(num(a[1])), n = Math.trunc(num(a[2])), t = str(a[3]);
    if (st < 1 || n < 0) throw Err.VALUE;
    return lim(s.slice(0, st - 1).join('') + t + s.slice(st - 1 + n).join(''));
  }
  def('REPLACE', replace, { scalar: true, min: 4, max: 4 });
  def('REPLACEB', replace, { scalar: true, min: 4, max: 4 });

  def('REPT', function (a) {
    const s = str(a[0]), n = Math.trunc(num(a[1]));
    if (n < 0) throw Err.VALUE;
    if (s.length * n > MAX_TEXT) throw Err.VALUE;
    return s.repeat(n);
  }, { scalar: true, min: 2, max: 2 });

  // ----- searching -----
  function startArg(a, i, s) {
    const st = optInt(a, i, 1);
    if (st < 1 || st > s.length + 1) throw Err.VALUE;
    return st;
  }
  function find(a) {
    const f = str(a[0]), s = str(a[1]);
    const st = startArg(a, 2, s);
    if (f === '') return st;
    if (st > s.length) throw Err.VALUE;
    const i = s.indexOf(f, st - 1);
    if (i < 0) throw Err.VALUE;
    return i + 1;
  }
  def('FIND', find, { scalar: true, min: 2, max: 3 });
  def('FINDB', find, { scalar: true, min: 2, max: 3 });

  /** Unanchored, case-insensitive regex for a SEARCH pattern (wildcards ? * and ~ escapes). */
  function searchRegex(pat) {
    let re = '';
    for (let i = 0; i < pat.length; i++) {
      const ch = pat[i];
      if (ch === '~' && i + 1 < pat.length && (pat[i + 1] === '*' || pat[i + 1] === '?' || pat[i + 1] === '~')) { re += '\\' + pat[++i]; continue; }
      if (ch === '*') re += '[\\s\\S]*?';
      else if (ch === '?') re += '[\\s\\S]';
      else re += ch.replace(/[.+^${}()|[\]\\\/-]/g, '\\$&');
    }
    return new RegExp(re, 'gi');
  }
  OX.searchRegex = searchRegex;
  function search(a) {
    const f = str(a[0]), s = str(a[1]);
    const st = startArg(a, 2, s);
    if (f === '') return st;
    if (st > s.length) throw Err.VALUE;
    const re = searchRegex(f);
    re.lastIndex = st - 1;
    const m = re.exec(s);
    if (!m) throw Err.VALUE;
    return m.index + 1;
  }
  def('SEARCH', search, { scalar: true, min: 2, max: 3 });
  def('SEARCHB', search, { scalar: true, min: 2, max: 3 });

  def('EXACT', function (a) { return str(a[0]) === str(a[1]); }, { scalar: true, min: 2, max: 2 });

  // ----- number <-> text -----
  def('TEXT', function (a) {
    let v = FH.scalar(a[0]);
    const code = str(a[1]);
    if (v === null) v = 0;
    if (typeof v === 'string') { const n = OX.parseNumberLike(v); if (n !== null) v = n; }
    if (code === '') return '';
    let r;
    try { r = OX.NumFmt.format(v, code); } catch (e) { if (e instanceof OX.FormulaError) throw e; throw Err.VALUE; }
    if (r.overflow) throw Err.VALUE;
    return r.text;
  }, { scalar: true, min: 2, max: 2 });

  def('VALUE', function (a) {
    const v = FH.scalar(a[0]);
    if (v === null) return 0;
    if (typeof v === 'number') return v;
    if (typeof v === 'boolean') throw Err.VALUE;
    const n = OX.parseNumberLike(v);
    if (n === null) throw Err.VALUE;
    return n;
  }, { scalar: true, min: 1, max: 1 });

  def('NUMBERVALUE', function (a) {
    const v = FH.scalar(a[0]);
    if (typeof v === 'number') return v;
    if (typeof v === 'boolean') throw Err.VALUE;
    let s = v === null ? '' : String(v);
    const dec = has(a, 1) ? str(a[1]) : '.', grp = has(a, 2) ? str(a[2]) : ',';
    if ((has(a, 1) && dec === '') || (has(a, 2) && grp === '')) throw Err.VALUE;
    const d = dec[0], g = grp[0];
    s = s.replace(/\s+/g, '');
    if (s === '') return 0;
    let pct = 0;
    while (s.endsWith('%')) { pct++; s = s.slice(0, -1); }
    const di = s.indexOf(d);
    if (di >= 0 && s.indexOf(d, di + 1) >= 0) throw Err.VALUE;
    let body = '';
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === d && i === di) body += '.';
      else if (ch === g && d !== g) { if (di >= 0 && i > di) throw Err.VALUE; }
      else body += ch;
    }
    let n;
    if (OX.isNumericString(body)) n = parseFloat(body);
    else {
      n = OX.parseNumberLike(body);
      if (n === null) throw Err.VALUE;
    }
    return n / Math.pow(100, pct);
  }, { scalar: true, min: 1, max: 3 });

  function groupInt(s) { return s.replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
  /** Fixed-decimal text of x rounded half-away to d decimals (d may be negative). */
  function fixedText(x, d, commas) {
    const r = OX.roundHalfAway(x, d);
    const p = OX.fixedParts(r, Math.max(d, 0));
    const ip = commas ? groupInt(p.int) : p.int;
    const body = ip + (d > 0 ? '.' + p.frac : '');
    const zero = /^[0.,]*$/.test(body);
    return { neg: r < 0 && !zero, body: body };
  }
  def('FIXED', function (a) {
    const x = num(a[0]), d = optInt(a, 1, 2), noCommas = has(a, 2) ? bool(a[2]) : false;
    if (d > 127) throw Err.VALUE;
    const t = fixedText(x, d, !noCommas);
    return (t.neg ? '-' : '') + t.body;
  }, { scalar: true, min: 1, max: 3 });
  def('DOLLAR', function (a) {
    const x = num(a[0]), d = optInt(a, 1, 2);
    if (d > 127) throw Err.VALUE;
    const t = fixedText(x, d, true);
    return t.neg ? '($' + t.body + ')' : '$' + t.body;
  }, { scalar: true, min: 1, max: 2 });

  // ----- character codes (Windows-1252 for 128..159) -----
  const CP1252 = [0x20AC, 0x81, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0x8D, 0x017D, 0x8F,
    0x90, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014, 0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x9D, 0x017E, 0x0178];
  def('CHAR', function (a) {
    const n = Math.trunc(num(a[0]));
    if (n < 1 || n > 255) throw Err.VALUE;
    return String.fromCharCode(n >= 128 && n <= 159 ? CP1252[n - 128] : n);
  }, { scalar: true, min: 1, max: 1 });
  def('CODE', function (a) {
    const s = str(a[0]);
    if (s === '') throw Err.VALUE;
    const c = s.charCodeAt(0);
    if (c < 128 || (c >= 160 && c <= 255)) return c;
    const i = CP1252.indexOf(c);
    return i >= 0 ? 128 + i : 63;
  }, { scalar: true, min: 1, max: 1 });
  def('UNICHAR', function (a) {
    const n = Math.trunc(num(a[0]));
    if (n < 1 || n > 0x10FFFF) throw Err.VALUE;
    if (n >= 0xD800 && n <= 0xDFFF) throw Err.NA;
    return String.fromCodePoint(n);
  }, { scalar: true, min: 1, max: 1 });
  def('UNICODE', function (a) {
    const s = str(a[0]);
    if (s === '') throw Err.VALUE;
    return s.codePointAt(0);
  }, { scalar: true, min: 1, max: 1 });

  def('T', function (a) {
    const v = a[0];
    if (v instanceof OX.FormulaError) throw v;
    return typeof v === 'string' ? v : '';
  }, { scalar: true, min: 1, max: 1 });

  // ----- TEXTBEFORE / TEXTAFTER / TEXTSPLIT -----
  function delimList(v) {
    const out = [];
    if (v instanceof OX.Ref || Array.isArray(v)) FH.flatten(v).forEach(function (x) { out.push(OX.toText(rawErr(x))); });
    else out.push(OX.toText(rawErr(v === MISSING ? null : v)));
    return out;
  }
  /** Non-overlapping delimiter matches scanning left to right: [{s, e}] */
  function findDelims(text, delims, ci) {
    const t = ci ? text.toLowerCase() : text;
    const ds = delims.filter(function (d) { return d !== ''; }).map(function (d) { return ci ? d.toLowerCase() : d; });
    const out = [];
    let i = 0;
    while (i < t.length) {
      let best = null;
      for (let k = 0; k < ds.length; k++) {
        if (t.startsWith(ds[k], i) && (best === null || ds[k].length > best.length)) best = ds[k];
      }
      if (best !== null) { out.push({ s: i, e: i + best.length }); i += best.length; } else i++;
    }
    return out;
  }
  function textBeforeAfter(a, after) {
    const text = str(a[0]);
    const delims = delimList(a[1]);
    const n = given(a, 2) ? Math.trunc(num(a[2])) : 1;
    const ci = given(a, 3) ? num(a[3]) : 0;
    const matchEnd = given(a, 4) ? num(a[4]) : 0;
    if (n === 0 || Math.abs(n) > Math.max(text.length, 1)) throw Err.VALUE;
    if ((ci !== 0 && ci !== 1) || (matchEnd !== 0 && matchEnd !== 1)) throw Err.VALUE;
    const notFound = function () {
      if (given(a, 5)) return rawErr(a[5]);
      throw Err.NA;
    };
    let m;
    if (delims.some(function (d) { return d === ''; })) {
      // empty delimiter matches immediately (at the start, or at the end when searching backwards)
      m = n > 0 ? { s: 0, e: 0 } : { s: text.length, e: text.length };
      if (Math.abs(n) > 1) {
        const all = findDelims(text, delims, ci === 1);
        const k = Math.abs(n) - 2;
        if (n > 0) m = all[k] || null; else m = all[all.length - 1 - k] || null;
      }
    } else {
      const all = findDelims(text, delims, ci === 1);
      if (matchEnd) { if (n > 0) all.push({ s: text.length, e: text.length }); else all.unshift({ s: 0, e: 0 }); }
      m = n > 0 ? all[n - 1] : all[all.length + n];
    }
    if (!m) return notFound();
    return after ? text.slice(m.e) : text.slice(0, m.s);
  }
  def('TEXTBEFORE', function (a) { return textBeforeAfter(a, false); }, { scalar: true, arrayArgs: [1], min: 2, max: 6 });
  def('TEXTAFTER', function (a) { return textBeforeAfter(a, true); }, { scalar: true, arrayArgs: [1], min: 2, max: 6 });

  function splitBy(text, delims, ci) {
    const ms = findDelims(text, delims, ci);
    const out = [];
    let p = 0;
    ms.forEach(function (m) { out.push(text.slice(p, m.s)); p = m.e; });
    out.push(text.slice(p));
    return out;
  }
  def('TEXTSPLIT', function (a) {
    const text = str(a[0]);
    const colGiven = given(a, 1), rowGiven = given(a, 2);
    if (!colGiven && !rowGiven) throw Err.VALUE;
    const cd = colGiven ? delimList(a[1]).filter(function (d) { return d !== ''; }) : [];
    const rd = rowGiven ? delimList(a[2]).filter(function (d) { return d !== ''; }) : [];
    if (!cd.length && !rd.length) throw Err.VALUE;
    const ignore = given(a, 3) ? bool(a[3]) : false;
    const ci = given(a, 4) ? num(a[4]) === 1 : false;
    const pad = given(a, 5) ? FH.scalarOrValue(a[5]) : Err.NA;
    let rows = rd.length ? splitBy(text, rd, ci) : [text];
    if (ignore) rows = rows.filter(function (r) { return r !== ''; });
    let out = rows.map(function (r) {
      let cells = cd.length ? splitBy(r, cd, ci) : [r];
      if (ignore) cells = cells.filter(function (c) { return c !== ''; });
      return cells;
    });
    if (ignore) out = out.filter(function (r) { return r.length; });
    if (!out.length) throw Err.CALC;
    const W = Math.max.apply(null, out.map(function (r) { return r.length; }));
    return out.map(function (r) { while (r.length < W) r.push(pad); return r; });
  }, { min: 2, max: 6 });

  // ----- value -> text -----
  function valueText(v, strict) {
    if (v === null || v === MISSING) return '';
    if (v instanceof OX.FormulaError) return v.code;
    if (typeof v === 'string') return strict ? '"' + v.replace(/"/g, '""') + '"' : v;
    return OX.toText(v);
  }
  function fmtArg(a, i) {
    const f = has(a, i) ? Math.trunc(num(a[i])) : 0;
    if (f !== 0 && f !== 1) throw Err.VALUE;
    return f;
  }
  def('VALUETOTEXT', function (a) {
    return valueText(a[0], fmtArg(a, 1) === 1);
  }, { scalar: true, min: 1, max: 2 });
  def('ARRAYTOTEXT', function (a) {
    const strict = fmtArg(a, 1) === 1;
    const m = FH.matrix(a[0]);
    if (!strict) {
      const parts = [];
      m.forEach(function (row) { row.forEach(function (v) { parts.push(valueText(v, false)); }); });
      return lim(parts.join(', '));
    }
    return lim('{' + m.map(function (row) { return row.map(function (v) { return valueText(v, true); }).join(','); }).join(';') + '}');
  }, { min: 1, max: 2 });

  // ----- web -----
  def('ENCODEURL', function (a) {
    return encodeURIComponent(str(a[0])).replace(/[!'()*]/g, function (c) { return '%' + c.charCodeAt(0).toString(16).toUpperCase(); });
  }, { scalar: true, min: 1, max: 1 });
  def('HYPERLINK', function (a) {
    const link = FH.scalar(a[0]);
    if (has(a, 1)) { const f = FH.scalar(a[1]); return f === null ? 0 : f; }
    return link === null ? 0 : link;
  }, { scalar: true, min: 1, max: 2 });
})(globalThis.OX = globalThis.OX || {});
