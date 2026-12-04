/* JSON import / export (pure JS, no DOM).
 *  OX.JSONIO.parse(textOrBytes) -> { headers: [string] | null, rows: [[value]], notes: [string] }
 *      value: number | string | boolean | null. Accepts an array of objects (columns = union of keys in first-seen
 *      order, nested objects flattened as 'a.b.c'), an array of arrays (headers null), an array of primitives
 *      (one 'value' column), an object wrapping one array of objects, or a single object (one row).
 *      Numbers with more than 15 significant digits are kept as their exact source text (never rounded silently).
 *  OX.JSONIO.toSheet(wb, sheet, parsed, {r0, c0, direct, label}) -> {rows, cols}
 *  OX.JSONIO.fromSheet(sheet, {rect, nest}) -> JSON text (array of objects keyed by the first row)
 *  OX.JSONIO.toBytes(sheet, opts) -> Uint8Array (UTF-8, no BOM) */
(function (OX) {
  'use strict';

  // Marker for numbers that would lose precision as doubles.
  function BigNum(text) { this.text = text; }

  function sigDigits(t) {
    let m = t.replace(/^-/, '').replace(/[eE].*$/, '').replace('.', '');
    m = m.replace(/^0+/, '');
    if (t.indexOf('.') >= 0) m = m.replace(/0+$/, ''); // trailing zeros after the point are not significant
    return m.length;
  }

  /** Strict JSON parser with line/column errors; big numbers become BigNum. */
  function parseJSON(src) {
    let i = 0;
    const n = src.length;
    const fail = function (msg) {
      let line = 1, col = 1;
      for (let k = 0; k < i && k < n; k++) { if (src.charCodeAt(k) === 10) { line++; col = 1; } else col++; }
      throw new Error('Invalid JSON: ' + msg + ' at line ' + line + ', column ' + col);
    };
    const ws = function () { while (i < n) { const c = src.charCodeAt(i); if (c === 32 || c === 9 || c === 10 || c === 13) i++; else break; } };
    const str = function () {
      i++; // opening quote
      let out = '', s = i;
      for (;;) {
        if (i >= n) fail('unterminated string');
        const c = src.charCodeAt(i);
        if (c === 34) { out += src.slice(s, i); i++; return out; }
        if (c < 32) fail('control character in string');
        if (c === 92) {
          out += src.slice(s, i);
          const e = src[i + 1];
          if (e === 'u') {
            const h = src.slice(i + 2, i + 6);
            if (!/^[0-9a-fA-F]{4}$/.test(h)) { i++; fail('bad \\u escape'); }
            out += String.fromCharCode(parseInt(h, 16)); i += 6;
          } else {
            const map = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
            if (map[e] === undefined) { i++; fail('bad escape \\' + (e || '')); }
            out += map[e]; i += 2;
          }
          s = i; continue;
        }
        i++;
      }
    };
    const numTok = function () {
      const m = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(src.slice(i, i + 400));
      if (!m) fail('unexpected character ' + JSON.stringify(src[i]));
      i += m[0].length;
      const t = m[0];
      if (sigDigits(t) > 15) return new BigNum(t);
      return Number(t);
    };
    const value = function (depth) {
      if (depth > 5000) fail('nesting too deep');
      ws();
      if (i >= n) fail('unexpected end of input');
      const ch = src[i];
      if (ch === '{') {
        i++; const o = {}; ws();
        if (src[i] === '}') { i++; return o; }
        for (;;) {
          ws();
          if (src[i] !== '"') fail('expected a property name');
          const k = str(); ws();
          if (src[i] !== ':') fail('expected ":"');
          i++;
          o[k] = value(depth + 1); ws();
          if (src[i] === ',') { i++; continue; }
          if (src[i] === '}') { i++; return o; }
          fail('expected "," or "}"');
        }
      }
      if (ch === '[') {
        i++; const a = []; ws();
        if (src[i] === ']') { i++; return a; }
        for (;;) {
          a.push(value(depth + 1)); ws();
          if (src[i] === ',') { i++; continue; }
          if (src[i] === ']') { i++; return a; }
          fail('expected "," or "]"');
        }
      }
      if (ch === '"') return str();
      if (src.startsWith('true', i)) { i += 4; return true; }
      if (src.startsWith('false', i)) { i += 5; return false; }
      if (src.startsWith('null', i)) { i += 4; return null; }
      return numTok();
    };
    const v = value(0);
    ws();
    if (i < n) fail('unexpected text after the JSON value');
    return v;
  }

  function toText(input) {
    if (typeof input === 'string') return input.charCodeAt(0) === 0xFEFF ? input.slice(1) : input;
    const b = OX.Zip.toBytes(input);
    const start = b.length >= 3 && b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF ? 3 : 0;
    return OX.Utf8.decode(b, start, b.length);
  }

  function isPlainObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof BigNum); }
  /** JSON text of a value that may contain BigNum markers (kept exact). */
  function stringifyExact(v) {
    if (v instanceof BigNum) return v.text;
    if (Array.isArray(v)) return '[' + v.map(stringifyExact).join(',') + ']';
    if (isPlainObj(v)) return '{' + Object.keys(v).map(function (k) { return JSON.stringify(k) + ':' + stringifyExact(v[k]); }).join(',') + '}';
    return JSON.stringify(v);
  }

  function parse(input) {
    const text = toText(input);
    let doc;
    const fast = !/\d[\d.]{15,}/.test(text);
    if (fast) {
      try { doc = JSON.parse(text); } catch (e) { doc = parseJSON(text); } // the strict parser reports line/column
    } else doc = parseJSON(text);
    const notes = [];
    let bigCount = 0, arrCount = 0, objArrCount = 0;
    const conv = function (v) { // leaf value -> cell value
      if (v === null || v === undefined) return null;
      if (v instanceof BigNum) { bigCount++; return v.text; }
      if (Array.isArray(v)) { if (v.some(isPlainObj)) objArrCount++; else arrCount++; return stringifyExact(v); }
      if (isPlainObj(v)) return Object.keys(v).length ? stringifyExact(v) : '{}';
      return v;
    };
    let headers = null, rows = [];
    if (isPlainObj(doc)) {
      const arrKeys = Object.keys(doc).filter(function (k) { return Array.isArray(doc[k]) && doc[k].length && doc[k].every(function (x) { return isPlainObj(x); }); });
      if (arrKeys.length === 1) {
        notes.push('Imported the records in "' + arrKeys[0] + '"' + (Object.keys(doc).length > 1 ? '; the other top-level properties (' + Object.keys(doc).filter(function (k) { return k !== arrKeys[0]; }).slice(0, 5).join(', ') + ') were not imported' : '') + '.');
        doc = doc[arrKeys[0]];
      } else doc = [doc];
    } else if (!Array.isArray(doc)) doc = [doc];
    const allArrays = doc.length > 0 && doc.every(Array.isArray);
    if (allArrays) {
      rows = doc.map(function (r) { return r.map(conv); });
    } else if (doc.some(isPlainObj)) {
      const keys = [], index = new Map();
      const flat = doc.map(function (rec) {
        const o = new Map();
        const walk = function (obj, prefix) {
          Object.keys(obj).forEach(function (k) {
            const v = obj[k], key = prefix + k;
            if (isPlainObj(v) && Object.keys(v).length) walk(v, key + '.');
            else o.set(key, v);
          });
        };
        if (isPlainObj(rec)) walk(rec, ''); else o.set('value', rec);
        o.forEach(function (v, k) { if (!index.has(k)) { index.set(k, keys.length); keys.push(k); } });
        return o;
      });
      headers = keys;
      rows = flat.map(function (o) { const row = new Array(keys.length).fill(null); o.forEach(function (v, k) { row[index.get(k)] = conv(v); }); return row; });
    } else {
      headers = ['value'];
      rows = doc.map(function (v) { return [conv(v)]; });
    }
    if (bigCount) notes.push(bigCount + ' number(s) with more than 15 significant digits were kept as text so no digits are lost.');
    if (arrCount) notes.push(arrCount + ' list value(s) were imported as JSON text.');
    if (objArrCount) notes.push(objArrCount + ' nested list(s) of objects were imported as JSON text.');
    return { headers: headers, rows: rows, notes: notes };
  }

  const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
  const ISO_DT = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?$/;
  /** Strict ISO date/datetime without a zone -> {v, nf} or null. */
  function isoDate(s) {
    let m = ISO_DATE.exec(s), y, mo, d, H = 0, M = 0, S = 0, timePart = false;
    if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; }
    else if ((m = ISO_DT.exec(s))) { y = +m[1]; mo = +m[2]; d = +m[3]; H = +m[4]; M = +m[5]; S = +(m[6] || 0) + (m[7] ? parseFloat(m[7]) : 0); timePart = true; }
    else return null;
    if (y < 1900 || mo < 1 || mo > 12 || d < 1 || d > OX.daysInMonth(y, mo) || H > 23 || M > 59 || S >= 60) return null;
    const v = OX.dateToSerial(y, mo, d) + (timePart ? OX.timeToSerial(H, M, S) : 0);
    return { v: v, nf: timePart ? 'yyyy-mm-dd hh:mm:ss' : 'yyyy-mm-dd' };
  }

  function toSheet(wb, sheet, parsed, opts) {
    opts = opts || {};
    const r0 = opts.r0 || 0, c0 = opts.c0 || 0;
    const bold = OX.Style.intern({ b: true });
    const styles = {};
    const st = function (nf) { return styles[nf] || (styles[nf] = OX.Style.intern({ nf: nf })); };
    let maxC = parsed.headers ? parsed.headers.length : 0;
    const write = function () {
      let r = r0;
      if (parsed.headers) {
        parsed.headers.forEach(function (h, j) { if (c0 + j < OX.MAX_COLS) wb.putCell(sheet, r, c0 + j, { v: String(h), f: undefined, s: bold }); });
        r++;
      }
      for (let i = 0; i < parsed.rows.length && r < OX.MAX_ROWS; i++, r++) {
        const row = parsed.rows[i];
        if (row.length > maxC) maxC = row.length;
        for (let j = 0; j < row.length; j++) {
          const v = row[j], c = c0 + j;
          if (v === null || v === undefined || c >= OX.MAX_COLS) continue;
          if (typeof v === 'string') {
            const d = isoDate(v);
            if (d) { wb.putCell(sheet, r, c, { v: d.v, f: undefined, s: st(d.nf) }); continue; }
          }
          wb.putCell(sheet, r, c, { v: v, f: undefined });
        }
      }
    };
    if (opts.direct) write(); else wb.tx(opts.label || 'Import JSON', write);
    return { rows: parsed.rows.length + (parsed.headers ? 1 : 0), cols: maxC };
  }

  function pad(n, w) { return String(n).padStart(w || 2, '0'); }
  function serialToIso(v, nf) {
    const d = OX.serialToDate(v);
    if (!d) return v;
    const clean = String(nf || '').replace(/"[^"]*"|\[[^\]]*\]|\\./g, '');
    const hasTime = /[hs]/i.test(clean) || v % 1 !== 0;
    const hasDate = /[dy]/i.test(clean) || /m{3,}/i.test(clean) || !/[hs]/i.test(clean);
    const date = pad(d.y, 4) + '-' + pad(d.m) + '-' + pad(d.d);
    const time = pad(d.H) + ':' + pad(d.M) + ':' + pad(d.S);
    if (hasDate && hasTime) return date + 'T' + time;
    if (hasTime) return time;
    return date;
  }

  function fromSheet(sheet, opts) {
    opts = opts || {};
    let rect = opts.rect;
    if (!rect) {
      let r1 = Infinity, c1 = Infinity;
      sheet.cells.forEach(function (cell, k) { if (!OX.cellHasContent(cell)) return; const r = Math.floor(k / 16384), c = k % 16384; if (r < r1) r1 = r; if (c < c1) c1 = c; });
      const ext = sheet.usedExtent();
      if (ext.r2 < 0) return '[]';
      rect = { r1: r1 === Infinity ? 0 : r1, c1: c1 === Infinity ? 0 : c1, r2: ext.r2, c2: ext.c2 };
    }
    const keys = [], seen = {};
    for (let c = rect.c1; c <= rect.c2; c++) {
      const hv = sheet.getValue(rect.r1, c);
      let k = hv === null || hv === undefined || hv === '' ? 'Column ' + (c + 1) : (hv instanceof OX.FormulaError ? hv.code : String(typeof hv === 'number' ? OX.numToString(hv) : hv));
      if (seen[k]) { let n = 2; while (seen[k + '_' + n]) n++; k = k + '_' + n; }
      seen[k] = true;
      keys.push(k);
    }
    const out = [];
    for (let r = rect.r1 + 1; r <= rect.r2; r++) {
      const vals = [];
      let any = false;
      for (let c = rect.c1; c <= rect.c2; c++) {
        let v = sheet.getValue(r, c);
        if (v === undefined) v = null;
        if (v instanceof OX.FormulaError) v = v.code;
        else if (typeof v === 'number') {
          if (!isFinite(v)) v = String(v);
          else {
            const st = sheet.styleAt(r, c);
            if (st && st.nf && OX.NumFmt.isDateFormat(st.nf)) v = serialToIso(v, st.nf);
          }
        }
        if (v !== null && v !== '') any = true;
        vals.push(v === '' ? null : v);
      }
      if (!any) continue;
      const obj = {};
      if (opts.nest) {
        keys.forEach(function (k, j) {
          const path = k.split('.');
          let o = obj, ok = path.every(function (p) { return p !== ''; });
          for (let i = 0; ok && i < path.length - 1; i++) {
            if (o[path[i]] === undefined) o[path[i]] = {};
            else if (!isPlainObj(o[path[i]])) { ok = false; break; }
            o = o[path[i]];
          }
          if (ok && o[path[path.length - 1]] === undefined) o[path[path.length - 1]] = vals[j];
          else obj[k] = vals[j]; // conflicting paths stay flat
        });
      } else keys.forEach(function (k, j) { obj[k] = vals[j]; });
      out.push(obj);
    }
    return JSON.stringify(out, null, 2);
  }

  function toBytes(sheet, opts) { return OX.Utf8.encode(fromSheet(sheet, opts)); }

  OX.JSONIO = { parse: parse, toSheet: toSheet, fromSheet: fromSheet, toBytes: toBytes, isoDate: isoDate };
})(globalThis.OX = globalThis.OX || {});
