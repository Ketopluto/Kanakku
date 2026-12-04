/* Delimited-text import engine (pure JS, no DOM) used by the Import preview dialog.
 *  OX.TextImport.sniff(bytes) -> {encoding, bom, note}            BOM / UTF-16 / UTF-8 validity detection
 *  OX.TextImport.decode(bytes, encoding) -> string                 utf-8, utf-16le/be, windows-1252, iso-8859-1/15 built in;
 *                                                                  anything else via TextDecoder when the platform has it
 *  OX.TextImport.parse(text, {delimiter, consecutive, qualifier, startRow, maxRows}) -> {rows, more}
 *  OX.TextImport.detect(text, {dateOrder}) -> {delimiter, hasHeader, dateOrder, decimal, thousands}
 *  OX.TextImport.analyze(rows, opts) -> [{type, auto, notice}]  per-column type by majority (General/Text/Number/Date)
 *  OX.TextImport.convert(text, type, opts) -> {v, nf, ok, flag}
 *  OX.TextImport.load(wb, sheet, rows, opts) -> {rows, cols, notes}
 * Integrity rules: values with leading zeros or more than 15 significant digits are never turned into numbers
 * unless the user asks for it; text starting with "=" is imported as text, not as a formula; values that do not
 * match an explicit column type are kept as text and counted. */
