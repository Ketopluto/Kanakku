/* CSV / TSV import & export (RFC 4180).
 *  OX.CSV.parse(textOrBytes, {delimiter}) -> string[][]   (delimiter auto-detected among , ; \t | when omitted)
 *  OX.CSV.detectDelimiter(text) -> ',' | ';' | '\t' | '|'
 *  OX.CSV.stringify(rows, delimiter) -> string (CRLF line endings)
 *  OX.CSV.toBytes(rows, delimiter, {bom}) -> Uint8Array (UTF-8, built in chunks for very large output)
 *  OX.CSV.sheetToRows(sheet, {raw}) -> string[][] (formatted display text, or raw values when raw:true)
 *  OX.CSV.loadIntoSheet(wb, sheet, rows, {r0, c0}) -> {rows, cols}  (typed like user input, one undoable transaction)
 * Byte input is scanned directly (no whole-file string), so very large files are bounded only by memory. */
(function (OX) {
  'use strict';

  const CANDIDATES = [',', ';', '\t', '|'];

  /** Pick the delimiter that appears most consistently (outside quotes) across the first lines. */
  function detectDelimiter(sample) {
    sample = String(sample).slice(0, 65536);
    const lines = [];
    let cur = { ',': 0, ';': 0, '\t': 0, '|': 0 }, inQ = false;
    for (let i = 0; i < sample.length && lines.length < 30; i++) {
      const ch = sample[i];
      if (ch === '"') inQ = !inQ;
      else if (!inQ && (ch === '\n' || ch === '\r')) {
        if (ch === '\r' && sample[i + 1] === '\n') i++;
        lines.push(cur); cur = { ',': 0, ';': 0, '\t': 0, '|': 0 };
      } else if (!inQ && cur[ch] !== undefined) cur[ch]++;
    }
    if (lines.length < 30) lines.push(cur);
    let best = ',', bestScore = 0;
    CANDIDATES.forEach(function (d) {
      const first = lines[0][d];
      if (!first) return;
      let consistent = 0;
      lines.forEach(function (l) { if (l[d] === first) consistent++; });
      const score = consistent * 1000 + Math.min(first, 999);
      if (score > bestScore) { bestScore = score; best = d; }
    });
    return best;
  }

  /** Core RFC 4180 scanner over an abstract source (string or bytes). */
  function scan(len, code, slice, start, delim) {
    const rows = [];
    let row = [];
    let i = start;
    const QUOTE = 34, CR = 13, LF = 10;
    let fieldStarted = false; // anything consumed on the current line
    while (i < len) {
      let c = code(i);
      let value;
      if (c === QUOTE) {
        // quoted field
        const parts = [];
        let s = i + 1;
        i = s;
        for (;;) {
          while (i < len && code(i) !== QUOTE) i++;
          parts.push(slice(s, i));
          if (i >= len) break; // unterminated: take the rest
          if (i + 1 < len && code(i + 1) === QUOTE) { parts.push('"'); i += 2; s = i; continue; }
          i++; // closing quote
          break;
        }
        // tolerate junk between closing quote and delimiter
        const s2 = i;
        while (i < len) { c = code(i); if (c === delim || c === CR || c === LF) break; i++; }
        if (i > s2) parts.push(slice(s2, i));
        value = parts.length === 1 ? parts[0] : parts.join('');
      } else {
        const s = i;
        while (i < len) { c = code(i); if (c === delim || c === CR || c === LF) break; i++; }
        value = slice(s, i);
      }
      row.push(value);
      fieldStarted = true;
      if (i >= len) break;
      c = code(i);
      if (c === delim) {
        i++;
        if (i >= len) row.push('');
        continue;
      }
      // end of line
      if (c === CR && i + 1 < len && code(i + 1) === LF) i += 2; else i++;
      rows.push(row); row = []; fieldStarted = false;
    }
    if (fieldStarted) rows.push(row);
    return rows;
  }

  function parse(input, opts) {
    opts = opts || {};
    if (typeof input !== 'string') {
      let b = OX.Zip.toBytes(input);
      // UTF-16 with BOM -> decode to string (rare for CSV)
      if (b.length >= 2 && ((b[0] === 0xFF && b[1] === 0xFE) || (b[0] === 0xFE && b[1] === 0xFF))) {
        const le = b[0] === 0xFF, codes = [];
        const parts = [];
        for (let i = 2; i + 1 < b.length; i += 2) {
          codes.push(le ? b[i] | (b[i + 1] << 8) : (b[i] << 8) | b[i + 1]);
          if (codes.length >= 8192) { parts.push(String.fromCharCode.apply(null, codes)); codes.length = 0; }
        }
        parts.push(String.fromCharCode.apply(null, codes));
        return parse(parts.join(''), opts);
      }
      const start = b.length >= 3 && b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF ? 3 : 0;
      const delim = opts.delimiter || detectDelimiter(OX.Utf8.decode(b, start, Math.min(b.length, start + 65536)));
      const slice = function (s, e) {
        if (e - s <= 32) {
          let r = '';
          for (let k = s; k < e; k++) { const x = b[k]; if (x >= 128) return OX.Utf8.decode(b, s, e); r += String.fromCharCode(x); }
          return r;
        }
        return OX.Utf8.decode(b, s, e);
      };
      return scan(b.length, function (k) { return b[k]; }, slice, start, delim.charCodeAt(0));
    }
    const text = input;
    const start = text.charCodeAt(0) === 0xFEFF ? 1 : 0;
    const delim = opts.delimiter || detectDelimiter(text.slice(start, start + 65536));
    return scan(text.length, function (k) { return text.charCodeAt(k); }, function (s, e) { return text.slice(s, e); }, start, delim.charCodeAt(0));
  }

  function fieldText(v) {
    if (v === null || v === undefined) return '';
    if (typeof v === 'number') return OX.numToString(v);
    if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
    if (v instanceof OX.FormulaError) return v.code;
    return String(v);
  }
  function quoteField(s, delim) {
    if (s.indexOf(delim) >= 0 || s.indexOf('"') >= 0 || s.indexOf('\n') >= 0 || s.indexOf('\r') >= 0) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }
  function rowLine(row, delim) {
    const out = new Array(row.length);
    for (let j = 0; j < row.length; j++) out[j] = quoteField(fieldText(row[j]), delim);
    return out.join(delim) + '\r\n';
  }
  function stringify(rows, delimiter) {
    const d = delimiter || ',';
    const out = new Array(rows.length);
    for (let i = 0; i < rows.length; i++) out[i] = rowLine(rows[i], d);
    return out.join('');
  }
  function toBytes(rows, delimiter, opts) {
    const d = delimiter || ',';
    const b = OX.Utf8.builder();
    if (opts && opts.bom) b.pushBytes(new Uint8Array([0xEF, 0xBB, 0xBF]));
    for (let i = 0; i < rows.length; i++) b.push(rowLine(rows[i], d));
    return b.toBytes();
  }

  /** Sheet contents as text rows. opts.raw: unformatted values (numbers at 15 significant digits). */
  function sheetToRows(sheet, opts) {
    opts = opts || {};
    const ext = sheet.usedExtent();
    const rows = [];
    for (let r = 0; r <= ext.r2; r++) {
      const row = new Array(ext.c2 + 1);
      for (let c = 0; c <= ext.c2; c++) {
        const v = sheet.getValue(r, c);
        if (v === null || v === undefined) { row[c] = ''; continue; }
        if (!opts.raw && typeof v === 'number') {
          const st = sheet.styleAt(r, c);
          const nf = st && st.nf;
          try { row[c] = nf ? OX.NumFmt.format(v, nf).text : OX.NumFmt.formatGeneral(v); } catch (e) { row[c] = OX.numToString(v); }
          continue;
        }
        row[c] = fieldText(v);
      }
      rows.push(row);
    }
    return rows;
  }

  /** Put text rows into a sheet as if typed (numbers, dates, booleans recognised). */
  function loadIntoSheet(wb, sheet, rows, opts) {
    opts = opts || {};
    const r0 = opts.r0 || 0, c0 = opts.c0 || 0;
    let maxC = 0;
    wb.tx(opts.label || 'Import CSV', function () {
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (row.length > maxC) maxC = row.length;
        const r = r0 + i;
        if (r >= OX.MAX_ROWS) break;
        for (let j = 0; j < row.length; j++) {
          const c = c0 + j;
          if (c >= OX.MAX_COLS) break;
          const text = row[j];
          if ((text === '' || text === null || text === undefined) && !sheet.getCell(r, c)) continue;
          wb.setInput(sheet, r, c, text === null || text === undefined ? '' : String(text));
        }
      }
    });
    return { rows: rows.length, cols: maxC };
  }

  OX.CSV = { parse: parse, detectDelimiter: detectDelimiter, stringify: stringify, toBytes: toBytes, sheetToRows: sheetToRows, loadIntoSheet: loadIntoSheet };
})(globalThis.OX = globalThis.OX || {});
