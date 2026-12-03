/* Native lossless workbook format (.osheet): a single JSON document laid out one chunk per line so very
 * large files can be written and read incrementally (no single giant string is required for bytes I/O).
 *
 *  {"format":"opensheet","version":1, "props":..., "workbook":{...}, "styles":[...], "names":[...], "sheets":[{...}], "chunks":[
 *  {"s":0,"cells":[[r,c,{v,f,s,n,q}],...]}
 *  ,{"s":0,"cells":[...]}
 *  ]}
 *
 *  OX.Native.serialize(wb) -> JSON string          OX.Native.serializeBytes(wb) -> Uint8Array (UTF-8)
 *  OX.Native.deserialize(jsonStringOrBytes) -> Workbook (recalculated)
 * Sheet and workbook properties are serialized generically (Maps/Sets/errors are type-tagged), so fields added to the
 * model later round-trip without changes here. */
(function (OX) {
  'use strict';

  const FORMAT = 'opensheet';
  const VERSION = 1;
  const EXT = '.osheet';
  const CHUNK = 20000;
  const SKIP_SHEET = { wb: 1, cells: 1, spillMap: 1, id: 1 };
  const SKIP_WB = { props: 1, sheets: 1, names: 1, undoStack: 1, redoStack: 1, listeners: 1, circular: 1, version: 1, pass: 1, namesVersion: 1, importWarnings: 1 };
  const STYLE_MAPS = { colStyles: 1, rowStyles: 1 };

  function isPlain(o) {
    const p = Object.getPrototypeOf(o);
    return p === Object.prototype || p === null;
  }

  /** Generic tagged encoder (cycle-safe: only plain objects, arrays, Map, Set, errors are followed). */
  function enc(v, seen) {
    if (v === null || v === undefined) return v === null ? null : undefined;
    const t = typeof v;
    if (t === 'number') return isFinite(v) ? v : { $num: String(v) };
    if (t === 'string' || t === 'boolean') return v;
    if (t !== 'object') return undefined; // functions, symbols, bigint
    if (v instanceof OX.FormulaError) return { $err: v.code };
    if (seen.indexOf(v) >= 0) return undefined;
    seen.push(v);
    let out;
    if (Array.isArray(v)) out = v.map(function (x) { const e = enc(x, seen); return e === undefined ? null : e; });
    else if (v instanceof Map) { const a = []; v.forEach(function (x, k) { const e = enc(x, seen); if (e !== undefined) a.push([enc(k, seen), e]); }); out = { $map: a }; }
    else if (v instanceof Set) { const a = []; v.forEach(function (x) { const e = enc(x, seen); if (e !== undefined) a.push(e); }); out = { $set: a }; }
    else if (v.t && typeof v.t === 'string' && OX.Formula && isAst(v)) out = { $formula: OX.Formula.toString(v) };
    else if (isPlain(v)) {
      out = {};
      for (const k in v) {
        if (!Object.prototype.hasOwnProperty.call(v, k)) continue;
        const e = enc(v[k], seen);
        if (e !== undefined) out[k] = e;
      }
    }
    seen.pop();
    return out;
  }
  const AST_TYPES = { num: 1, str: 1, bool: 1, err: 1, ref: 1, name: 1, fn: 1, bin: 1, un: 1, pct: 1, paren: 1, arr: 1, referr: 1, missing: 1 };
  function isAst(v) {
    if (!AST_TYPES[v.t]) return false;
    switch (v.t) {
      case 'fn': return Array.isArray(v.args) && typeof v.name === 'string';
      case 'bin': return typeof v.op === 'string' && v.a !== undefined && v.b !== undefined;
      case 'ref': return typeof v.r1 === 'number' && Array.isArray(v.a);
      case 'missing': return Object.keys(v).length === 1;
      default: return 'v' in v || 'a' in v || 'rows' in v || 'name' in v || v.t === 'referr';
    }
  }
  function dec(v) {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(dec);
    if (v.$num !== undefined) return Number(v.$num);
    if (v.$err !== undefined) return OX.err(v.$err);
    if (v.$map !== undefined) { const m = new Map(); v.$map.forEach(function (p) { m.set(dec(p[0]), dec(p[1])); }); return m; }
    if (v.$set !== undefined) return new Set(v.$set.map(dec));
    if (v.$formula !== undefined) { try { return OX.Formula.parse(v.$formula); } catch (e) { return { t: 'err', v: '#NAME?' }; } }
    const o = {};
    for (const k in v) o[k] = dec(v[k]);
    return o;
  }

  function encValue(v) {
    if (v instanceof OX.FormulaError) return { e: v.code };
    if (typeof v === 'number' && !isFinite(v)) return { num: String(v) };
    return v;
  }
  function decValue(v) {
    if (v && typeof v === 'object') {
      if (v.e !== undefined) return OX.err(v.e);
      if (v.num !== undefined) return Number(v.num);
    }
    return v;
  }

  /** Emit the document as a sequence of strings to `sink(str)`. */
  function emit(wb, sink) {
    const styles = [], styleIdx = new Map();
    const styleId = function (s) {
      if (s === null) return -1;
      let i = styleIdx.get(s);
      if (i === undefined) { i = styles.length; styles.push(s); styleIdx.set(s, i); }
      return i;
    };
    // sheets (generic props) – styles referenced from col/row style maps go through the table
    const sheets = wb.sheets.map(function (sh) {
      const o = {};
      for (const k in sh) {
        if (!Object.prototype.hasOwnProperty.call(sh, k) || SKIP_SHEET[k] || k[0] === '_') continue;
        const v = sh[k];
        if (STYLE_MAPS[k] && v instanceof Map) {
          const a = [];
          v.forEach(function (s, key) { if (s) a.push([key, styleId(s)]); });
          o[k] = { $styles: a };
          continue;
        }
        const e = enc(v, []);
        if (e !== undefined) o[k] = e;
      }
      return o;
    });
    const wbo = {};
    for (const k in wb) {
      if (!Object.prototype.hasOwnProperty.call(wb, k) || SKIP_WB[k] || k[0] === '_') continue;
      const e = enc(wb[k], []);
      if (e !== undefined) wbo[k] = e;
    }
    const names = [];
    wb.names.forEach(function (def) { names.push({ name: def.name, formula: OX.Formula.toString(def.ast), sheet: def.sheet || null }); });
    // pass 1: complete the style table so the header can be written before the (streamed) cell chunks
    wb.sheets.forEach(function (sh) { sh.cells.forEach(function (cell) { if (cell.s !== undefined) styleId(cell.s); }); });
    const header = {
      format: FORMAT, version: VERSION, props: enc(wb.props || {}, []), workbook: wbo,
      styles: styles.map(function (s) { return enc(s, []); }), names: names, sheets: sheets
    };
    const hj = JSON.stringify(header);
    sink(hj.slice(0, -1) + ',"chunks":[');
    let first = true;
    wb.sheets.forEach(function (sh, si) {
      const keys = Array.from(sh.cells.keys()).sort(function (a, b) { return a - b; });
      for (let p = 0; p < keys.length; p += CHUNK) {
        const cells = [];
        for (let i = p; i < Math.min(keys.length, p + CHUNK); i++) {
          const k = keys[i];
          const cell = sh.cells.get(k);
          const o = {};
          if (cell.f) o.f = OX.Formula.toString(cell.f);
          else if (cell.v !== undefined && cell.v !== null) o.v = encValue(cell.v);
          if (cell.s !== undefined) o.s = styleId(cell.s);
          if (cell.n) o.n = cell.n;
          if (cell.q) o.q = 1;
          cells.push([Math.floor(k / 16384), k % 16384, o]);
        }
        sink((first ? '\n' : '\n,') + JSON.stringify({ s: si, cells: cells }));
        first = false;
      }
    });
    sink('\n]}');
  }

  function serialize(wb) {
    const parts = [];
    emit(wb, function (s) { parts.push(s); });
    return parts.join('');
  }
  function serializeBytes(wb) {
    const b = OX.Utf8.builder();
    emit(wb, function (s) { b.push(s); });
    return b.toBytes();
  }

  function build(header, chunks) {
    if (!header || header.format !== FORMAT) throw new Error('Not an OpenSheet file');
    if (header.version > VERSION) throw new Error('This file was saved by a newer version of OpenSheet (format ' + header.version + ')');
    const wb = new OX.Workbook();
    const styles = (header.styles || []).map(function (s) { return OX.Style.intern(dec(s)); });
    (header.sheets || []).forEach(function (so) {
      const sh = new OX.Sheet(wb, so.name);
      for (const k in so) {
        const v = so[k];
        if (v && v.$styles) {
          const m = new Map();
          v.$styles.forEach(function (p) { if (styles[p[1]]) m.set(p[0], styles[p[1]]); });
          sh[k] = m;
        } else sh[k] = dec(v);
      }
      wb.sheets.push(sh);
    });
    if (!wb.sheets.length) wb.sheets.push(new OX.Sheet(wb, 'Sheet1'));
    const wbo = header.workbook || {};
    for (const k in wbo) wb[k] = dec(wbo[k]);
    wb.props = Object.assign({ title: '', author: '' }, dec(header.props || {}));
    if (!(wb.activeSheet >= 0 && wb.activeSheet < wb.sheets.length)) wb.activeSheet = 0;
    const addChunk = function (ch) {
      const sh = wb.sheets[ch.s];
      if (!sh) return;
      const cells = ch.cells;
      for (let i = 0; i < cells.length; i++) {
        const r = cells[i][0], c = cells[i][1], o = cells[i][2];
        const cell = {};
        if (o.f !== undefined) {
          try { cell.f = OX.Formula.parse(o.f); } catch (e) { cell.v = '=' + o.f; cell.q = true; }
        } else if (o.v !== undefined) cell.v = decValue(o.v);
        if (o.s !== undefined) cell.s = o.s < 0 ? null : (styles[o.s] || null);
        if (o.n) cell.n = o.n;
        if (o.q) cell.q = true;
        sh.cells.set(r * 16384 + c, cell);
      }
    };
    chunks.forEach(addChunk);
    (header.names || []).forEach(function (n) {
      try { wb.defineName(n.name, n.formula, n.sheet || undefined); } catch (e) {
        try { wb.names.set((n.sheet ? n.sheet.toLowerCase() + '!' : '') + n.name.toUpperCase(), { name: n.name, ast: OX.Formula.parse(n.formula), sheet: n.sheet || null }); } catch (e2) { /* drop */ }
      }
    });
    wb.undoStack = []; wb.redoStack = [];
    wb.version++;
    wb.recalc();
    return wb;
  }

  function deserialize(input) {
    if (typeof input === 'string') {
      const doc = JSON.parse(input);
      return build(doc, doc.chunks || []);
    }
    const b = OX.Zip.toBytes(input);
    // line-structured fast path: header line, then one chunk per line
    let start = b.length >= 3 && b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF ? 3 : 0;
    let nl = b.indexOf(10, start);
    const firstLine = OX.Utf8.decode(b, start, nl < 0 ? b.length : nl).replace(/\r$/, '');
    if (nl < 0 || !/"chunks":\[$/.test(firstLine)) {
      const doc = JSON.parse(OX.Utf8.decode(b));
      return build(doc, doc.chunks || []);
    }
    const header = JSON.parse(firstLine + ']}');
    const chunks = [];
    let p = nl + 1;
    while (p < b.length) {
      let e = b.indexOf(10, p);
      if (e < 0) e = b.length;
      let line = OX.Utf8.decode(b, p, e).replace(/\r$/, '');
      p = e + 1;
      if (line[0] === ',') line = line.slice(1);
      if (!line || line === ']}') continue;
      chunks.push(JSON.parse(line));
    }
    return build(header, chunks);
  }

  OX.Native = { serialize: serialize, serializeBytes: serializeBytes, deserialize: deserialize, FORMAT: FORMAT, VERSION: VERSION, EXTENSION: EXT };
})(globalThis.OX = globalThis.OX || {});
