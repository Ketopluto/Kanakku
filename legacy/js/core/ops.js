/* Editing operations on a workbook (pure, no DOM). All mutations run inside wb transactions so they
 * are undoable. Rect = {r1, c1, r2, c2} (0-based, inclusive). */
(function (OX) {
  'use strict';
  const F = OX.Formula;
  const Ops = OX.Ops = {};

  function rectArea(r) { return (r.r2 - r.r1 + 1) * (r.c2 - r.c1 + 1); }
  Ops.isFullCols = function (r) { return r.r1 === 0 && r.r2 === OX.MAX_ROWS - 1; };
  Ops.isFullRows = function (r) { return r.c1 === 0 && r.c2 === OX.MAX_COLS - 1; };

  /** Iterate cell keys in rect that exist in the sheet (sparse) */
  function existingKeys(sheet, rect) {
    const out = [];
    if (rectArea(rect) <= sheet.cells.size * 2 && rectArea(rect) < 200000) {
      for (let r = rect.r1; r <= rect.r2; r++) for (let c = rect.c1; c <= rect.c2; c++) { const k = r * 16384 + c; if (sheet.cells.has(k)) out.push(k); }
      return out;
    }
    sheet.cells.forEach(function (cell, k) {
      const r = Math.floor(k / 16384), c = k % 16384;
      if (r >= rect.r1 && r <= rect.r2 && c >= rect.c1 && c <= rect.c2) out.push(k);
    });
    return out;
  }
  Ops.existingKeys = existingKeys;

  /** Clip a rect to the used/formatted area (for whole row/col selections). */
  Ops.clipToUsed = function (sheet, rect) {
    const ext = sheet.formattedExtent();
    return { r1: rect.r1, c1: rect.c1, r2: Math.min(rect.r2, Math.max(ext.r2, rect.r1)), c2: Math.min(rect.c2, Math.max(ext.c2, rect.c1)) };
  };

  // ---------- Formatting ----------
  /** Merge a style patch into every cell of rect (patch values null => remove that attribute). */
  Ops.applyStyle = function (wb, sheet, rect, patch, label) {
    wb.tx(label || 'Format', function () {
      const fullC = Ops.isFullCols(rect), fullR = Ops.isFullRows(rect);
      if (fullC) for (let c = rect.c1; c <= rect.c2; c++) wb.setMapValue(sheet.colStyles, c, OX.Style.merge(sheet.colStyles.get(c), patch));
      if (fullR && !fullC) for (let r = rect.r1; r <= rect.r2; r++) wb.setMapValue(sheet.rowStyles, r, OX.Style.merge(sheet.rowStyles.get(r), patch));
      if (fullC || fullR) {
        existingKeys(sheet, rect).forEach(function (k) {
          const cell = sheet.cells.get(k);
          wb.setStyle(sheet, Math.floor(k / 16384), k % 16384, OX.Style.merge(cell.s, patch));
        });
        // cells that have row styles crossing formatted columns need explicit cell styles
        if (fullC) sheet.rowStyles.forEach(function (rs, r) {
          for (let c = rect.c1; c <= rect.c2; c++) if (!sheet.cells.has(r * 16384 + c)) wb.setStyle(sheet, r, c, OX.Style.merge(rs, patch));
        });
        return;
      }
      for (let r = rect.r1; r <= rect.r2; r++) for (let c = rect.c1; c <= rect.c2; c++) {
        wb.setStyle(sheet, r, c, OX.Style.merge(sheet.styleAt(r, c), patch));
      }
    });
  };

  /** Apply borders preset to a rect: 'all'|'outer'|'none'|'top'|'bottom'|'left'|'right'|'inner'|'thickOuter'|'bottomDouble' */
  Ops.applyBorders = function (wb, sheet, rect, preset, color, styleName) {
    const b = { s: styleName || 'thin', c: color || '#000000' };
    const rr = Ops.isFullCols(rect) || Ops.isFullRows(rect) ? Ops.clipToUsed(sheet, rect) : rect;
    wb.tx('Borders', function () {
      for (let r = rr.r1; r <= rr.r2; r++) for (let c = rr.c1; c <= rr.c2; c++) {
        const p = {};
        const top = r === rr.r1, bot = r === rr.r2, left = c === rr.c1, right = c === rr.c2;
        switch (preset) {
          case 'none': p.bt = null; p.bb = null; p.bl = null; p.br = null; break;
          case 'all': p.bt = b; p.bb = b; p.bl = b; p.br = b; break;
          case 'outer': if (top) p.bt = b; if (bot) p.bb = b; if (left) p.bl = b; if (right) p.br = b; break;
          case 'thickOuter': { const t = { s: 'medium', c: b.c }; if (top) p.bt = t; if (bot) p.bb = t; if (left) p.bl = t; if (right) p.br = t; break; }
          case 'inner': if (!top) p.bt = b; if (!bot) p.bb = b; if (!left) p.bl = b; if (!right) p.br = b; break;
          case 'top': if (top) p.bt = b; break;
          case 'bottom': if (bot) p.bb = b; break;
          case 'left': if (left) p.bl = b; break;
          case 'right': if (right) p.br = b; break;
          case 'bottomDouble': if (bot) p.bb = { s: 'double', c: b.c }; break;
        }
        if (Object.keys(p).length) wb.setStyle(sheet, r, c, OX.Style.merge(sheet.styleAt(r, c), p));
      }
    });
  };

  /** Clear: what = 'all' | 'contents' | 'formats' | 'notes' */
  Ops.clear = function (wb, sheet, rect, what) {
    wb.tx('Clear', function () {
      existingKeys(sheet, rect).forEach(function (k) {
        const r = Math.floor(k / 16384), c = k % 16384;
        const cell = sheet.cells.get(k);
        if (what === 'contents') { if (cell.f || cell.v !== undefined) wb.putCell(sheet, r, c, { v: undefined, f: undefined, q: undefined }); }
        else if (what === 'formats') wb.setStyle(sheet, r, c, null);
        else if (what === 'notes') wb.setNote(sheet, r, c, null);
        else wb._put(sheet, k, null);
      });
      if (what === 'formats' || what === 'all') {
        if (Ops.isFullCols(rect)) for (let c = rect.c1; c <= rect.c2; c++) if (sheet.colStyles.has(c)) wb.setMapValue(sheet.colStyles, c, null);
        if (Ops.isFullRows(rect)) for (let r = rect.r1; r <= rect.r2; r++) if (sheet.rowStyles.has(r)) wb.setMapValue(sheet.rowStyles, r, null);
      }
      if (what === 'all') {
        const keep = sheet.merges.filter(function (m) { return !(m.r1 >= rect.r1 && m.r2 <= rect.r2 && m.c1 >= rect.c1 && m.c2 <= rect.c2); });
        if (keep.length !== sheet.merges.length) wb.setProp(sheet, 'merges', keep);
      }
    });
  };

  // ---------- Merge ----------
  Ops.merge = function (wb, sheet, rect, mode) {
    // mode: 'merge' (keep top-left value), 'center' (merge & center), 'across' (merge each row)
    if (rect.r1 === rect.r2 && rect.c1 === rect.c2) return;
    const rects = mode === 'across' ? range(rect.r1, rect.r2).map(function (r) { return { r1: r, c1: rect.c1, r2: r, c2: rect.c2 }; }) : [rect];
    wb.tx('Merge cells', function () {
      let merges = sheet.merges.filter(function (m) { return !(m.r1 <= rect.r2 && m.r2 >= rect.r1 && m.c1 <= rect.c2 && m.c2 >= rect.c1); });
      rects.forEach(function (rr) {
        if (rr.c1 === rr.c2 && rr.r1 === rr.r2) return;
        merges.push({ r1: rr.r1, c1: rr.c1, r2: rr.r2, c2: rr.c2 });
        // clear everything except top-left content
        existingKeys(sheet, rr).forEach(function (k) {
          const r = Math.floor(k / 16384), c = k % 16384;
          if (r === rr.r1 && c === rr.c1) return;
          const cell = sheet.cells.get(k);
          if (cell.f || (cell.v !== undefined && cell.v !== null)) wb.putCell(sheet, r, c, { v: undefined, f: undefined });
        });
        if (mode === 'center') wb.setStyle(sheet, rr.r1, rr.c1, OX.Style.merge(sheet.styleAt(rr.r1, rr.c1), { ha: 'center', va: 'middle' }));
      });
      wb.setProp(sheet, 'merges', merges);
    });
  };
  Ops.unmerge = function (wb, sheet, rect) {
    wb.tx('Unmerge cells', function () {
      wb.setProp(sheet, 'merges', sheet.merges.filter(function (m) { return !(m.r1 <= rect.r2 && m.r2 >= rect.r1 && m.c1 <= rect.c2 && m.c2 >= rect.c1); }));
    });
  };
  function range(a, b) { const o = []; for (let i = a; i <= b; i++) o.push(i); return o; }

  // ---------- Clipboard ----------
  /** Capture a block for copy/cut. */
  Ops.copy = function (wb, sheet, rect, cut) {
    const rows = [];
    for (let r = rect.r1; r <= rect.r2; r++) {
      const row = [];
      for (let c = rect.c1; c <= rect.c2; c++) {
        const cell = sheet.getCell(r, c);
        const val = sheet.getValue(r, c);
        row.push({ v: cell ? cell.v : undefined, f: cell ? cell.f : undefined, s: cell ? cell.s : sheet.styleAt(r, c), n: cell ? cell.n : undefined, q: cell ? cell.q : undefined, val: val });
      }
      rows.push(row);
    }
    const merges = sheet.merges.filter(function (m) { return m.r1 >= rect.r1 && m.r2 <= rect.r2 && m.c1 >= rect.c1 && m.c2 <= rect.c2; })
      .map(function (m) { return { r1: m.r1 - rect.r1, c1: m.c1 - rect.c1, r2: m.r2 - rect.r1, c2: m.c2 - rect.c1 }; });
    const colW = [], rowH = [];
    for (let c = rect.c1; c <= rect.c2; c++) colW.push(sheet.colWidths.get(c));
    // conditional formats and validations over the copied cells: the parts inside it, relative to its top-left
    const rules = [];
    [['condFormats', false], ['validations', true]].forEach(function (kv) {
      (sheet[kv[0]] || []).forEach(function (x) {
        const pieces = [];
        x.ranges.forEach(function (g) {
          const r1 = Math.max(g.r1, rect.r1), r2 = Math.min(g.r2, rect.r2), c1 = Math.max(g.c1, rect.c1), c2 = Math.min(g.c2, rect.c2);
          if (r1 <= r2 && c1 <= c2) pieces.push({ r1: r1 - rect.r1, c1: c1 - rect.c1, r2: r2 - rect.r1, c2: c2 - rect.c1 });
        });
        if (!pieces.length) return;
        const rest = OX.deepClone(x); delete rest.ranges;
        rules.push({ validation: kv[1], anchor: { r: x.ranges[0].r1, c: x.ranges[0].c1 }, pieces: pieces, rule: rest });
      });
    });
    return { sheetId: sheet.id, rect: Object.assign({}, rect), rows: rows, merges: merges, cut: !!cut, colW: colW, rowH: rowH, rules: rules, wbRef: wb };
  };

  // ---------- rules travelling with pasted cells ----------
  /** g with e taken out: up to four rectangles (above, below, left, right). */
  function minusRect(g, e) {
    if (g.r2 < e.r1 || g.r1 > e.r2 || g.c2 < e.c1 || g.c1 > e.c2) return [g];
    const out = [];
    if (g.r1 < e.r1) out.push({ r1: g.r1, c1: g.c1, r2: e.r1 - 1, c2: g.c2 });
    if (g.r2 > e.r2) out.push({ r1: e.r2 + 1, c1: g.c1, r2: g.r2, c2: g.c2 });
    const r1 = Math.max(g.r1, e.r1), r2 = Math.min(g.r2, e.r2);
    if (g.c1 < e.c1) out.push({ r1: r1, c1: g.c1, r2: r2, c2: e.c1 - 1 });
    if (g.c2 > e.c2) out.push({ r1: r1, c1: e.c2 + 1, r2: r2, c2: g.c2 });
    return out;
  }
  /** A rule's formulas with relative references moved by (dr, dc). */
  function translateRule(rule, isValidation, dr, dc) {
    if (!dr && !dc) return rule;
    return F.adjustRule(rule, isValidation, function (ast) { const t = F.translate(ast, dr, dc); return { ast: t, changed: F.toString(t) !== F.toString(ast) }; });
  }
  /** The rules with the cells of rect taken out (rules left with none go); a rule whose first area moves is
   * rewritten to read the same cells (formulas read relative to the first area's top-left). */
  function rulesWithout(list, rect, isValidation) {
    let changed = false;
    const out = [];
    list.forEach(function (x) {
      const ranges = [];
      let cut = false;
      x.ranges.forEach(function (g) { const p = minusRect(g, rect); if (p.length !== 1 || p[0] !== g) cut = true; p.forEach(function (q) { ranges.push(q); }); });
      if (!cut) { out.push(x); return; }
      changed = true;
      if (!ranges.length) return;
      const y = translateRule(x, isValidation, ranges[0].r1 - x.ranges[0].r1, ranges[0].c1 - x.ranges[0].c1);
      out.push(Object.assign({}, y, { ranges: ranges }));
    });
    return changed ? out : list;
  }
  /** Paste's rules: the target area loses its own, then gets the copied ones (conditional formats with All and
   * Formats, validations with All); a cut takes them from the source. */
  function pasteRules(wb, sheet, srcSheet, clip, mode, R, C, bh, bw, ny, nx) {
    if (!clip.rules || (mode !== 'all' && mode !== 'formats')) return;
    const area = { r1: R, c1: C, r2: R + bh * ny - 1, c2: C + bw * nx - 1 };
    [['condFormats', false], ['validations', true]].forEach(function (kv) {
      const prop = kv[0], isV = kv[1];
      if (isV && mode !== 'all') return;
      if (clip.cut && srcSheet) { const l = rulesWithout(srcSheet[prop], clip.rect, isV); if (l !== srcSheet[prop]) wb.setProp(srcSheet, prop, l); }
      const mine = clip.rules.filter(function (x) { return x.validation === isV; });
      let list = rulesWithout(sheet[prop], area, isV);
      mine.forEach(function (x) {
        const ranges = [];
        for (let ty = 0; ty < ny; ty++) for (let tx = 0; tx < nx; tx++) {
          x.pieces.forEach(function (p) { ranges.push({ r1: R + ty * bh + p.r1, c1: C + tx * bw + p.c1, r2: R + ty * bh + p.r2, c2: C + tx * bw + p.c2 }); });
        }
        // a copy shifts relative references as a copied formula does; a move keeps them (the cut fixes the rest)
        const n = ranges[0], dr = R - clip.rect.r1, dc = C - clip.rect.c1;
        const y = translateRule(x.rule, isV, n.r1 - x.anchor.r - (clip.cut ? dr : 0), n.c1 - x.anchor.c - (clip.cut ? dc : 0));
        list = list.concat([Object.assign({ ranges: ranges }, OX.deepClone(y))]);
      });
      if (list !== sheet[prop]) wb.setProp(sheet, prop, list);
    });
  }

  /** Plain-text (TSV) representation of the displayed values of a rect. */
  Ops.toTSV = function (wb, sheet, rect) {
    const lines = [];
    for (let r = rect.r1; r <= rect.r2; r++) {
      if (sheet.isRowHidden(r) && rect.r2 > rect.r1) continue;
      const cells = [];
      for (let c = rect.c1; c <= rect.c2; c++) {
        const v = sheet.getValue(r, c);
        const s = sheet.styleAt(r, c);
        let t = OX.NumFmt.format(v, s && s.nf).text;
        if (/[\t\n"]/.test(t)) t = '"' + t.replace(/"/g, '""') + '"';
        cells.push(t);
      }
      lines.push(cells.join('\t'));
    }
    return lines.join('\r\n');
  };
  Ops.toHTML = function (wb, sheet, rect) {
    let h = '<table>';
    for (let r = rect.r1; r <= rect.r2; r++) {
      h += '<tr>';
      for (let c = rect.c1; c <= rect.c2; c++) {
        const v = sheet.getValue(r, c);
        const s = sheet.styleAt(r, c) || {};
        const t = OX.NumFmt.format(v, s.nf).text;
        let css = '';
        if (s.b) css += 'font-weight:bold;';
        if (s.i) css += 'font-style:italic;';
        if (s.color) css += 'color:' + s.color + ';';
        if (s.fill) css += 'background:' + s.fill + ';';
        h += '<td' + (css ? ' style="' + css + '"' : '') + '>' + t.replace(/&/g, '&amp;').replace(/</g, '&lt;') + '</td>';
      }
      h += '</tr>';
    }
    return h + '</table>';
  };

  // ---------- the clipboard between workbooks ----------
  // Another window or tab has a page, and a clip, of its own: a copy reaches it only through the system clipboard.
  // Ops.clipToData writes a copy as JSON (the app puts it beside text/plain and text/html, under a type of its
  // own) and Ops.clipFromData reads it back into a clip for Ops.paste, so the cells arrive as in a paste within
  // one workbook: formulas (as text, written at the copied cells: Ops.paste moves their relative references to
  // the target), values, styles, notes, merges, conditional formats and validations. The data comes from the
  // clipboard, which any page or application can write, so reading it keeps only what a clip can hold.
  Ops.CLIP_DATA_MAX_CELLS = 1000000; // past this, other workbooks get the text and HTML only
  const UNSAFE_KEY = new Set(['__proto__', 'constructor', 'prototype']);
  function encValue(v) {
    if (v instanceof OX.FormulaError) return { $err: v.code };
    if (typeof v === 'number' && !isFinite(v)) return { $num: String(v) };
    if (Array.isArray(v)) return v.map(encValue);
    return v === undefined ? null : v;
  }
  /** A cell value back from the clipboard: text, number, boolean, error, or (a spill's anchor) rows of them. */
  function decValue(v, depth) {
    if (v === null || v === undefined) return undefined;
    const t = typeof v;
    if (t === 'string' || t === 'boolean') return v;
    if (t === 'number') return isFinite(v) ? v : undefined;
    if (Array.isArray(v)) return (depth || 0) < 2 ? v.map(function (x) { const d = decValue(x, (depth || 0) + 1); return d === undefined ? null : d; }) : undefined;
    if (t === 'object' && typeof v.$err === 'string' && OX.ERRORS.indexOf(v.$err) >= 0) return OX.err(v.$err);
    if (t === 'object' && typeof v.$num === 'string') return Number(v.$num);
    return undefined;
  }
  /** Plain data (strings, numbers, booleans, arrays, objects) and nothing else. */
  function decPlain(v, depth) {
    if (v === null || typeof v !== 'object') return v;
    if (depth > 8) return undefined;
    if (Array.isArray(v)) return v.map(function (x) { return decPlain(x, depth + 1); });
    const o = {};
    for (const k in v) if (Object.prototype.hasOwnProperty.call(v, k) && !UNSAFE_KEY.has(k)) { const d = decPlain(v[k], depth + 1); if (d !== undefined) o[k] = d; }
    return o;
  }
  function isRect(g, maxR, maxC) {
    return !!g && [g.r1, g.c1, g.r2, g.c2].every(function (n) { return n === Math.floor(n) && n >= 0; }) && g.r1 <= g.r2 && g.c1 <= g.c2 && g.r2 < maxR && g.c2 < maxC;
  }

  /** The clip as JSON for the clipboard (null when it is too large). who: {id, book} names the copy and its workbook. */
  Ops.clipToData = function (clip, who) {
    if (clip.rows.length * clip.rows[0].length > Ops.CLIP_DATA_MAX_CELLS) return null;
    const styles = [], styleIdx = new Map();
    const styleId = function (s) {
      let i = styleIdx.get(s);
      if (i === undefined) { i = styles.length; styles.push(s); styleIdx.set(s, i); }
      return i;
    };
    const rows = clip.rows.map(function (row) {
      return row.map(function (x) {
        const o = {};
        const f = x.f && typeof x.f === 'object' ? F.toString(x.f) : undefined;
        if (f !== undefined) o.f = f;
        if (x.v !== undefined && x.v !== null) o.v = encValue(x.v);
        // what the cell shows, for Paste Values: a formula's result, or a spilled value (a cell with no value of its own)
        if (x.val !== undefined && x.val !== null && (f !== undefined || o.v === undefined)) o.val = encValue(x.val);
        if (x.s) o.s = styleId(x.s);
        if (typeof x.n === 'string' && x.n) o.n = x.n;
        if (x.q) o.q = 1;
        return o;
      });
    });
    return JSON.stringify({
      kanakku: 1, id: who.id, book: who.book, rect: clip.rect, rows: rows, styles: styles, merges: clip.merges,
      colW: clip.colW.map(function (w) { return w === undefined ? null : w; }), rules: clip.rules
    });
  };

  /** The clipboard's JSON, parsed, when it is a copy this version reads ({id, book, rect, rows, ...}); else null. */
  Ops.readClipData = function (json) {
    if (!json || typeof json !== 'string') return null;
    let d;
    try { d = JSON.parse(json); } catch (e) { return null; }
    if (!d || typeof d !== 'object' || d.kanakku !== 1 || !Array.isArray(d.rows) || !d.rows.length || !Array.isArray(d.rows[0]) || !d.rows[0].length) return null;
    if (!isRect(d.rect, OX.MAX_ROWS, OX.MAX_COLS) || d.rect.r2 - d.rect.r1 + 1 !== d.rows.length) return null;
    const w = d.rect.c2 - d.rect.c1 + 1;
    if (!d.rows.every(function (row) { return Array.isArray(row) && row.length === w; })) return null;
    return d;
  };

  /** A clip for Ops.paste into wb from the clipboard's copy (Ops.readClipData), or null. A copy pastes as a copy
   * (a cut in another workbook leaves its cells there, so references move as for a copy). References to sheets
   * wb doesn't have become #REF!, as when a sheet is deleted; `missing` names those sheets. References to
   * sheets it has read them; names and tables resolve in wb. -> {clip, missing: [sheet name]} */
  Ops.clipFromData = function (d, wb) {
    if (!d) return null;
    const styles = (Array.isArray(d.styles) ? d.styles : []).map(function (s) {
      if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
      const o = {};
      for (const k in s) {
        if (!Object.prototype.hasOwnProperty.call(s, k) || UNSAFE_KEY.has(k)) continue;
        const v = s[k];
        const p = decPlain(v, 1); // borders are {s, c}
        if (p !== undefined && p !== null) o[k] = p;
      }
      return OX.Style.intern(o);
    });
    const missing = [];
    const resolve = function (ast) {
      const gone = [];
      F.walk(ast, function (n) {
        if ((n.t === 'ref' || n.t === 'name') && n.sheet && !wb.getSheet(n.sheet) && gone.indexOf(n.sheet.toLowerCase()) < 0) {
          gone.push(n.sheet.toLowerCase());
          if (!missing.some(function (m) { return m.toLowerCase() === n.sheet.toLowerCase(); })) missing.push(n.sheet);
        }
      });
      gone.forEach(function (name) { ast = F.deleteSheetRefs(ast, name).ast; });
      return { ast: ast, changed: gone.length > 0 };
    };
    const rows = d.rows.map(function (row) {
      return row.map(function (o) {
        o = o && typeof o === 'object' ? o : {};
        const x = { v: decValue(o.v), f: undefined, s: (o.s === Math.floor(o.s) && styles[o.s]) || null, n: typeof o.n === 'string' && o.n ? o.n : undefined, q: !!o.q, val: undefined };
        if (Array.isArray(x.v)) x.v = undefined;
        x.val = o.val !== undefined ? decValue(o.val) : x.v;
        if (typeof o.f === 'string') {
          try { x.f = resolve(F.parse(o.f)).ast; } catch (e) {
            // a formula this version can't read pastes as the value it showed
            x.v = Array.isArray(x.val) ? (x.val[0] || [])[0] : x.val;
            if (x.v === null) x.v = undefined;
          }
        }
        return x;
      });
    });
    const h = rows.length, w = rows[0].length;
    const merges = (Array.isArray(d.merges) ? d.merges : []).filter(function (m) { return isRect(m, h, w); })
      .map(function (m) { return { r1: m.r1, c1: m.c1, r2: m.r2, c2: m.c2 }; });
    const colW = rows[0].map(function (_x, j) { const v = Array.isArray(d.colW) ? d.colW[j] : undefined; return typeof v === 'number' && isFinite(v) && v >= 0 ? v : undefined; });
    const rules = (Array.isArray(d.rules) ? d.rules : []).filter(function (x) {
      return x && typeof x === 'object' && x.rule && typeof x.rule === 'object' && !Array.isArray(x.rule) && x.anchor && x.anchor.r === Math.floor(x.anchor.r) && x.anchor.c === Math.floor(x.anchor.c)
        && Array.isArray(x.pieces) && x.pieces.length && x.pieces.every(function (p) { return isRect(p, h, w); });
    }).map(function (x) {
      const isV = !!x.validation;
      const rule = F.adjustRule(decPlain(x.rule, 1), isV, resolve);
      return { validation: isV, anchor: { r: x.anchor.r, c: x.anchor.c }, pieces: x.pieces.map(function (p) { return { r1: p.r1, c1: p.c1, r2: p.r2, c2: p.c2 }; }), rule: rule };
    });
    const clip = { sheetId: null, rect: { r1: d.rect.r1, c1: d.rect.c1, r2: d.rect.r2, c2: d.rect.c2 }, rows: rows, merges: merges, cut: false, colW: colW, rowH: [], rules: rules };
    return { clip: clip, missing: missing };
  };

  /**
   * Paste a captured block at target rect (top-left = r,c; if the target selection is a multiple of the
   * source size, the block is tiled). mode: 'all' | 'values' | 'formulas' | 'formats' | 'transpose'
   */
  Ops.paste = function (wb, sheet, target, clip, mode) {
    mode = mode || 'all';
    const srcSheet = wb.sheetById(clip.sheetId);
    const sh = clip.rows.length, sw = clip.rows[0].length;
    const transpose = mode === 'transpose';
    const bh = transpose ? sw : sh, bw = transpose ? sh : sw;
    let th = target.r2 - target.r1 + 1, tw = target.c2 - target.c1 + 1;
    let ny = th % bh === 0 ? th / bh : 1, nx = tw % bw === 0 ? tw / bw : 1;
    if (clip.cut) { ny = 1; nx = 1; }
    const R = target.r1, C = target.c1;
    if (R + bh * ny > OX.MAX_ROWS || C + bw * nx > OX.MAX_COLS) throw new Error('The paste area is outside the sheet.');
    wb.tx(clip.cut ? 'Move' : 'Paste', function () {
      if (clip.cut && srcSheet) {
        // move: clear source, then write, then retarget references into the moved block
        const src = clip.rect;
        existingKeys(srcSheet, src).forEach(function (k) { wb._put(srcSheet, k, null); });
        const mm = srcSheet.merges.filter(function (m) { return !(m.r1 >= src.r1 && m.r2 <= src.r2 && m.c1 >= src.c1 && m.c2 <= src.c2); });
        if (mm.length !== srcSheet.merges.length) wb.setProp(srcSheet, 'merges', mm);
      }
      for (let ty = 0; ty < ny; ty++) for (let tx = 0; tx < nx; tx++) {
        for (let i = 0; i < sh; i++) for (let j = 0; j < sw; j++) {
          const src = clip.rows[i][j];
          const di = transpose ? j : i, dj = transpose ? i : j;
          const r = R + ty * bh + di, c = C + tx * bw + dj;
          const dr = r - (clip.rect.r1 + i), dc = c - (clip.rect.c1 + j);
          pasteCell(wb, sheet, r, c, src, mode, dr, dc, clip.cut);
        }
        // merges
        if (mode === 'all' || mode === 'formats' || mode === 'transpose') {
          let merges = sheet.merges.filter(function (m) { return !(m.r1 <= R + bh * ny - 1 && m.r2 >= R && m.c1 <= C + bw * nx - 1 && m.c2 >= C); });
          clip.merges.forEach(function (m) {
            for (let yy = 0; yy < ny; yy++) for (let xx = 0; xx < nx; xx++) {
              if (transpose) merges.push({ r1: R + yy * bh + m.c1, c1: C + xx * bw + m.r1, r2: R + yy * bh + m.c2, c2: C + xx * bw + m.r2 });
              else merges.push({ r1: R + yy * bh + m.r1, c1: C + xx * bw + m.c1, r2: R + yy * bh + m.r2, c2: C + xx * bw + m.c2 });
            }
          });
          if (clip.merges.length || merges.length !== sheet.merges.length) wb.setProp(sheet, 'merges', merges);
        }
      }
      if (mode !== 'transpose') pasteRules(wb, sheet, srcSheet, clip, mode, R, C, bh, bw, ny, nx);
      if (clip.cut && srcSheet) {
        const dr = R - clip.rect.r1, dc = C - clip.rect.c1;
        const spec = { sheet: srcSheet.name, r1: clip.rect.r1, c1: clip.rect.c1, r2: clip.rect.r2, c2: clip.rect.c2, dr: dr, dc: dc, toSheet: sheet !== srcSheet ? sheet.name : null };
        wb.sheets.forEach(function (hs) {
          hs.cells.forEach(function (cell, k) {
            if (!cell.f) return;
            const res = F.adjustForMove(cell.f, Object.assign({ hostSheet: hs.name }, spec));
            if (res.changed) wb._put(hs, k, Object.assign({}, cell, { f: res.ast, _deps: null, _pass: undefined }));
          });
        });
        // rule formulas pointing into the cut block follow it too
        wb.sheets.forEach(function (hs) {
          wb._adjustRules(hs, function (ast) { return F.adjustForMove(ast, Object.assign({ hostSheet: hs.name }, spec)); });
        });
      }
    });
    return { r1: R, c1: C, r2: R + bh * ny - 1, c2: C + bw * nx - 1 };
  };

  function pasteCell(wb, sheet, r, c, src, mode, dr, dc, isCut) {
    if (mode === 'formats') { wb.setStyle(sheet, r, c, src.s || null); return; }
    if (mode === 'values') {
      // a formula's result; a spilled cell (no cell of its own) pastes the value it shows, as Excel does
      let v = src.f ? src.val : src.v !== undefined ? src.v : src.val;
      if (Array.isArray(v)) v = v[0][0];
      const old = sheet.getCell(r, c);
      wb.putCell(sheet, r, c, { v: v === undefined ? undefined : v, f: undefined, s: old ? old.s : sheet.styleAt(r, c) });
      return;
    }
    const f = src.f ? (isCut ? src.f : F.translate(src.f, dr, dc)) : undefined;
    if (mode === 'formulas') {
      const old = sheet.getCell(r, c);
      wb.putCell(sheet, r, c, { v: src.v, f: f, s: old ? old.s : sheet.styleAt(r, c), q: src.q });
      return;
    }
    const cell = {};
    if (f) cell.f = f; else if (src.v !== undefined && src.v !== null) cell.v = src.v;
    if (src.s) cell.s = src.s;
    if (src.n) cell.n = src.n;
    if (src.q) cell.q = true;
    wb._put(sheet, r * 16384 + c, Object.keys(cell).length ? cell : null);
  }

  /** Paste plain text (from the system clipboard). Rows of cells (strings). */
  Ops.pasteText = function (wb, sheet, target, rows) {
    const h = rows.length, w = Math.max.apply(null, rows.map(function (r) { return r.length; }));
    wb.tx('Paste', function () {
      for (let i = 0; i < h; i++) for (let j = 0; j < w; j++) {
        const t = rows[i][j];
        if (target.r1 + i >= OX.MAX_ROWS || target.c1 + j >= OX.MAX_COLS) continue;
        const res = wb.setInput(sheet, target.r1 + i, target.c1 + j, t === undefined ? '' : t);
        if (!res.ok) wb.putCell(sheet, target.r1 + i, target.c1 + j, { v: t, f: undefined });
      }
    });
    return { r1: target.r1, c1: target.c1, r2: target.r1 + h - 1, c2: target.c1 + w - 1 };
  };

  /** Parse TSV text from the clipboard (handles quoted cells with tabs/newlines). */
  Ops.parseTSV = function (text) {
    text = text.replace(/\r\n?/g, '\n');
    if (text.endsWith('\n')) text = text.slice(0, -1);
    const rows = [[]];
    let cur = '', i = 0, inQ = false, cellStart = true;
    while (i < text.length) {
      const ch = text[i];
      if (inQ) {
        if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i += 2; continue; } inQ = false; i++; continue; }
        cur += ch; i++; continue;
      }
      if (ch === '"' && cellStart) { inQ = true; cellStart = false; i++; continue; }
      if (ch === '\t') { rows[rows.length - 1].push(cur); cur = ''; cellStart = true; i++; continue; }
      if (ch === '\n') { rows[rows.length - 1].push(cur); rows.push([]); cur = ''; cellStart = true; i++; continue; }
      cur += ch; cellStart = false; i++;
    }
    rows[rows.length - 1].push(cur);
    return rows;
  };

  // ---------- Fill (drag handle / Ctrl+D / Ctrl+R) ----------
  const MONTHS_L = OX.MONTHS.map(function (m) { return m.toLowerCase(); });
  const MONTHS_S = MONTHS_L.map(function (m) { return m.slice(0, 3); });
  const DAYS_L = OX.DAYS.map(function (d) { return d.toLowerCase(); });
  const DAYS_S = DAYS_L.map(function (d) { return d.slice(0, 3); });
  const QUARTERS = ['q1', 'q2', 'q3', 'q4']; // one list, so cells' lists compare equal

  function matchCase(sample, word) {
    if (sample === sample.toUpperCase()) return word.toUpperCase();
    if (sample[0] === sample[0].toUpperCase()) return word[0].toUpperCase() + word.slice(1);
    return word;
  }
  function listSeries(s) {
    const l = s.toLowerCase();
    let i;
    if ((i = MONTHS_L.indexOf(l)) >= 0) return { list: MONTHS_L, i: i };
    if ((i = MONTHS_S.indexOf(l)) >= 0) return { list: MONTHS_S, i: i };
    if ((i = DAYS_L.indexOf(l)) >= 0) return { list: DAYS_L, i: i };
    if ((i = DAYS_S.indexOf(l)) >= 0) return { list: DAYS_S, i: i };
    const q = /^q([1-4])$/i.exec(s);
    if (q) return { list: QUARTERS, i: +q[1] - 1 };
    return null;
  }

  /**
   * Build generator for a 1-D source sequence of cells (in fill direction).
   * Returns fn(k) giving the cell (fields) for the k-th filled position (k>=0 beyond the source end,
   * or negative going backwards for fills up/left: k=-1 is just before the source start).
   */
  function seriesGenerator(cells, sheet, copyOnly) {
    const n = cells.length;
    const vals = cells.map(function (c) { return c ? c.v : null; });
    const isNum = function (c) { return c && !c.f && typeof c.v === 'number'; };
    if (!copyOnly && n >= 1 && cells.every(isNum)) {
      const isDate = cells[0].s && cells[0].s.nf && OX.NumFmt.isDateFormat(cells[0].s.nf);
      if (n === 1) {
        if (isDate) return function (k) { return { v: vals[0] + (k >= 0 ? k + 1 : k), s: cells[0].s }; };
        return null; // single number: copy
      }
      // dates stepping by whole months?
      if (isDate && n >= 2) {
        const d0 = OX.serialToDate(vals[0]), d1 = OX.serialToDate(vals[1]);
        if (d0 && d1 && d0.d === d1.d && (d0.m !== d1.m || d0.y !== d1.y) && Number.isInteger(vals[0]) && Number.isInteger(vals[1])) {
          const step = (d1.y - d0.y) * 12 + (d1.m - d0.m);
          let consistent = true;
          for (let i = 2; i < n; i++) { const di = OX.serialToDate(vals[i]); if (!di || di.d !== d0.d || (di.y - d0.y) * 12 + (di.m - d0.m) !== step * i) consistent = false; }
          if (consistent) return function (k) {
            const idx = k >= 0 ? n + k : k;
            const tm = d0.m - 1 + step * idx;
            const y = d0.y + Math.floor(tm / 12), m = ((tm % 12) + 12) % 12 + 1;
            const d = Math.min(d0.d, OX.daysInMonth(y, m));
            return { v: OX.dateToSerial(y, m, d), s: cells[n - 1].s };
          };
        }
      }
      // least-squares linear trend
      let sx = 0, sy = 0, sxx = 0, sxy = 0;
      for (let i = 0; i < n; i++) { sx += i; sy += vals[i]; sxx += i * i; sxy += i * vals[i]; }
      const slope = (n * sxy - sx * sy) / (n * sxx - sx * sx);
      const icpt = (sy - slope * sx) / n;
      return function (k) {
        const idx = k >= 0 ? n + k : k;
        return { v: OX.round15(icpt + slope * idx), s: cells[k >= 0 ? (k % n + n) % n : ((k % n) + n) % n].s };
      };
    }
    if (!copyOnly) {
      // text with trailing number "Item 1", or list series (months/days/quarters)
      const parsed = cells.map(function (c) {
        if (!c || c.f || typeof c.v !== 'string') return null;
        const ls = listSeries(c.v);
        if (ls) return { type: 'list', ls: ls, s: c.v };
        const m = /^(.*?)(\d+)$/.exec(c.v);
        if (m) return { type: 'num', prefix: m[1], n: parseInt(m[2], 10), width: m[2].length, s: c.v };
        return null;
      });
      if (parsed.every(function (p) { return p; })) {
        if (parsed.every(function (p) { return p.type === 'list' && p.ls.list === parsed[0].ls.list; })) {
          const L = parsed[0].ls.list;
          const step = n >= 2 ? ((parsed[1].ls.i - parsed[0].ls.i) % L.length + L.length) % L.length || 1 : 1;
          return function (k) {
            const idx = k >= 0 ? n + k : k;
            const i = (((parsed[0].ls.i + step * idx) % L.length) + L.length) % L.length;
            return { v: matchCase(parsed[0].s, L[i]), s: cells[0].s };
          };
        }
        if (parsed.every(function (p) { return p.type === 'num' && p.prefix === parsed[0].prefix; })) {
          const step = n >= 2 ? parsed[1].n - parsed[0].n : 1;
          return function (k) {
            const idx = k >= 0 ? n + k : k;
            let v = parsed[0].n + step * idx;
            if (v < 0) v = -v;
            let ns = String(v);
            if (parsed[0].width > ns.length && /^0/.test(String(parsed[0].s).slice(parsed[0].prefix.length))) ns = ns.padStart(parsed[0].width, '0');
            return { v: parsed[0].prefix + ns, s: cells[0].s };
          };
        }
      }
    }
    return null;
  }

  /**
   * Autofill from src rect into the extended target rect (target contains src and extends it in
   * exactly one direction). copyOnly forces copying (Ctrl-drag in Excel inverts series behaviour).
   */
  Ops.fill = function (wb, sheet, src, target, copyOnly) {
    const down = target.r2 > src.r2, up = target.r1 < src.r1, right = target.c2 > src.c2, left = target.c1 < src.c1;
    wb.tx('Fill', function () {
      if (down || up) {
        for (let c = src.c1; c <= src.c2; c++) {
          const cells = [];
          for (let r = src.r1; r <= src.r2; r++) cells.push(sheet.getCell(r, c) || null);
          const gen = seriesGenerator(cells, sheet, copyOnly);
          const n = cells.length;
          if (down) for (let r = src.r2 + 1, k = 0; r <= target.r2; r++, k++) writeFill(wb, sheet, r, c, gen, k, cells[k % n], r - (src.r1 + k % n), 0);
          if (up) for (let r = src.r1 - 1, k = -1; r >= target.r1; r--, k--) { const si = ((k % n) + n) % n; writeFill(wb, sheet, r, c, gen, k, cells[si], r - (src.r1 + si), 0); }
        }
      } else if (right || left) {
        for (let r = src.r1; r <= src.r2; r++) {
          const cells = [];
          for (let c = src.c1; c <= src.c2; c++) cells.push(sheet.getCell(r, c) || null);
          const gen = seriesGenerator(cells, sheet, copyOnly);
          const n = cells.length;
          if (right) for (let c = src.c2 + 1, k = 0; c <= target.c2; c++, k++) writeFill(wb, sheet, r, c, gen, k, cells[k % n], 0, c - (src.c1 + k % n));
          if (left) for (let c = src.c1 - 1, k = -1; c >= target.c1; c--, k--) { const si = ((k % n) + n) % n; writeFill(wb, sheet, r, c, gen, k, cells[si], 0, c - (src.c1 + si)); }
        }
      }
    });
  };
  function writeFill(wb, sheet, r, c, gen, k, srcCell, dr, dc) {
    if (gen) {
      const g = gen(k);
      wb._put(sheet, r * 16384 + c, Object.assign({}, g.s ? { s: g.s } : {}, { v: g.v }));
      return;
    }
    if (!srcCell) { wb._put(sheet, r * 16384 + c, null); return; }
    const cell = {};
    if (srcCell.f) cell.f = F.translate(srcCell.f, dr, dc);
    else if (srcCell.v !== undefined && srcCell.v !== null) cell.v = srcCell.v;
    if (srcCell.s) cell.s = srcCell.s;
    if (srcCell.q) cell.q = true;
    wb._put(sheet, r * 16384 + c, Object.keys(cell).length ? cell : null);
  }

  /** Fill a single value/formula into every cell of a rect (Ctrl+Enter). Formulas are translated relative to (r0,c0). */
  Ops.fillInput = function (wb, sheet, rect, text, r0, c0) {
    wb.tx('Fill', function () {
      const p = OX.NumFmt.parseInput(text);
      if (p.formula !== undefined) {
        const ast = F.parse(p.formula);
        for (let r = rect.r1; r <= rect.r2; r++) for (let c = rect.c1; c <= rect.c2; c++) {
          wb.putCell(sheet, r, c, { f: F.translate(ast, r - r0, c - c0), v: undefined });
        }
      } else {
        for (let r = rect.r1; r <= rect.r2; r++) for (let c = rect.c1; c <= rect.c2; c++) wb.setInput(sheet, r, c, text);
      }
    });
  };

  // ---------- Structure: insert/delete rows/cols ----------
  function snapshotSheet(sh) {
    return {
      cells: new Map(sh.cells), colWidths: new Map(sh.colWidths), rowHeights: new Map(sh.rowHeights), autoRows: new Set(sh.autoRows), rowLevels: new Map(sh.rowLevels), colLevels: new Map(sh.colLevels),
      hiddenRows: new Set(sh.hiddenRows), hiddenCols: new Set(sh.hiddenCols), filterHidden: new Set(sh.filterHidden),
      colStyles: new Map(sh.colStyles), rowStyles: new Map(sh.rowStyles), merges: OX.deepClone(sh.merges),
      condFormats: OX.deepClone(sh.condFormats), validations: OX.deepClone(sh.validations), autoFilter: OX.deepClone(sh.autoFilter),
      charts: OX.deepClone(sh.charts), freezeRows: sh.freezeRows, freezeCols: sh.freezeCols, tables: OX.deepClone(sh.tables || [])
    };
  }
  function restoreSheet(sh, s) {
    sh.cells = new Map(s.cells); sh.colWidths = new Map(s.colWidths); sh.rowHeights = new Map(s.rowHeights); sh.autoRows = new Set(s.autoRows || []); sh.rowLevels = new Map(s.rowLevels || []); sh.colLevels = new Map(s.colLevels || []);
    sh.hiddenRows = new Set(s.hiddenRows); sh.hiddenCols = new Set(s.hiddenCols); sh.filterHidden = new Set(s.filterHidden);
    sh.colStyles = new Map(s.colStyles); sh.rowStyles = new Map(s.rowStyles); sh.merges = OX.deepClone(s.merges);
    sh.condFormats = OX.deepClone(s.condFormats); sh.validations = OX.deepClone(s.validations); sh.autoFilter = OX.deepClone(s.autoFilter);
    sh.charts = OX.deepClone(s.charts); sh.freezeRows = s.freezeRows; sh.freezeCols = s.freezeCols; sh.tables = OX.deepClone(s.tables || []);
  }
  function snapshotAll(wb) {
    return { sheets: wb.sheets.map(function (sh) { return { sh: sh, s: snapshotSheet(sh) }; }), names: new Map(Array.from(wb.names.entries()).map(function (e) { return [e[0], Object.assign({}, e[1])]; })) };
  }
  function restoreAll(wb, snap) {
    snap.sheets.forEach(function (x) { restoreSheet(x.sh, x.s); x.sh.invalidateExtents(); });
    wb.names = new Map(Array.from(snap.names.entries()).map(function (e) { return [e[0], Object.assign({}, e[1])]; }));
    wb._namesVer = (wb._namesVer || 0) + 1;
  }
  /** Run a structural change with whole-workbook snapshot undo. */
  Ops.structural = function (wb, label, fn) {
    wb.tx(label, function () {
      const before = snapshotAll(wb);
      fn();
      const after = snapshotAll(wb);
      let weight = 0;
      before.sheets.forEach(function (x) { weight += x.s.cells.size; });
      after.sheets.forEach(function (x) { weight += x.s.cells.size; });
      wb.recordOp(function () { restoreAll(wb, before); }, function () { restoreAll(wb, after); }, weight);
    });
  };

  function shiftIndexMap(map, at, count, isSet) {
    const out = isSet ? new Set() : new Map();
    map.forEach(function (v, k) {
      const i = isSet ? v : k;
      let ni = i;
      if (count > 0) { if (i >= at) ni = i + count; }
      else { const del = -count; if (i >= at && i < at + del) return; if (i >= at + del) ni = i - del; }
      if (isSet) out.add(ni); else out.set(ni, v);
    });
    return out;
  }
  function shiftRect(rect, axis, at, count) {
    const lo = axis === 'row' ? 'r1' : 'c1', hi = axis === 'row' ? 'r2' : 'c2';
    const max = axis === 'row' ? OX.MAX_ROWS : OX.MAX_COLS;
    const r = Object.assign({}, rect);
    // whole rows stay whole rows as columns move (whole columns as rows move), as Excel keeps $3:$4
    if (r[lo] === 0 && r[hi] === max - 1) return r;
    if (count > 0) {
      if (r[lo] >= at) r[lo] += count;
      if (r[hi] >= at) r[hi] = Math.min(max - 1, r[hi] + count);
      if (r[lo] >= max) return null;
    } else {
      const del = -count, end = at + del - 1;
      if (r[lo] >= at && r[hi] <= end) return null;
      if (r[lo] > end) r[lo] -= del; else if (r[lo] >= at) r[lo] = at;
      if (r[hi] > end) r[hi] -= del; else if (r[hi] >= at) r[hi] = at - 1;
      if (r[hi] < r[lo]) return null;
    }
    return r;
  }

  /** Insert (count>0) or delete (count<0) rows/columns at index `at`. */
  /**
   * Core of insert (count>0) / delete (count<0) of rows/columns. When `collect` is given, it receives what
   * an undo needs that cannot be recomputed: cells and per-row/col properties in a deleted band, and the
   * original cells of formulas whose reference change is not exactly invertible (e.g. -> #REF!).
   */
  function shiftCore(wb, sheet, axis, at, count, inherit, collect) {
    const isRow = axis === 'row';
    const max = isRow ? OX.MAX_ROWS : OX.MAX_COLS;
    const del = count < 0 ? -count : 0;
    const spec = function (hs) { return { sheet: sheet.name, hostSheet: hs, axis: axis, at: at, count: count }; };
    const adjust = function (hsName, cell, origKey, store) {
      const res = F.adjustForStructure(cell.f, spec(hsName));
      if (!res.changed) return cell;
      if (collect && res.lossy) store.push([origKey, cell]);
      return Object.assign({}, cell, { f: res.ast, _deps: null, _pass: undefined, val: undefined, arr: undefined });
    };
    // move cells of the target sheet (adjusting its own formulas on the way)
    const cells = new Map();
    const ownStore = collect ? (collect.orig[sheet.id] = collect.orig[sheet.id] || []) : null;
    sheet.cells.forEach(function (cell, k) {
      let r = Math.floor(k / 16384), c = k % 16384;
      let i = isRow ? r : c;
      if (count > 0) { if (i >= at) i += count; if (i >= max) return; }
      else {
        if (i >= at && i < at + del) { if (collect) collect.band.push([k, cell]); return; }
        if (i >= at + del) i -= del;
      }
      if (isRow) r = i; else c = i;
      cells.set(r * 16384 + c, cell.f ? adjust(sheet.name, cell, k, ownStore) : cell);
    });
    sheet.cells = cells;
    // inserted rows/cols inherit formatting of the row/col before (Excel default)
    if (inherit && count > 0 && at > 0) {
      const srcIdx = at - 1;
      const add = [];
      sheet.cells.forEach(function (cell, k) {
        const r = Math.floor(k / 16384), c = k % 16384;
        if ((isRow ? r : c) === srcIdx && cell.s) add.push([r, c, cell.s]);
      });
      add.forEach(function (x) {
        for (let n = 0; n < count; n++) {
          const r = isRow ? at + n : x[0], c = isRow ? x[1] : at + n;
          sheet.cells.set(r * 16384 + c, { s: x[2] });
        }
      });
    }
    const bandMaps = isRow ? ['rowHeights', 'autoRows', 'hiddenRows', 'filterHidden', 'rowStyles', 'rowLevels'] : ['colWidths', 'hiddenCols', 'colStyles', 'colLevels'];
    bandMaps.forEach(function (name) {
      const m = sheet[name], isSet = m instanceof Set;
      if (collect && del) m.forEach(function (v, k) { const idx = isSet ? v : k; if (idx >= at && idx < at + del) collect.maps.push([name, idx, isSet ? true : v]); });
      sheet[name] = shiftIndexMap(m, at, count, isSet);
    });
    if (isRow) { if (sheet.freezeRows > at) sheet.freezeRows = Math.max(at, sheet.freezeRows + count); }
    else if (sheet.freezeCols > at) sheet.freezeCols = Math.max(at, sheet.freezeCols + count);
    sheet.merges = sheet.merges.map(function (m) { return shiftRect(m, axis, at, count); }).filter(function (m) { return m && (m.r1 !== m.r2 || m.c1 !== m.c2); });
    const shiftRanges = function (list) {
      return list.map(function (x) {
        const ranges = x.ranges.map(function (r) { return shiftRect(r, axis, at, count); }).filter(Boolean);
        return ranges.length ? Object.assign({}, x, { ranges: ranges }) : null;
      }).filter(Boolean);
    };
    sheet.condFormats = shiftRanges(sheet.condFormats);
    sheet.validations = shiftRanges(sheet.validations);
    // rule formulas follow the cells, on every sheet (a reference into deleted rows or columns becomes #REF!)
    wb.sheets.forEach(function (hs) {
      const fn = function (ast) { return F.adjustForStructure(ast, spec(hs.name)); };
      hs.condFormats = hs.condFormats.map(function (x) { return F.adjustRule(x, false, fn); });
      hs.validations = hs.validations.map(function (x) { return F.adjustRule(x, true, fn); });
    });
    if (sheet.autoFilter) {
      const nr = shiftRect(sheet.autoFilter, axis, at, count);
      sheet.autoFilter = nr ? Object.assign({}, sheet.autoFilter, nr) : null;
    }
    sheet.charts = sheet.charts.map(function (ch) {
      const rr = OX.parseRange(String(ch.range || '').replace(/\$/g, ''));
      const nr = rr && shiftRect(rr, axis, at, count);
      return nr ? Object.assign({}, ch, { range: OX.rangeAddr(nr.r1, nr.c1, nr.r2, nr.c2) }) : ch;
    });
    if (OX.Tables && sheet.tables && sheet.tables.length) OX.Tables.onShift(wb, sheet, axis, at, count, collect, shiftRect);
    // formulas on other sheets that point at this one
    wb.sheets.forEach(function (hs) {
      if (hs === sheet) return;
      const store = collect ? (collect.orig[hs.id] = collect.orig[hs.id] || []) : null;
      const upd = [];
      hs.cells.forEach(function (cell, k) { if (cell.f) { const nc = adjust(hs.name, cell, k, store); if (nc !== cell) upd.push([k, nc]); } });
      upd.forEach(function (x) { hs.cells.set(x[0], x[1]); });
    });
    wb.names.forEach(function (def, key) {
      const res = F.adjustForStructure(def.ast, { sheet: sheet.name, hostSheet: def.sheet || sheet.name, axis: axis, at: at, count: count });
      if (res.changed) wb.names.set(key, Object.assign({}, def, { ast: res.ast }));
    });
    wb._namesVer = (wb._namesVer || 0) + 1;
    wb.sheets.forEach(function (hs) { hs.invalidateExtents(); });
    wb.version++;
  }

  function smallState(wb, sheet) {
    return {
      merges: OX.deepClone(sheet.merges), condFormats: OX.deepClone(sheet.condFormats), validations: OX.deepClone(sheet.validations),
      autoFilter: OX.deepClone(sheet.autoFilter), charts: OX.deepClone(sheet.charts), freezeRows: sheet.freezeRows, freezeCols: sheet.freezeCols,
      tables: OX.deepClone(sheet.tables || []),
      // every sheet's rules: their formulas may point here
      rules: wb.sheets.map(function (sh) { return { sheet: sh, cf: OX.deepClone(sh.condFormats), dv: OX.deepClone(sh.validations) }; }),
      names: new Map(Array.from(wb.names.entries()).map(function (e) { return [e[0], Object.assign({}, e[1])]; }))
    };
  }
  function restoreSmall(wb, sheet, st) {
    sheet.merges = OX.deepClone(st.merges); sheet.condFormats = OX.deepClone(st.condFormats); sheet.validations = OX.deepClone(st.validations);
    sheet.autoFilter = OX.deepClone(st.autoFilter); sheet.charts = OX.deepClone(st.charts); sheet.freezeRows = st.freezeRows; sheet.freezeCols = st.freezeCols;
    sheet.tables = OX.deepClone(st.tables || []);
    st.rules.forEach(function (x) { x.sheet.condFormats = OX.deepClone(x.cf); x.sheet.validations = OX.deepClone(x.dv); });
    wb.names = new Map(Array.from(st.names.entries()).map(function (e) { return [e[0], Object.assign({}, e[1])]; }));
    wb._namesVer = (wb._namesVer || 0) + 1;
  }

  /** Insert (count>0) or delete (count<0) rows/columns at index `at`, with a compact undo record. */
  Ops.shift = function (wb, sheet, axis, at, count) {
    const label = (count > 0 ? 'Insert ' : 'Delete ') + (axis === 'row' ? 'rows' : 'columns');
    const isRow = axis === 'row';
    const max = isRow ? OX.MAX_ROWS : OX.MAX_COLS;
    if (count > 0) {
      let lost = false;
      sheet.cells.forEach(function (cell, k) { const i = isRow ? Math.floor(k / 16384) : k % 16384; if (i + count >= max && OX.cellHasContent(cell)) lost = true; });
      if (lost) throw new Error('Cannot shift nonblank cells off of the worksheet.');
    }
    if (OX.Tables && sheet.tables && sheet.tables.length) OX.Tables.checkShift(sheet, axis, at, count);
    wb.tx(label, function () {
      const before = smallState(wb, sheet);
      const collect = { band: [], maps: [], orig: {} };
      shiftCore(wb, sheet, axis, at, count, true, collect);
      const after = smallState(wb, sheet);
      let weight = collect.band.length + collect.maps.length + 1;
      Object.keys(collect.orig).forEach(function (id) { weight += collect.orig[id].length; });
      wb.recordOp(function undo() {
        shiftCore(wb, sheet, axis, at, -count, false, null);
        collect.band.forEach(function (x) { sheet.cells.set(x[0], x[1]); });
        collect.maps.forEach(function (x) { const m = sheet[x[0]]; if (m instanceof Set) m.add(x[1]); else m.set(x[1], x[2]); });
        Object.keys(collect.orig).forEach(function (id) {
          const sh = wb.sheetById(parseInt(id, 10));
          if (sh) collect.orig[id].forEach(function (x) { sh.cells.set(x[0], x[1]); });
        });
        restoreSmall(wb, sheet, before);
        wb.sheets.forEach(function (hs) { hs.invalidateExtents(); });
      }, function redo() {
        shiftCore(wb, sheet, axis, at, count, true, null);
        restoreSmall(wb, sheet, after);
      }, weight);
    });
  };
  Ops.insertRows = function (wb, sheet, at, n) { Ops.shift(wb, sheet, 'row', at, n || 1); };
  Ops.deleteRows = function (wb, sheet, at, n) { Ops.shift(wb, sheet, 'row', at, -(n || 1)); };
  Ops.insertCols = function (wb, sheet, at, n) { Ops.shift(wb, sheet, 'col', at, n || 1); };
  Ops.deleteCols = function (wb, sheet, at, n) { Ops.shift(wb, sheet, 'col', at, -(n || 1)); };

  /** Insert cells shifting right/down, or delete cells shifting left/up, within rect. */
  Ops.shiftCells = function (wb, sheet, rect, dir, label) {
    // dir: 'down' | 'right' (insert) | 'up' | 'left' (delete)
    const tablePlan = OX.Tables && sheet.tables && sheet.tables.length ? OX.Tables.planShiftCells(sheet, rect, dir) : null;
    Ops.structural(wb, label || (dir === 'down' || dir === 'right' ? 'Insert cells' : 'Delete cells'), function () {
      const h = rect.r2 - rect.r1 + 1, w = rect.c2 - rect.c1 + 1;
      const moved = new Map();
      const keep = new Map();
      sheet.cells.forEach(function (cell, k) {
        const r = Math.floor(k / 16384), c = k % 16384;
        let nr = r, nc = c;
        if (dir === 'down' && c >= rect.c1 && c <= rect.c2 && r >= rect.r1) nr = r + h;
        else if (dir === 'right' && r >= rect.r1 && r <= rect.r2 && c >= rect.c1) nc = c + w;
        else if (dir === 'up' && c >= rect.c1 && c <= rect.c2 && r >= rect.r1) { if (r <= rect.r2) return; nr = r - h; }
        else if (dir === 'left' && r >= rect.r1 && r <= rect.r2 && c >= rect.c1) { if (c <= rect.c2) return; nc = c - w; }
        if (nr >= OX.MAX_ROWS || nc >= OX.MAX_COLS) return;
        (nr !== r || nc !== c ? moved : keep).set(nr * 16384 + nc, cell);
      });
      sheet.cells = keep;
      moved.forEach(function (cell, k) { sheet.cells.set(k, cell); });
      sheet.invalidateExtents();
      // reference adjustment: treat as a move of the shifted block
      let spec;
      if (dir === 'down') spec = { r1: rect.r1, c1: rect.c1, r2: OX.MAX_ROWS - 1 - h, c2: rect.c2, dr: h, dc: 0 };
      else if (dir === 'right') spec = { r1: rect.r1, c1: rect.c1, r2: rect.r2, c2: OX.MAX_COLS - 1 - w, dr: 0, dc: w };
      else if (dir === 'up') spec = { r1: rect.r2 + 1, c1: rect.c1, r2: OX.MAX_ROWS - 1, c2: rect.c2, dr: -h, dc: 0 };
      else spec = { r1: rect.r1, c1: rect.c2 + 1, r2: rect.r2, c2: OX.MAX_COLS - 1, dr: 0, dc: -w };
      const fix = function (ast, host) {
        let changed = false;
        if (dir === 'up' || dir === 'left') {
          // references entirely inside deleted block -> #REF!
          ast = F.map(ast, function (n) {
            if (n.t !== 'ref') return undefined;
            const t = n.sheet || host;
            if (t.toLowerCase() !== sheet.name.toLowerCase()) return undefined;
            if (n.r1 >= rect.r1 && n.r2 <= rect.r2 && n.c1 >= rect.c1 && n.c2 <= rect.c2) { changed = true; return { t: 'referr', sheet: n.sheet }; }
            return undefined;
          });
        }
        const res = F.adjustForMove(ast, Object.assign({ sheet: sheet.name, hostSheet: host }, spec));
        return { ast: res.ast, changed: res.changed || changed };
      };
      wb.sheets.forEach(function (hs) {
        hs.cells.forEach(function (cell, k) {
          if (!cell.f) return;
          const res = fix(cell.f, hs.name);
          if (res.changed) hs.cells.set(k, Object.assign({}, cell, { f: res.ast, _deps: null, _pass: undefined }));
        });
      });
      // rule formulas follow the cells too; rule areas in the shifted cells move with them: the part of an
      // area inside the shifted columns (or rows) shifts as rows (or columns) would, and an area across the
      // edge of the shifted block splits
      const vert = dir === 'down' || dir === 'up';
      const cnt = dir === 'down' ? h : dir === 'right' ? w : dir === 'up' ? -h : -w;
      const moveArea = function (g) {
        const a1 = vert ? 'c1' : 'r1', a2 = vert ? 'c2' : 'r2';
        const lo = Math.max(g[a1], vert ? rect.c1 : rect.r1), hi = Math.min(g[a2], vert ? rect.c2 : rect.r2);
        if (lo > hi) return [g];
        const part = function (x, y) { const p = { r1: g.r1, c1: g.c1, r2: g.r2, c2: g.c2 }; p[a1] = x; p[a2] = y; return p; };
        const mid = part(lo, hi);
        const moved = shiftRect(mid, vert ? 'row' : 'col', vert ? rect.r1 : rect.c1, cnt);
        if (moved && moved.r1 === mid.r1 && moved.c1 === mid.c1 && moved.r2 === mid.r2 && moved.c2 === mid.c2) return [g];
        const out = [];
        if (g[a1] < lo) out.push(part(g[a1], lo - 1));
        if (moved) out.push(moved);
        if (g[a2] > hi) out.push(part(hi + 1, g[a2]));
        return out;
      };
      wb.sheets.forEach(function (hs) {
        ['condFormats', 'validations'].forEach(function (prop) {
          hs[prop] = hs[prop].map(function (x) {
            const y = F.adjustRule(x, prop === 'validations', function (ast) { return fix(ast, hs.name); });
            if (hs !== sheet) return y;
            const ranges = [].concat.apply([], y.ranges.map(moveArea));
            return ranges.length ? Object.assign({}, y, { ranges: ranges }) : null;
          }).filter(Boolean);
        });
      });
      if (tablePlan) tablePlan(wb);
      wb.version++;
    });
  };

  // ---------- Sort ----------
  /** keys: [{col (absolute index), asc: bool}] ; sorts rows of rect (excluding header row if hasHeader). */
  Ops.sort = function (wb, sheet, rect, keys, hasHeader, byColumns) {
    if (byColumns) throw new Error('Sort left to right is not supported.');
    const r1 = rect.r1 + (hasHeader ? 1 : 0);
    if (r1 > rect.r2) return;
    const rows = [];
    for (let r = r1; r <= rect.r2; r++) {
      // keys with `color` sort cells whose fill (by: 'fill') or font color (by: 'font') matches first
      const vals = keys.map(function (k) { return k.by ? (Ops.cellColor(sheet, r, k.col, k.by) === k.color ? 0 : 1) : sheet.getValue(r, k.col); });
      rows.push({ r: r, vals: vals });
    }
    rows.sort(function (a, b) {
      for (let i = 0; i < keys.length; i++) {
        let va = a.vals[i], vb = b.vals[i];
        const ba = va === null || va === '', bb = vb === null || vb === '';
        if (ba || bb) { if (ba && bb) continue; return ba ? 1 : -1; } // blanks always last
        let c = OX.sortCompare(va, vb);
        if (c !== 0) return keys[i].asc ? c : -c;
      }
      return a.r - b.r; // stable
    });
    wb.tx('Sort', function () {
      const snapshot = [];
      for (let r = r1; r <= rect.r2; r++) {
        const row = [];
        for (let c = rect.c1; c <= rect.c2; c++) row.push(sheet.getCell(r, c) || null);
        snapshot.push(row);
      }
      const heights = rows.map(function (x) { return sheet.rowHeights.get(x.r); });
      rows.forEach(function (x, i) {
        const dst = r1 + i;
        const srcRow = snapshot[x.r - r1];
        for (let c = rect.c1; c <= rect.c2; c++) {
          const cell = srcRow[c - rect.c1];
          let nc = cell;
          if (cell && cell.f && dst !== x.r) {
            // relative references to the same row move with the row
            nc = Object.assign({}, cell, { f: F.translate(cell.f, dst - x.r, 0), _deps: null, _pass: undefined, val: undefined, arr: undefined });
          }
          wb._put(sheet, dst * 16384 + c, nc ? nc : null);
        }
        if (heights[i] !== sheet.rowHeights.get(dst)) wb.setMapValue(sheet.rowHeights, dst, heights[i]);
      });
    });
  };

  /** Explicit fill or font color of a cell ('' if none; table banding doesn't count, like Excel). */
  Ops.cellColor = function (sheet, r, c, by) {
    const st = sheet.styleAt(r, c);
    return String((st && (by === 'font' ? st.color : st.fill)) || '').toUpperCase();
  };

  // ---------- AutoFilter ----------
  Ops.setAutoFilter = function (wb, sheet, rect) {
    wb.tx('Filter', function () {
      if (sheet.autoFilter) {
        wb.setProp(sheet, 'autoFilter', null);
        const fh = sheet.filterHidden;
        wb.setProp(sheet, 'filterHidden', new Set());
        void fh;
      } else if (rect) {
        wb.setProp(sheet, 'autoFilter', { r1: rect.r1, c1: rect.c1, r2: rect.r2, c2: rect.c2, filters: {} });
      }
    });
  };
  /** Detect the contiguous data region around a cell (like Ctrl+A / current region). */
  Ops.currentRegion = function (sheet, r, c) {
    // Grows each edge as far as it goes before re-checking the others, so large blocks (millions of rows)
    // take O(cells on the boundary) instead of one row per pass. No artificial size cap.
    let r1 = r, r2 = r, c1 = c, c2 = c;
    const maxR = (sheet.maxRows || OX.MAX_ROWS) - 1, maxC = OX.MAX_COLS - 1;
    const has = function (rr, cc) { return rr >= 0 && cc >= 0 && rr <= maxR && cc <= maxC && sheet.getValue(rr, cc) !== null; };
    const rowHas = function (rr) { for (let cc = Math.max(0, c1 - 1); cc <= Math.min(maxC, c2 + 1); cc++) if (has(rr, cc)) return true; return false; };
    const colHas = function (cc) { for (let rr = Math.max(0, r1 - 1); rr <= Math.min(maxR, r2 + 1); rr++) if (has(rr, cc)) return true; return false; };
    let grew = true;
    while (grew) {
      grew = false;
      while (r1 > 0 && rowHas(r1 - 1)) { r1--; grew = true; }
      while (r2 < maxR && rowHas(r2 + 1)) { r2++; grew = true; }
      while (c1 > 0 && colHas(c1 - 1)) { c1--; grew = true; }
      while (c2 < maxC && colHas(c2 + 1)) { c2++; grew = true; }
    }
    return { r1: r1, c1: c1, r2: r2, c2: c2 };
  };
  /** Set filter for a column offset: values = array of display strings to SHOW (null = clear). */
  Ops.setColumnFilter = function (wb, sheet, colOffset, values, cond) {
    const af = sheet.autoFilter;
    if (!af) return;
    wb.tx('Filter', function () {
      const filters = Object.assign({}, af.filters);
      if (values === null && !cond) delete filters[colOffset];
      else filters[colOffset] = { values: values, cond: cond || null };
      wb.setProp(sheet, 'autoFilter', Object.assign({}, af, { filters: filters }));
      Ops.applyFilter(wb, sheet);
    });
  };
  Ops.displayText = function (sheet, r, c) {
    const v = sheet.getValue(r, c);
    const s = sheet.styleAt(r, c);
    return OX.NumFmt.format(v, s && s.nf).text;
  };
  Ops.applyFilter = function (wb, sheet) {
    const af = sheet.autoFilter;
    const hidden = new Set();
    if (af) {
      const lastRow = Math.min(af.r2, Math.max(sheet.usedExtent().r2, af.r1));
      for (let r = af.r1 + 1; r <= lastRow; r++) {
        for (const off in af.filters) {
          if (!Ops.testFilter(sheet, r, af.c1 + parseInt(off, 10), af.filters[off], af)) { hidden.add(r); break; }
        }
      }
    }
    // each table filters its own rows independently
    if (OX.Tables) OX.Tables.addHiddenRows(sheet, hidden); // + advanced filter in place
    wb.setProp(sheet, 'filterHidden', hidden);
  };
  // the values a filter shows, as a set (looked up for every row: a list of 35,000 values searched per row took
  // minutes); kept per list, which filters never change in place
  const valueSets = new WeakMap();
  function valueSet(list) {
    let s = valueSets.get(list);
    if (!s) { s = new Set(list); valueSets.set(list, s); }
    return s;
  }
  Ops.filterValueSet = valueSet;
  /** Does row r pass column filter f (values list and/or condition)? Extended by js/core/tables.js. */
  Ops.testFilter = function (sheet, r, c, f) {
    const text = Ops.displayText(sheet, r, c);
    let show = true;
    if (f.values) show = valueSet(f.values).has(text);
    if (show && f.cond) show = Ops.testCondition(sheet.getValue(r, c), text, f.cond);
    return show;
  };
  /** cond: {op: 'gt'|'lt'|'ge'|'le'|'eq'|'ne'|'contains'|'notContains'|'begins'|'ends', v} */
  Ops.testCondition = function (v, text, cond) {
    const s = String(cond.v === undefined ? '' : cond.v);
    const n = OX.parseNumberLike(s);
    const tl = text.toLowerCase(), sl = s.toLowerCase();
    switch (cond.op) {
      case 'contains': return tl.indexOf(sl) >= 0;
      case 'notContains': return tl.indexOf(sl) < 0;
      case 'begins': return tl.startsWith(sl);
      case 'ends': return tl.endsWith(sl);
      case 'eq': return n !== null && typeof v === 'number' ? OX.numEq(v, n) : tl === sl;
      case 'ne': return !(n !== null && typeof v === 'number' ? OX.numEq(v, n) : tl === sl);
    }
    if (typeof v !== 'number' || n === null) return false;
    switch (cond.op) {
      case 'gt': return v > n; case 'lt': return v < n; case 'ge': return v >= n; case 'le': return v <= n;
    }
    return true;
  };

  // ---------- Find / Replace ----------
  /** opts: {matchCase, wholeCell, lookIn: 'formulas'|'values', allSheets, byColumns} */
  Ops.findAll = function (wb, sheet, query, opts) {
    opts = opts || {};
    const sheets = opts.allSheets ? wb.sheets : [sheet];
    const out = [];
    const useWild = /[*?]/.test(query);
    let re;
    if (useWild) {
      const OXFH = OX.FH;
      const pat = OXFH.wildcardToRegex(opts.wholeCell ? query : '*' + query + '*').source;
      re = new RegExp(pat, opts.matchCase ? '' : 'i');
    }
    const q = opts.matchCase ? query : query.toLowerCase();
    sheets.forEach(function (sh) {
      const keys = [];
      sh.cells.forEach(function (cell, k) { keys.push(k); });
      keys.sort(function (a, b) {
        if (opts.byColumns) { const ca = a % 16384, cb = b % 16384; if (ca !== cb) return ca - cb; }
        return a - b;
      });
      keys.forEach(function (k) {
        const r = Math.floor(k / 16384), c = k % 16384;
        const cell = sh.cells.get(k);
        let text;
        if (opts.lookIn === 'values') text = Ops.displayText(sh, r, c);
        else text = sh.getInput(r, c);
        if (opts.lookIn === 'notes') text = cell.n || '';
        if (!text) return;
        let hit;
        if (re) hit = re.test(text);
        else {
          const t = opts.matchCase ? text : text.toLowerCase();
          hit = opts.wholeCell ? t === q : t.indexOf(q) >= 0;
        }
        if (hit) out.push({ sheet: sh, r: r, c: c, text: text });
      });
    });
    return out;
  };
  Ops.replaceAll = function (wb, sheet, query, repl, opts) {
    const hits = Ops.findAll(wb, sheet, query, Object.assign({}, opts, { lookIn: 'formulas' }));
    let n = 0;
    wb.tx('Replace', function () {
      hits.forEach(function (h) {
        const input = h.sheet.getInput(h.r, h.c);
        let out;
        if (opts && opts.wholeCell) out = repl;
        else {
          const esc = query.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[\\s\\S]*').replace(/\?/g, '[\\s\\S]');
          out = input.replace(new RegExp(esc, 'g' + (opts && opts.matchCase ? '' : 'i')), function () { return repl; });
        }
        if (out !== input) {
          const res = wb.setInput(h.sheet, h.r, h.c, out);
          if (res.ok) n++;
        }
      });
    });
    return n;
  };

  // ---------- Conditional formatting ----------
  /** Returns a per-sheet evaluator: fn(r, c) -> {style, bar:{pct,color}, scale:color} | null. Cached per calc pass. */
  Ops.condFormatEvaluator = function (wb, sheet) {
    if (!sheet.condFormats.length) return null;
    const cache = sheet._cfCache;
    if (cache && cache.pass === wb.pass && cache.ver === wb.version) return cache.fn;
    const rules = sheet.condFormats.map(function (rule, idx) { return prepareRule(wb, sheet, rule, idx); });
    const memo = new Map();
    const fn = function (r, c) {
      const k = r * 16384 + c;
      if (memo.has(k)) return memo.get(k);
      let res = null;
      for (let i = 0; i < rules.length; i++) {
        const pr = rules[i];
        if (!pr.rule.ranges.some(function (g) { return r >= g.r1 && r <= g.r2 && c >= g.c1 && c <= g.c2; })) continue;
        // a rule's formulas are relative to the top-left cell of its first area, whichever area holds the cell
        // (as Excel stores them, and as files and the dialog give them)
        const out = pr.test(r, c, pr.rule.ranges[0]);
        if (!out) continue;
        res = res || {};
        if (out.style && !res.style) res.style = out.style;
        if (out.bar && !res.bar) res.bar = out.bar;
        if (out.scale && !res.scale) res.scale = out.scale;
        if (out.icon !== undefined && res.icon === undefined) res.icon = out.icon; // 0 is the low icon
        if (pr.rule.stopIfTrue) break;
      }
      memo.set(k, res);
      return res;
    };
    sheet._cfCache = { pass: wb.pass, ver: wb.version, fn: fn };
    return fn;
  };

  function rangeNumbers(sheet, rule) {
    const nums = [];
    rule.ranges.forEach(function (g) {
      const rr = { r1: g.r1, c1: g.c1, r2: Math.min(g.r2, sheet.usedExtent().r2), c2: Math.min(g.c2, sheet.usedExtent().c2) };
      for (let r = rr.r1; r <= rr.r2; r++) for (let c = rr.c1; c <= rr.c2; c++) { const v = sheet.getValue(r, c); if (typeof v === 'number') nums.push(v); }
    });
    return nums;
  }
  function lerpColor(a, b, t) {
    const pa = parseInt(a.slice(1), 16), pb = parseInt(b.slice(1), 16);
    const ch = function (sh) { return Math.round(((pa >> sh) & 255) + (((pb >> sh) & 255) - ((pa >> sh) & 255)) * t); };
    return '#' + ((1 << 24) + (ch(16) << 16) + (ch(8) << 8) + ch(0)).toString(16).slice(1).toUpperCase();
  }
  OX.lerpColor = lerpColor;

  function prepareRule(wb, sheet, rule, idx) {
    const t = rule.type;
    const evalF = function (src, r, c, rr) {
      if (src === undefined || src === null || src === '') return null;
      try {
        let ast = rule['_ast_' + src];
        if (!ast) { ast = F.parse('=' + String(src).replace(/^=/, '')); rule['_ast_' + src] = ast; Object.defineProperty(rule, '_ast_' + src, { enumerable: false, value: ast }); }
        // relative refs are relative to the top-left cell of the rule's first area
        const shifted = F.translate(ast, r - rr.r1, c - rr.c1);
        const v = wb.evaluateFormula(shifted, sheet, r, c);
        return Array.isArray(v) ? v[0][0] : v;
      } catch (e) { return OX.Err.VALUE; }
    };
    if (t === 'cellIs') {
      return { rule: rule, test: function (r, c, rr) {
        const v = sheet.getValue(r, c);
        if (v === null && rule.op !== 'equal' && rule.op !== 'notEqual') return null;
        const a = evalF(rule.f1, r, c, rr), b = evalF(rule.f2, r, c, rr);
        const cmp = function (x, y) { return OX.compare(x, y); };
        let ok = false;
        switch (rule.op) {
          case 'greaterThan': ok = cmp(v, a) > 0; break;
          case 'lessThan': ok = cmp(v, a) < 0; break;
          case 'greaterThanOrEqual': ok = cmp(v, a) >= 0; break;
          case 'lessThanOrEqual': ok = cmp(v, a) <= 0; break;
          case 'equal': ok = cmp(v, a) === 0; break;
          case 'notEqual': ok = cmp(v, a) !== 0; break;
          case 'between': ok = cmp(v, Math.min(a, b)) >= 0 && cmp(v, Math.max(a, b)) <= 0; break;
          case 'notBetween': ok = !(cmp(v, Math.min(a, b)) >= 0 && cmp(v, Math.max(a, b)) <= 0); break;
        }
        return ok ? { style: rule.style } : null;
      } };
    }
    if (t === 'expression') {
      return { rule: rule, test: function (r, c, rr) {
        const v = evalF(rule.f1, r, c, rr);
        let ok = false;
        try { ok = !(v instanceof OX.FormulaError) && OX.toBool(v); } catch (e) { ok = false; }
        return ok ? { style: rule.style } : null;
      } };
    }
    if (t === 'containsText' || t === 'notContainsText' || t === 'beginsWith' || t === 'endsWith') {
      const needle = String(rule.text || '').toLowerCase();
      return { rule: rule, test: function (r, c) {
        const text = Ops.displayText(sheet, r, c).toLowerCase();
        let ok = t === 'containsText' ? text.indexOf(needle) >= 0 : t === 'notContainsText' ? text.indexOf(needle) < 0 : t === 'beginsWith' ? text.startsWith(needle) : text.endsWith(needle);
        return ok ? { style: rule.style } : null;
      } };
    }
    if (t === 'blanks' || t === 'notBlanks') {
      return { rule: rule, test: function (r, c) {
        const v = sheet.getValue(r, c);
        const blank = v === null || (typeof v === 'string' && v.trim() === '');
        return (t === 'blanks') === blank ? { style: rule.style } : null;
      } };
    }
    if (t === 'errors' || t === 'noErrors') {
      return { rule: rule, test: function (r, c) {
        const e = sheet.getValue(r, c) instanceof OX.FormulaError;
        return (t === 'errors') === e ? { style: rule.style } : null;
      } };
    }
    if (t === 'duplicate' || t === 'unique') {
      let counts = null;
      return { rule: rule, test: function (r, c) {
        if (!counts) {
          counts = new Map();
          rule.ranges.forEach(function (g) {
            const ext = sheet.usedExtent();
            for (let rr = g.r1; rr <= Math.min(g.r2, ext.r2); rr++) for (let cc = g.c1; cc <= Math.min(g.c2, ext.c2); cc++) {
              const v = sheet.getValue(rr, cc);
              if (v === null) continue;
              const key = typeof v === 'string' ? 's:' + v.toLowerCase() : typeof v + ':' + String(v);
              counts.set(key, (counts.get(key) || 0) + 1);
            }
          });
        }
        const v = sheet.getValue(r, c);
        if (v === null) return null;
        const key = typeof v === 'string' ? 's:' + v.toLowerCase() : typeof v + ':' + String(v);
        const dup = (counts.get(key) || 0) > 1;
        return (t === 'duplicate') === dup ? { style: rule.style } : null;
      } };
    }
    if (t === 'top10') {
      let threshold = null;
      return { rule: rule, test: function (r, c) {
        const v = sheet.getValue(r, c);
        if (typeof v !== 'number') return null;
        if (threshold === null) {
          const nums = rangeNumbers(sheet, rule).sort(function (a, b) { return rule.bottom ? a - b : b - a; });
          let n = rule.rank || 10;
          if (rule.percent) n = Math.max(1, Math.floor(nums.length * n / 100));
          threshold = nums.length ? nums[Math.min(n, nums.length) - 1] : 0;
        }
        const ok = rule.bottom ? v <= threshold : v >= threshold;
        return ok ? { style: rule.style } : null;
      } };
    }
    if (t === 'aboveAverage') {
      let avg = null;
      return { rule: rule, test: function (r, c) {
        const v = sheet.getValue(r, c);
        if (typeof v !== 'number') return null;
        if (avg === null) { const nums = rangeNumbers(sheet, rule); avg = nums.reduce(function (a, b) { return a + b; }, 0) / (nums.length || 1); }
        const ok = rule.below ? v < avg : v > avg;
        return ok ? { style: rule.style } : null;
      } };
    }
    if (t === 'colorScale') {
      let mn = null, mx = null, mid = null;
      return { rule: rule, test: function (r, c) {
        const v = sheet.getValue(r, c);
        if (typeof v !== 'number') return null;
        if (mn === null) {
          const nums = rangeNumbers(sheet, rule);
          mn = Math.min.apply(null, nums); mx = Math.max.apply(null, nums);
          const sorted = nums.slice().sort(function (a, b) { return a - b; });
          const p = (sorted.length - 1) * 0.5;
          mid = sorted.length ? sorted[Math.floor(p)] + (sorted[Math.ceil(p)] - sorted[Math.floor(p)]) * (p - Math.floor(p)) : 0;
        }
        const cols = rule.colors || ['#F8696B', '#FFEB84', '#63BE7B'];
        if (mx === mn) return { scale: cols[cols.length === 3 ? 1 : 0] };
        if (cols.length === 3) {
          if (v <= mid) return { scale: lerpColor(cols[0], cols[1], mid === mn ? 1 : (v - mn) / (mid - mn)) };
          return { scale: lerpColor(cols[1], cols[2], mx === mid ? 1 : (v - mid) / (mx - mid)) };
        }
        return { scale: lerpColor(cols[0], cols[1], (v - mn) / (mx - mn)) };
      } };
    }
    if (t === 'dataBar') {
      let mn = null, mx = null;
      return { rule: rule, test: function (r, c) {
        const v = sheet.getValue(r, c);
        if (typeof v !== 'number') return null;
        if (mn === null) { const nums = rangeNumbers(sheet, rule); mn = Math.min(0, Math.min.apply(null, nums)); mx = Math.max.apply(null, nums); }
        const pct = mx === mn ? 1 : (v - mn) / (mx - mn);
        return { bar: { pct: Math.max(0.02, Math.min(1, pct)), color: rule.color || '#638EC6' } };
      } };
    }
    if (t === 'iconSet') {
      let mn = null, mx = null;
      return { rule: rule, test: function (r, c) {
        const v = sheet.getValue(r, c);
        if (typeof v !== 'number') return null;
        if (mn === null) { const nums = rangeNumbers(sheet, rule); mn = Math.min.apply(null, nums); mx = Math.max.apply(null, nums); }
        const pct = mx === mn ? 1 : (v - mn) / (mx - mn);
        return { icon: pct >= 2 / 3 ? 2 : pct >= 1 / 3 ? 1 : 0 };
      } };
    }
    return { rule: rule, test: function () { return null; } };
  }

  // ---------- Data validation ----------
  Ops.validationAt = function (sheet, r, c) {
    for (let i = sheet.validations.length - 1; i >= 0; i--) {
      const v = sheet.validations[i];
      if (v.ranges.some(function (g) { return r >= g.r1 && r <= g.r2 && c >= g.c1 && c <= g.c2; })) return v;
    }
    return null;
  };
  /** List options for a list validation (literal comma list or range/formula). */
  Ops.validationList = function (wb, sheet, rule, r, c) {
    const src = String(rule.f1 || '').trim();
    if (!src) return [];
    if (/^".*"$/.test(src) || (!/^=/.test(src) && !OX.parseRange(src.replace(/\$/g, '')) && src.indexOf('!') < 0)) {
      return src.replace(/^"|"$/g, '').split(',').map(function (s) { return s.trim(); });
    }
    try {
      // relative references read from the cell, as in Excel (the formula is written for the rule's first cell)
      const g = rule.ranges && rule.ranges[0];
      let ast = F.parse('=' + src.replace(/^=/, ''));
      if (g) ast = F.translate(ast, r - g.r1, c - g.c1);
      const v = wb.evaluateFormula(ast, sheet, r, c);
      const m = Array.isArray(v) ? v : [[v]];
      const out = [];
      m.forEach(function (row) { row.forEach(function (x) { if (x !== null && x !== '' && !(x instanceof OX.FormulaError)) out.push(OX.NumFmt.format(x, null).text); }); });
      return out;
    } catch (e) { return []; }
  };
  /** Check typed input against validation. Returns null if OK or an error message string. */
  Ops.validate = function (wb, sheet, r, c, text) {
    const rule = Ops.validationAt(sheet, r, c);
    if (!rule || rule.type === 'any') return null;
    if (text === '' || text === null) return rule.allowBlank === false ? (rule.error || 'This cell cannot be blank.') : null;
    const msg = rule.error || 'This value doesn\'t match the data validation restrictions defined for this cell.';
    const p = OX.NumFmt.parseInput(text);
    if (rule.type === 'list') {
      const opts = Ops.validationList(wb, sheet, rule, r, c).map(function (s) { return s.toLowerCase(); });
      return opts.indexOf(String(text).toLowerCase()) >= 0 ? null : msg;
    }
    if (rule.type === 'custom') {
      if (p.formula) return null;
      const g = rule.ranges[0];
      try {
        // evaluate with the proposed value temporarily in place is complex; evaluate formula as-is
        const v = wb.evaluateFormula(F.translate(F.parse('=' + String(rule.f1).replace(/^=/, '')), r - g.r1, c - g.c1), sheet, r, c);
        return OX.toBool(Array.isArray(v) ? v[0][0] : v) ? null : msg;
      } catch (e) { return msg; }
    }
    let x;
    if (rule.type === 'textLength') x = String(text).length;
    else {
      if (p.formula) return null;
      if (typeof p.value !== 'number') return msg;
      x = p.value;
      if (rule.type === 'whole' && Math.floor(x) !== x) return msg;
    }
    const num = function (f) {
      if (f === undefined || f === null || f === '') return null;
      const pp = OX.NumFmt.parseInput(String(f));
      if (typeof pp.value === 'number') return pp.value;
      try {
        const g = rule.ranges && rule.ranges[0];
        let ast = F.parse('=' + String(f).replace(/^=/, ''));
        if (g) ast = F.translate(ast, r - g.r1, c - g.c1);
        const v = wb.evaluateFormula(ast, sheet, r, c);
        return typeof v === 'number' ? v : null;
      } catch (e) { return null; }
    };
    const a = num(rule.f1), b = num(rule.f2);
    let ok = true;
    switch (rule.op || 'between') {
      case 'between': ok = x >= a && x <= b; break;
      case 'notBetween': ok = !(x >= a && x <= b); break;
      case 'equal': ok = x === a; break;
      case 'notEqual': ok = x !== a; break;
      case 'greaterThan': ok = x > a; break;
      case 'lessThan': ok = x < a; break;
      case 'greaterThanOrEqual': ok = x >= a; break;
      case 'lessThanOrEqual': ok = x <= a; break;
    }
    return ok ? null : msg;
  };

  // ---------- Misc ----------
  Ops.setColWidth = function (wb, sheet, cols, w) {
    wb.tx('Column width', function () { cols.forEach(function (c) { wb.setMapValue(sheet.colWidths, c, Math.max(0, Math.round(w))); }); });
  };
  Ops.setRowHeight = function (wb, sheet, rows, h) {
    wb.tx('Row height', function () { rows.forEach(function (r) { wb.setMapValue(sheet.rowHeights, r, Math.max(0, Math.round(h))); }); });
  };
  Ops.hide = function (wb, sheet, axis, from, to, hide) {
    wb.tx(hide ? 'Hide' : 'Unhide', function () {
      const set = axis === 'row' ? sheet.hiddenRows : sheet.hiddenCols;
      for (let i = from; i <= to; i++) wb.setSetMember(set, i, hide);
    });
  };
  Ops.freeze = function (wb, sheet, rows, cols) {
    wb.tx('Freeze panes', function () { wb.setProp(sheet, 'freezeRows', rows); wb.setProp(sheet, 'freezeCols', cols); });
  };
  /** Remove duplicate rows in rect based on given column indexes. Returns number removed. */
  Ops.removeDuplicates = function (wb, sheet, rect, cols, hasHeader) {
    const r1 = rect.r1 + (hasHeader ? 1 : 0);
    const seen = new Set();
    const keepRows = [];
    let removed = 0;
    for (let r = r1; r <= rect.r2; r++) {
      const key = cols.map(function (c) { const v = sheet.getValue(r, c); return typeof v === 'string' ? 's' + v.toLowerCase() : typeof v + String(v); }).join('\u0000');
      if (seen.has(key)) { removed++; continue; }
      seen.add(key);
      keepRows.push(r);
    }
    if (!removed) return 0;
    wb.tx('Remove duplicates', function () {
      const snap = [];
      keepRows.forEach(function (r) { const row = []; for (let c = rect.c1; c <= rect.c2; c++) row.push(sheet.getCell(r, c) || null); snap.push({ r: r, row: row }); });
      for (let r = r1; r <= rect.r2; r++) for (let c = rect.c1; c <= rect.c2; c++) wb._put(sheet, r * 16384 + c, null);
      snap.forEach(function (x, i) {
        const dst = r1 + i;
        x.row.forEach(function (cell, j) {
          if (!cell) return;
          const nc = cell.f && dst !== x.r ? Object.assign({}, cell, { f: F.translate(cell.f, dst - x.r, 0), _deps: null }) : cell;
          wb._put(sheet, dst * 16384 + rect.c1 + j, nc);
        });
      });
    });
    return removed;
  };
  /** Split text in a single column into multiple columns. */
  Ops.textToColumns = function (wb, sheet, rect, delimiter) {
    wb.tx('Text to columns', function () {
      for (let r = rect.r1; r <= rect.r2; r++) {
        const v = sheet.getValue(r, rect.c1);
        if (typeof v !== 'string') continue;
        const parts = v.split(delimiter);
        parts.forEach(function (p, j) { wb.setInput(sheet, r, rect.c1 + j, p.trim()); });
      }
    });
  };
})(globalThis.OX = globalThis.OX || {});