(function (OX) {
  'use strict';

  const ENCODINGS = [
    { id: 'utf-8', label: 'Unicode (UTF-8)', builtin: true },
    { id: 'utf-16le', label: 'Unicode (UTF-16 LE)', builtin: true },
    { id: 'utf-16be', label: 'Unicode (UTF-16 BE)', builtin: true },
    { id: 'windows-1252', label: 'Western European (Windows-1252)', builtin: true },
    { id: 'iso-8859-1', label: 'Western European (ISO-8859-1)', builtin: true },
    { id: 'iso-8859-15', label: 'Western European (ISO-8859-15)', builtin: true },
    { id: 'windows-1250', label: 'Central European (Windows-1250)' },
    { id: 'windows-1251', label: 'Cyrillic (Windows-1251)' },
    { id: 'koi8-r', label: 'Cyrillic (KOI8-R)' },
    { id: 'windows-1253', label: 'Greek (Windows-1253)' },
    { id: 'windows-1254', label: 'Turkish (Windows-1254)' },
    { id: 'windows-1255', label: 'Hebrew (Windows-1255)' },
    { id: 'windows-1256', label: 'Arabic (Windows-1256)' },
    { id: 'shift_jis', label: 'Japanese (Shift_JIS)' },
    { id: 'euc-jp', label: 'Japanese (EUC-JP)' },
    { id: 'gb18030', label: 'Chinese Simplified (GB18030)' },
    { id: 'big5', label: 'Chinese Traditional (Big5)' },
    { id: 'euc-kr', label: 'Korean (EUC-KR)' }
  ];
  function hasTextDecoder(enc) {
    if (typeof TextDecoder === 'undefined') return false;
    try { new TextDecoder(enc); return true; } catch (e) { return false; }
  }
  function supported(enc) { const e = ENCODINGS.find(function (x) { return x.id === enc; }); return !!(e && e.builtin) || hasTextDecoder(enc); }

  // ---------- encoding detection ----------
  /** Is bytes[s..e) valid UTF-8? (a sequence cut off at the very end of a sample counts as valid) */
  function validUtf8(b, s, e, sampleEnd) {
    let i = s, nonAscii = 0;
    while (i < e) {
      const x = b[i];
      if (x < 0x80) { i++; continue; }
      let n = 0, min = 0;
      if (x >= 0xC2 && x <= 0xDF) { n = 1; min = 0x80; } else if (x >= 0xE0 && x <= 0xEF) { n = 2; min = 0x800; } else if (x >= 0xF0 && x <= 0xF4) { n = 3; min = 0x10000; } else return { ok: false, nonAscii: nonAscii };
      if (i + n >= e) return { ok: !!sampleEnd, nonAscii: nonAscii };
      let cp = x & (n === 1 ? 0x1F : n === 2 ? 0x0F : 0x07);
      for (let k = 1; k <= n; k++) { const y = b[i + k]; if ((y & 0xC0) !== 0x80) return { ok: false, nonAscii: nonAscii }; cp = (cp << 6) | (y & 0x3F); }
      if (cp < min || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) return { ok: false, nonAscii: nonAscii };
      nonAscii++;
      i += n + 1;
    }
    return { ok: true, nonAscii: nonAscii };
  }
  function sniff(bytes) {
    const b = OX.Zip.toBytes(bytes);
    if (b.length >= 3 && b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF) return { encoding: 'utf-8', bom: 3, note: null };
    if (b.length >= 2 && b[0] === 0xFF && b[1] === 0xFE) return { encoding: 'utf-16le', bom: 2, note: null };
    if (b.length >= 2 && b[0] === 0xFE && b[1] === 0xFF) return { encoding: 'utf-16be', bom: 2, note: null };
    // UTF-16 without BOM: lots of zero bytes in alternating positions
    const n = Math.min(b.length, 4096);
    let z0 = 0, z1 = 0;
    for (let i = 0; i + 1 < n; i += 2) { if (b[i] === 0) z0++; if (b[i + 1] === 0) z1++; }
    if (n >= 4 && z1 > n / 2 * 0.4 && z0 < z1 / 8) return { encoding: 'utf-16le', bom: 0, note: 'Detected UTF-16 (little-endian) text without a byte-order mark.' };
    if (n >= 4 && z0 > n / 2 * 0.4 && z1 < z0 / 8) return { encoding: 'utf-16be', bom: 0, note: 'Detected UTF-16 (big-endian) text without a byte-order mark.' };
    const lim = Math.min(b.length, 4 << 20);
    const v = validUtf8(b, 0, lim, lim < b.length);
    if (v.ok) return { encoding: 'utf-8', bom: 0, note: null };
    return { encoding: 'windows-1252', bom: 0, note: 'This file is not valid UTF-8, so it was read as Windows-1252 (Western European). If characters look wrong, choose a different File origin.' };
  }

  const CP1252 = [0x20AC, 0x81, 0x201A, 0x192, 0x201E, 0x2026, 0x2020, 0x2021, 0x2C6, 0x2030, 0x160, 0x2039, 0x152, 0x8D, 0x17D, 0x8F,
    0x90, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014, 0x2DC, 0x2122, 0x161, 0x203A, 0x153, 0x9D, 0x17E, 0x178];
  const L9 = { 0xA4: 0x20AC, 0xA6: 0x160, 0xA8: 0x161, 0xB4: 0x17D, 0xB8: 0x17E, 0xBC: 0x152, 0xBD: 0x153, 0xBE: 0x178 };
  function singleByte(b, start, map) {
    const parts = [];
    const codes = new Array(Math.min(8192, b.length - start));
    let k = 0;
    for (let i = start; i < b.length; i++) {
      codes[k++] = map(b[i]);
      if (k === 8192) { parts.push(String.fromCharCode.apply(null, codes)); k = 0; }
    }
    codes.length = k;
    parts.push(String.fromCharCode.apply(null, codes));
    return parts.join('');
  }
  function utf16(b, start, le) {
    const parts = [];
    const codes = [];
    for (let i = start; i + 1 < b.length; i += 2) {
      codes.push(le ? b[i] | (b[i + 1] << 8) : (b[i] << 8) | b[i + 1]);
      if (codes.length >= 8192) { parts.push(String.fromCharCode.apply(null, codes)); codes.length = 0; }
    }
    parts.push(String.fromCharCode.apply(null, codes));
    return parts.join('');
  }
  /** Decode bytes with an encoding (a leading BOM matching the encoding is removed). */
  function decode(bytes, encoding) {
    const b = OX.Zip.toBytes(bytes);
    const enc = String(encoding || 'utf-8').toLowerCase();
    if (enc === 'utf-8') {
      const s = b.length >= 3 && b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF ? 3 : 0;
      return OX.Utf8.decode(b, s, b.length);
    }
    if (enc === 'utf-16le' || enc === 'utf-16be') {
      const le = enc === 'utf-16le';
      const s = b.length >= 2 && ((le && b[0] === 0xFF && b[1] === 0xFE) || (!le && b[0] === 0xFE && b[1] === 0xFF)) ? 2 : 0;
      return utf16(b, s, le);
    }
    if (enc === 'windows-1252') return singleByte(b, 0, function (x) { return x >= 0x80 && x < 0xA0 ? CP1252[x - 0x80] : x; });
    if (enc === 'iso-8859-1') return singleByte(b, 0, function (x) { return x; });
    if (enc === 'iso-8859-15') return singleByte(b, 0, function (x) { return L9[x] || x; });
    if (!hasTextDecoder(enc)) throw new Error('The "' + encoding + '" encoding is not supported by this browser.');
    return new TextDecoder(enc).decode(b).replace(/^﻿/, '');
  }

  // ---------- parsing ----------
  /** Split text into records/fields. opts: delimiter (string), consecutive, qualifier ('"', "'" or ''), startRow, maxRows. */
  function parse(text, opts) {
    opts = opts || {};
    const delim = opts.delimiter === undefined || opts.delimiter === null || opts.delimiter === '' ? ',' : String(opts.delimiter);
    const dl = delim.length, d0 = delim.charCodeAt(0);
    const q = opts.qualifier === undefined ? 34 : (opts.qualifier ? opts.qualifier.charCodeAt(0) : -1);
    const consecutive = !!opts.consecutive;
    const skip = Math.max(0, opts.startRow | 0);
    const max = opts.maxRows > 0 ? opts.maxRows : Infinity;
    const n = text.length;
    const rows = [];
    let i = text.charCodeAt(0) === 0xFEFF ? 1 : 0;
    let rec = 0;
    const isDelim = dl === 1 ? function (k) { return text.charCodeAt(k) === d0; } : function (k) { return text.charCodeAt(k) === d0 && text.substr(k, dl) === delim; };
    while (i < n) {
      if (rows.length >= max) return { rows: rows, more: true };
      const row = [];
      const keep = rec >= skip;
      if (consecutive && d0 === 32) while (i < n && isDelim(i)) i += dl; // aligned text: ignore leading spaces
      for (;;) {
        let c = text.charCodeAt(i);
        let value;
        if (c === q) {
          const parts = [];
          let s = i + 1;
          i = s;
          for (;;) {
            while (i < n && text.charCodeAt(i) !== q) i++;
            parts.push(text.slice(s, i));
            if (i >= n) break;
            if (text.charCodeAt(i + 1) === q) { parts.push(text[i]); i += 2; s = i; continue; }
            i++;
            break;
          }
          const s2 = i;
          while (i < n) { c = text.charCodeAt(i); if (c === 10 || c === 13 || isDelim(i)) break; i++; }
          if (i > s2) parts.push(text.slice(s2, i));
          value = parts.join('');
        } else {
          const s = i;
          while (i < n) { c = text.charCodeAt(i); if (c === 10 || c === 13 || isDelim(i)) break; i++; }
          value = text.slice(s, i);
        }
        if (keep) row.push(value);
        if (i >= n) break;
        if (isDelim(i)) {
          i += dl;
          if (consecutive) while (i < n && isDelim(i)) i += dl;
          if (i >= n || text.charCodeAt(i) === 10 || text.charCodeAt(i) === 13) {
            if (keep && !consecutive) row.push('');
            if (i >= n) break;
          } else continue;
        }
        // end of record
        if (text.charCodeAt(i) === 13 && text.charCodeAt(i + 1) === 10) i += 2; else i++;
        break;
      }
      if (keep) rows.push(row);
      rec++;
    }
    return { rows: rows, more: false };
  }

  /** Delimiter that splits the first lines most consistently (outside quotes). */
  function detectDelimiter(sample) {
    sample = String(sample).slice(0, 65536);
    const cands = [',', ';', '\t', '|'];
    const lines = [];
    let cur = {}, inQ = false;
    cands.forEach(function (d) { cur[d] = 0; });
    for (let i = 0; i < sample.length && lines.length < 40; i++) {
      const ch = sample[i];
      if (ch === '"') inQ = !inQ;
      else if (!inQ && (ch === '\n' || ch === '\r')) {
        if (ch === '\r' && sample[i + 1] === '\n') i++;
        lines.push(cur); cur = {}; cands.forEach(function (d) { cur[d] = 0; });
      } else if (!inQ && cur[ch] !== undefined) cur[ch]++;
    }
    if (lines.length < 40 && Object.keys(cur).some(function (k) { return cur[k]; })) lines.push(cur);
    let best = null, bestScore = 0;
    cands.forEach(function (d) {
      if (!lines.length || !lines[0][d]) return;
      const first = lines[0][d];
      let consistent = 0;
      lines.forEach(function (l) { if (l[d] === first) consistent++; });
      const score = consistent * 1000 + Math.min(first, 999) + (d === '\t' ? 1 : 0);
      if (score > bestScore) { bestScore = score; best = d; }
    });
    return best || ',';
  }

  // ---------- value classification ----------
  const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  function monthOf(s) {
    const l = s.toLowerCase().replace(/\.$/, '');
    if (l.length < 3) return 0;
    const i = MONTHS.indexOf(l.slice(0, 3));
    if (i < 0) return 0;
    const full = OX.MONTHS ? OX.MONTHS[i].toLowerCase() : null;
    if (l.length > 3 && full && full.indexOf(l) !== 0 && !(i === 8 && l === 'sept')) return 0;
    return i + 1;
  }
  function escRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
  const numRes = {};
  function numberRe(dec, th) {
    const key = dec + '|' + th;
    if (numRes[key]) return numRes[key];
    const D = escRe(dec), T = th ? escRe(th) : null;
    const intPart = T ? '(?:\\d{1,3}(?:' + T + '\\d{3})+|\\d+)' : '\\d+';
    const re = new RegExp('^(' + intPart + ')?(?:' + D + '(\\d*))?(?:[eE]([+-]?\\d+))?$');
    numRes[key] = re;
    return re;
  }
  const CURRENCY = /^[$€£¥₹]|[$€£¥₹]$|^(?:US\$|USD|EUR|GBP)\s?|\s?(?:USD|EUR|GBP)$/;
  /** Parse a number written with the given separators. -> {v, nf, flag} | null */
  function parseNumber(s, opts) {
    let t = s.trim();
    if (!t) return null;
    const dec = opts.decimal || '.', th = opts.thousands === undefined ? (dec === '.' ? ',' : '.') : opts.thousands;
    let neg = false, pct = false, cur = null;
    let m = /^\((.*)\)$/.exec(t);
    if (m) { neg = true; t = m[1].trim(); }
    if (t[0] === '-' || t[0] === '+' || t[0] === '−') { if (t[0] !== '+') neg = !neg; t = t.slice(1).trim(); }
    if (t.length > 1 && /[-−]$/.test(t) && /\d/.test(t[t.length - 2])) { neg = !neg; t = t.slice(0, -1); }
    const cm = CURRENCY.exec(t);
    if (cm) { cur = cm[0].trim(); t = (cm.index === 0 ? t.slice(cm[0].length) : t.slice(0, cm.index)).trim(); if (t[0] === '-') { neg = !neg; t = t.slice(1); } }
    if (t.endsWith('%')) { pct = true; t = t.slice(0, -1).trim(); }
    if (!t || !/\d/.test(t)) return null;
    const tt = th === ' ' ? t.replace(/[  ]/g, ' ') : t;
    m = numberRe(dec, th).exec(tt);
    if (!m || (!m[1] && m[2] === undefined) || (!m[1] && m[2] === '')) return null;
    const ip = (m[1] || '').split(th || '\u0000').join('');
    const fp = m[2] || '';
    const digits = (ip + fp).replace(/^0+/, '');
    let flag = null;
    if (/^0\d/.test(ip) && !m[3]) flag = 'leadingZero';
    else if (digits.replace(/0+$/, '').length > 15 && !m[3]) flag = 'precision';
    let v = parseFloat(ip + (fp ? '.' + fp : '') + (m[3] ? 'e' + m[3] : '')) || 0;
    if (neg) v = -v;
    let nf = null;
    const decs = fp.length;
    const grouped = th && m[1] && m[1].indexOf(th) >= 0;
    if (pct) { v = v / 100; nf = decs ? '0.' + '0'.repeat(decs) + '%' : '0%'; }
    else if (cur) {
      const sym = cur === '€' || cur === 'EUR' ? '[$€-x-euro2] ' : cur === '£' || cur === 'GBP' ? '£' : cur === '¥' ? '¥' : cur === '₹' ? '₹' : '$';
      nf = sym === '[$€-x-euro2] ' ? '#,##0' + (decs ? '.00' : '') + ' €' : sym + '#,##0' + (decs ? '.00' : '');
    } else if (m[3]) nf = '0.00E+00';
    else if (grouped) nf = decs ? '#,##0.' + '0'.repeat(Math.min(decs, 10)) : '#,##0';
    return { v: v, nf: nf, flag: flag };
  }

  function parseTime(t) {
    const m = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?\s*([ap]\.?m?\.?)?$/i.exec(t);
    if (!m) return null;
    let h = +m[1];
    const mi = +m[2], s = m[3] ? +m[3] : 0, frac = m[4] ? +('0.' + m[4]) : 0;
    if (mi > 59 || s > 59) return null;
    if (m[5]) { if (h < 1 || h > 12) return null; const pm = /^p/i.test(m[5]); if (h === 12) h = pm ? 12 : 0; else if (pm) h += 12; }
    else if (h > 23) return null;
    return { v: (h * 3600 + mi * 60 + s + frac) / 86400, nf: (m[5] ? 'h:mm' + (m[3] ? ':ss' : '') + ' AM/PM' : 'h:mm' + (m[3] ? ':ss' : '')), sec: !!m[3] };
  }
  function validYmd(y, mo, d) { return y >= 1900 && y <= 9999 && mo >= 1 && mo <= 12 && d >= 1 && d <= OX.daysInMonth(y, mo); }
  function fullYear(y, digits) { if (digits <= 2) return y < 30 ? 2000 + y : 1900 + y; return y; }
  const DATE_NF = { MDY: 'm/d/yyyy', DMY: 'd/m/yyyy', YMD: 'yyyy-mm-dd' };
  /** Parse a date (optionally with time). order: 'MDY' | 'DMY' | 'YMD'. -> {v, nf} | null */
  function parseDate(s, order) {
    let t = s.trim();
    if (!t || t.length > 40) return null;
    let time = null, m;
    // ISO 8601 with T separator (time zone suffixes are not converted: a zoned instant is not a wall-clock date)
    if ((m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?))?$/.exec(t))) {
      const y = +m[1], mo = +m[2], d = +m[3];
      if (!validYmd(y, mo, d)) return null;
      let v = OX.dateToSerial(y, mo, d), nf = 'yyyy-mm-dd';
      if (m[4]) { const tm = parseTime(m[4]); if (!tm) return null; v += tm.v; nf = 'yyyy-mm-dd h:mm' + (tm.sec ? ':ss' : ''); }
      return { v: v, nf: nf };
    }
    if ((m = /^(.*?\d)[ T]+(\d{1,2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?\s*(?:[ap]\.?m?\.?)?)$/i.exec(t))) { time = parseTime(m[2]); if (!time) return null; t = m[1].trim(); }
    let y, mo, d, nf;
    if ((m = /^(\d{1,4})([/.-])(\d{1,2})\2(\d{1,4})$/.exec(t))) {
      const a = m[1], b = m[3], c = m[4];
      if (a.length === 4 || order === 'YMD' && a.length !== 4 && c.length !== 4) { y = fullYear(+a, a.length); mo = +b; d = +c; nf = DATE_NF.YMD; if (c.length > 2) return null; }
      else if (c.length === 3 || a.length > 2 || b.length > 2) return null;
      else if (order === 'DMY') { d = +a; mo = +b; y = fullYear(+c, c.length); nf = DATE_NF.DMY; }
      else { mo = +a; d = +b; y = fullYear(+c, c.length); nf = DATE_NF.MDY; }
    } else if ((m = /^(\d{1,2})[\s.-]*([A-Za-z]{3,9}\.?)[\s.,-]*(\d{2}|\d{4})$/.exec(t))) {
      d = +m[1]; mo = monthOf(m[2]); y = fullYear(+m[3], m[3].length); nf = 'd-mmm-yyyy';
    } else if ((m = /^([A-Za-z]{3,9}\.?)[\s.-]*(\d{1,2})(?:st|nd|rd|th)?,?[\s.-]*(\d{4})$/.exec(t))) {
      mo = monthOf(m[1]); d = +m[2]; y = +m[3]; nf = 'mmm d, yyyy';
    } else return null;
    if (!mo || !validYmd(y, mo, d)) return null;
    let v = OX.dateToSerial(y, mo, d);
    if (time) { v += time.v; nf += ' h:mm' + (time.sec ? ':ss' : ''); }
    return { v: v, nf: nf };
  }

  /** Classify one field. -> {kind: 'empty'|'number'|'date'|'time'|'bool'|'text', ...} */
  function classify(s, opts) {
    if (s === null || s === undefined) return { kind: 'empty' };
    const t = String(s).trim();
    if (!t) return { kind: 'empty' };
    const u = t.toUpperCase();
    if (u === 'TRUE' || u === 'FALSE') return { kind: 'bool', v: u === 'TRUE' };
    if (/^\d/.test(t) || /^[-+(−$€£¥₹.,]/.test(t) || /^(US\$|USD|EUR|GBP)/.test(t)) {
      const n = parseNumber(t, opts);
      if (n) return { kind: 'number', v: n.v, nf: n.nf, flag: n.flag };
    }
    if (/\d/.test(t)) {
      const tm = parseTime(t);
      if (tm) return { kind: 'time', v: tm.v, nf: tm.nf };
      const d = parseDate(t, opts.dateOrder || 'MDY');
      if (d) return { kind: 'date', v: d.v, nf: d.nf };
    }
    return { kind: 'text' };
  }

  /** Guess delimiter, header row, date order and decimal separator. */
  function detect(text, opts) {
    opts = opts || {};
    const delimiter = detectDelimiter(text);
    const rows = parse(String(text).slice(0, 262144), { delimiter: delimiter, maxRows: 200 }).rows;
    // date order from unambiguous samples
    let dmy = 0, mdy = 0, ymd = 0;
    // decimal comma: numbers like 1,5 or 1.234,56 in a file not separated by commas
    let commaDec = 0, dotDec = 0;
    rows.forEach(function (r, i) {
      r.forEach(function (f) {
        const t = String(f).trim();
        let m = /^(\d{1,4})[/.-](\d{1,2})[/.-](\d{1,4})(?:\s|T|$)/.exec(t);
        if (m) {
          if (m[1].length === 4) ymd++;
          else if (+m[1] > 12 && +m[2] <= 12) dmy++;
          else if (+m[2] > 12 && +m[1] <= 12) mdy++;
        }
        if (i === 0) return;
        const u = t.replace(/^[$€£¥₹]\s?|\s?[$€£¥₹%]$/g, '');
        if (delimiter !== ',' && /^-?(\d{1,3}(\.\d{3})+|\d+),\d+$/.test(u) && !/^-?\d{1,3},\d{3}$/.test(u)) commaDec++;
        else if (/^-?(\d{1,3}(,\d{3})+|\d+)\.\d+$/.test(u) && !/^-?\d{1,3}\.\d{3}$/.test(u)) dotDec++;
      });
    });
    let dateOrder = opts.dateOrder || 'MDY';
    if (dmy > mdy && dmy >= ymd) dateOrder = 'DMY'; else if (mdy > dmy && mdy >= ymd) dateOrder = 'MDY'; else if (ymd > 0 && !dmy && !mdy) dateOrder = opts.dateOrder || 'MDY';
    const decimal = commaDec > dotDec ? ',' : '.';
    const thousands = decimal === ',' ? '.' : ',';
    const copts = { dateOrder: dateOrder, decimal: decimal, thousands: thousands };
    // header: first row is all distinct text and some column below it is not text (or the file is all text)
    let hasHeader = false;
    if (rows.length >= 2) {
      const first = rows[0];
      const allText = first.length > 0 && first.every(function (f) { return classify(f, copts).kind === 'text'; });
      const distinct = new Set(first.map(function (f) { return String(f).trim().toLowerCase(); })).size === first.length;
      if (allText && distinct) {
        const types = analyze(rows.slice(1), Object.assign({}, copts, { hasHeader: false }));
        hasHeader = types.some(function (c) { return c.auto !== 'general' && c.auto !== 'text'; }) ||
          types.every(function (c) { return c.kinds.text === c.n; }) || first.some(function (f, j) { return types[j] && types[j].kinds.text < types[j].n; });
      }
    }
    return { delimiter: delimiter, hasHeader: hasHeader, dateOrder: dateOrder, decimal: decimal, thousands: thousands };
  }

  /** Per-column statistics and the default column type (by majority). opts.hasHeader excludes row 0. */
  function analyze(rows, opts) {
    opts = opts || {};
    const start = opts.hasHeader ? 1 : 0;
    let ncol = 0;
    for (let i = 0; i < rows.length; i++) if (rows[i].length > ncol) ncol = rows[i].length;
    const cols = [];
    for (let j = 0; j < ncol; j++) cols.push({ n: 0, kinds: { number: 0, date: 0, time: 0, bool: 0, text: 0 }, leadingZero: 0, precision: 0, formula: 0, example: null });
    const lim = Math.min(rows.length, start + (opts.sample || 5000));
    for (let i = start; i < lim; i++) {
      const r = rows[i];
      for (let j = 0; j < r.length; j++) {
        const c = classify(r[j], opts);
        if (c.kind === 'empty') continue;
        const col = cols[j];
        col.n++;
        col.kinds[c.kind]++;
        if (c.flag === 'leadingZero') { col.leadingZero++; if (!col.example) col.example = String(r[j]).trim(); }
        if (c.flag === 'precision') { col.precision++; if (!col.example) col.example = String(r[j]).trim(); }
        if (c.kind === 'text' && /^\s*=/.test(r[j])) col.formula++;
      }
    }
    return cols.map(function (c, j) {
      const k = c.kinds, conv = k.number + k.date + k.time + k.bool;
      let auto = 'general', notice = null;
      const name = OX.colToName ? OX.colToName(j) : String(j + 1);
      if (!c.n) auto = 'general';
      else if (c.leadingZero || c.precision) {
        auto = 'text';
        notice = 'Column ' + name + ': ' + (c.leadingZero ? 'values with leading zeros (e.g. ' + c.example + ')' : 'numbers longer than 15 digits (e.g. ' + c.example + ')') + ' are kept as Text so no digits are lost.';
      } else if (k.text === 0) {
        if (k.date && k.date + k.time === c.n) auto = 'date';
        else if (k.number === c.n) auto = 'number';
      } else if (conv > 0 && k.text >= conv) {
        auto = 'text';
        notice = 'Column ' + name + ' is mostly text with some number- or date-like values; it is imported as Text so those values stay exactly as written.';
      }
      return { type: auto, auto: auto, notice: notice, n: c.n, kinds: k, formula: c.formula };
    });
  }

  /** Convert one field for a column type. -> {v, nf, ok, flag} */
  function convert(text, type, opts) {
    if (text === null || text === undefined || text === '') return { v: null, ok: true };
    const s = String(text);
    if (type === 'text') return { v: s, nf: '@', ok: true };
    const t = s.trim();
    if (!t) return { v: null, ok: true };
    if (type === 'number') {
      const n = parseNumber(t, opts);
      if (n) return { v: n.v, nf: n.nf, ok: true, flag: n.flag };
      return { v: s, ok: false };
    }
    if (type === 'date') {
      const d = parseDate(t, opts.dateOrder || 'MDY') || parseTime(t);
      if (d) return { v: d.v, nf: d.nf, ok: true };
      return { v: s, ok: false };
    }
    // general: like typing, but nothing is ever silently mangled
    if (t[0] === '=' && t.length > 1) return { v: s, ok: true, flag: 'formula' };
    const c = classify(t, opts);
    if (c.kind === 'number') {
      if (c.flag) return { v: s, ok: true, flag: c.flag };
      return { v: c.v, nf: c.nf, ok: true };
    }
    if (c.kind === 'date' || c.kind === 'time') return { v: c.v, nf: c.nf, ok: true };
    if (c.kind === 'bool') return { v: c.v, ok: true };
    return { v: s, ok: true };
  }

  /**
   * Write parsed rows into a sheet. opts: {r0, c0, columns:[{type}], hasHeader, dateOrder, decimal, thousands,
   * direct (no transaction: for a brand-new workbook), label}. Returns {rows, cols, notes}.
   */
  function load(wb, sheet, rows, opts) {
    opts = opts || {};
    const r0 = opts.r0 || 0, c0 = opts.c0 || 0;
    const cols = opts.columns || [];
    const styleCache = new Map();
    const styleFor = function (base, nf, b) {
      if (!nf && !b) return base;
      // styles are interned, so the base object identifies the style
      let byBase = styleCache.get(base || null);
      if (!byBase) { byBase = new Map(); styleCache.set(base || null, byBase); }
      const key = nf + '|' + b;
      let s = byBase.get(key);
      if (s === undefined) {
        const patch = {};
        if (nf) patch.nf = nf;
        if (b) patch.b = true;
        s = base ? OX.Style.merge(base, patch) : OX.Style.intern(patch);
        byBase.set(key, s);
      }
      return s;
    };
    const stats = { failed: {}, protectedVals: 0, formulas: 0, cutRows: 0, cutCols: 0 };
    // target columns (skipped columns collapse)
    const map = [];
    let maxCols = 0;
    for (let i = 0; i < rows.length; i++) if (rows[i].length > maxCols) maxCols = rows[i].length;
    let outC = 0;
    for (let j = 0; j < maxCols; j++) {
      const type = (cols[j] && cols[j].type) || 'general';
      if (type === 'skip') { map.push(-1); continue; }
      if (c0 + outC >= OX.MAX_COLS) { map.push(-1); stats.cutCols++; continue; }
      map.push(c0 + outC++);
    }
    const nRows = Math.min(rows.length, OX.MAX_ROWS - r0);
    stats.cutRows = rows.length - nRows;
    const write = function () {
      for (let i = 0; i < nRows; i++) {
        const row = rows[i], r = r0 + i;
        const header = opts.hasHeader && i === 0;
        for (let j = 0; j < row.length; j++) {
          const c = map[j];
          if (c === undefined || c < 0) continue;
          const text = row[j];
          const key = r * 16384 + c;
          const old = sheet.cells.get(key);
          if ((text === '' || text === null || text === undefined) && !old) continue;
          const type = (cols[j] && cols[j].type) || 'general';
          let res;
          if (header) res = { v: text === '' ? null : String(text), ok: true };
          else res = convert(text, type, opts);
          if (!res.ok) stats.failed[j] = (stats.failed[j] || 0) + 1;
          if (res.flag === 'leadingZero' || res.flag === 'precision') stats.protectedVals++;
          if (res.flag === 'formula') stats.formulas++;
          const base = old && old.s !== undefined ? old.s : (opts.direct ? null : sheet.styleAt(r, c));
          const s = styleFor(base, res.nf || null, header);
          const isText = typeof res.v === 'string';
          // strings that would read as a number/date/formula when edited keep the apostrophe-style flag
          const q = isText && res.nf !== '@' && (res.v[0] === '=' || (OX.NumFmt.parseInput(res.v).value !== res.v)) ? true : undefined;
          if (opts.direct) {
            const cell = {};
            if (res.v !== null) cell.v = res.v;
            if (s) cell.s = s;
            if (q) cell.q = true;
            if (cell.v === undefined && !cell.s) continue;
            sheet.cells.set(key, cell);
          } else wb.putCell(sheet, r, c, { v: res.v === null ? undefined : res.v, f: undefined, s: s || undefined, q: q });
        }
      }
    };
    if (opts.direct) { write(); if (sheet.invalidateExtents) sheet.invalidateExtents(); } else wb.tx(opts.label || 'Import Text', write);
    const notes = [];
    Object.keys(stats.failed).forEach(function (j) {
      const t = cols[j] && cols[j].type;
      notes.push(stats.failed[j] + ' value(s) in column ' + OX.colToName(map[j]) + ' could not be read as ' + (t === 'date' ? 'dates' : 'numbers') + ' and were kept as text.');
    });
    if (stats.protectedVals) notes.push(stats.protectedVals + ' value(s) with leading zeros or more than 15 digits were kept as text to avoid losing digits.');
    if (stats.formulas) notes.push(stats.formulas + ' value(s) starting with "=" were imported as text, not as formulas.');
    if (stats.cutRows) notes.push(stats.cutRows + ' row(s) beyond the sheet limit of ' + OX.MAX_ROWS + ' rows were not imported.');
    if (stats.cutCols) notes.push(stats.cutCols + ' column(s) beyond the sheet limit were not imported.');
    return { rows: nRows, cols: outC, notes: notes };
  }

  OX.TextImport = {
    ENCODINGS: ENCODINGS, supported: supported, sniff: sniff, decode: decode, validUtf8: validUtf8,
    parse: parse, detectDelimiter: detectDelimiter, detect: detect, classify: classify, analyze: analyze,
    convert: convert, load: load, parseNumber: parseNumber, parseDate: parseDate, parseTime: parseTime
  };
})(globalThis.OX = globalThis.OX || {});
