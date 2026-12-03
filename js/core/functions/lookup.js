/* Lookup & reference functions: XLOOKUP, XMATCH, LOOKUP, OFFSET, INDIRECT, ADDRESS, TRANSPOSE,
 * FORMULATEXT, CELL, INFO, SHEET(S), AREAS, GETPIVOTDATA.
 * (VLOOKUP/HLOOKUP/INDEX/MATCH/ROW/COLUMN live in base.js.) Conventions: see functions/base.js. */
(function (OX) {
  'use strict';
  const FH = OX.FH, def = FH.def, Err = OX.Err, MISSING = OX.MISSING;
  const num = FH.num, str = FH.str;

  function given(a, i) { return i < a.length && a[i] !== MISSING; }
  function noErr(v) { if (v instanceof OX.FormulaError) throw v; return v; }

  // =====================================================================
  // XLOOKUP / XMATCH
  // =====================================================================
  function isBlank(v) { return v === null || v === undefined; }
  /** Exact-match predicate for XLOOKUP/XMATCH (case-insensitive text, type-strict). */
  function exactPred(needle, wildcard) {
    if (wildcard && typeof needle === 'string' && FH.hasWildcard(needle)) {
      const re = FH.wildcardToRegex(needle);
      return function (v) { return typeof v === 'string' && re.test(v); };
    }
    if (needle === null || needle === '') return function (v) { return v === null || v === ''; };
    return function (v) { return !(v instanceof OX.FormulaError) && FH.lookupEq(needle, v); };
  }
  /**
   * Index of the match in vec (or -1).
   * matchMode: 0 exact, -1 exact or next smaller, 1 exact or next larger, 2 wildcard.
   * searchMode: 1 first-to-last, -1 last-to-first, 2 binary ascending, -2 binary descending.
   */
  function xmatch(vec, needle, matchMode, searchMode) {
    const n = vec.length;
    if (searchMode === 2 || searchMode === -2) {
      const sign = searchMode === 2 ? 1 : -1;
      let lo = 0, hi = n - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const v = vec[mid];
        const c = v instanceof OX.FormulaError ? 1 : sign * OX.compare(v, needle);
        if (c === 0 && (matchMode === 2 ? exactPred(needle, false)(v) : FH.lookupEq(needle, v))) return mid;
        if (c < 0 || (c === 0)) lo = mid + 1; else hi = mid - 1;
      }
      // lo = first index whose value sorts after needle
      if (matchMode === -1) {
        // next smaller value: in ascending order it precedes, in descending order it follows
        const i = sign > 0 ? hi : lo;
        return i >= 0 && i < n && !isBlank(vec[i]) ? i : -1;
      }
      if (matchMode === 1) {
        const i = sign > 0 ? lo : hi;
        return i >= 0 && i < n && !isBlank(vec[i]) ? i : -1;
      }
      return -1;
    }
    const pred = exactPred(needle, matchMode === 2);
    const fwd = searchMode !== -1;
    const order = function (fn) {
      if (fwd) { for (let i = 0; i < n; i++) if (fn(i)) return i; }
      else { for (let i = n - 1; i >= 0; i--) if (fn(i)) return i; }
      return -1;
    };
    const ex = order(function (i) { return pred(vec[i]); });
    if (ex >= 0 || matchMode === 0 || matchMode === 2) return ex;
    const rank = OX.typeRank(needle);
    let best = -1;
    order(function (i) {
      const v = vec[i];
      if (isBlank(v) || v instanceof OX.FormulaError || OX.typeRank(v) !== rank) return false;
      const c = OX.compare(v, needle);
      if (matchMode === -1 ? c < 0 : c > 0) {
        if (best < 0) best = i;
        else {
          const cb = OX.compare(v, vec[best]);
          if (matchMode === -1 ? cb > 0 : cb < 0) best = i;
        }
      }
      return false;
    });
    return best;
  }
  OX.xmatch = xmatch;

  function modes(a, mi, si) {
    const mm = given(a, mi) ? Math.trunc(num(a[mi])) : 0;
    const sm = given(a, si) ? Math.trunc(num(a[si])) : 1;
    if ([0, -1, 1, 2].indexOf(mm) < 0) throw Err.VALUE;
    if ([1, -1, 2, -2].indexOf(sm) < 0) throw Err.VALUE;
    if (mm === 2 && (sm === 2 || sm === -2)) throw Err.VALUE;
    return [mm, sm];
  }
  function lookupVector(v) {
    noErr(v);
    const d = FH.dims(v);
    if (d[0] > 1 && d[1] > 1) throw Err.VALUE;
    return { vec: FH.flatten(v), vertical: d[1] === 1, len: d[0] * d[1], dims: d };
  }
  /** Apply a scalar lookup over an array-valued lookup_value (dynamic-array lifting). */
  function liftNeedle(v, fn) {
    if (v instanceof OX.Ref && !v.isCell()) v = FH.matrix(v);
    if (Array.isArray(v) && !(v.length === 1 && v[0].length === 1)) {
      return v.map(function (row) {
        return row.map(function (x) {
          try {
            let r = fn(x);
            if (r instanceof OX.Ref) r = r.sheet.wb.cellValue(r.sheet, r.r1, r.c1);
            else if (Array.isArray(r)) r = r[0][0];
            return r;
          } catch (e) { if (e instanceof OX.FormulaError) return e; throw e; }
        });
      });
    }
    return fn(FH.scalar(v));
  }
  function needleOf(x) {
    if (x instanceof OX.FormulaError) throw x;
    return x === MISSING || x === undefined ? null : x;
  }

  def('XLOOKUP', function (a) {
    const lv = lookupVector(a[1]);
    const ret = noErr(a[2]);
    const rd = FH.dims(ret);
    if (lv.vertical ? rd[0] !== lv.len : rd[1] !== lv.len) throw Err.VALUE;
    const md = modes(a, 4, 5);
    return liftNeedle(a[0], function (x) {
      const i = xmatch(lv.vec, needleOf(x), md[0], md[1]);
      if (i < 0) {
        if (given(a, 3)) return a[3];
        throw Err.NA;
      }
      if (ret instanceof OX.Ref) {
        return lv.vertical ? new OX.Ref(ret.sheet, ret.r1 + i, ret.c1, ret.r1 + i, ret.c2)
          : new OX.Ref(ret.sheet, ret.r1, ret.c1 + i, ret.r2, ret.c1 + i);
      }
      const m = FH.matrix(ret);
      return lv.vertical ? [m[i].slice()] : m.map(function (row) { return [row[i]]; });
    });
  }, { min: 3, max: 6 });

  def('XMATCH', function (a) {
    const lv = lookupVector(a[1]);
    const md = modes(a, 2, 3);
    return liftNeedle(a[0], function (x) {
      const i = xmatch(lv.vec, needleOf(x), md[0], md[1]);
      if (i < 0) throw Err.NA;
      return i + 1;
    });
  }, { min: 2, max: 4 });

  // =====================================================================
  // LOOKUP (vector and array forms)
  // =====================================================================
  function vectorAt(v, i) {
    if (v instanceof OX.Ref) {
      const wb = v.sheet.wb;
      const r = v.rows === 1 && v.cols > 1 ? v.r1 : v.r1 + i, c = v.rows === 1 && v.cols > 1 ? v.c1 + i : v.c1;
      if (r >= OX.MAX_ROWS || c >= OX.MAX_COLS) throw Err.NA;
      return wb.cellValue(v.sheet, r, c);
    }
    const f = FH.flatten(v);
    if (i >= f.length) throw Err.NA;
    return f[i];
  }
  def('LOOKUP', function (a) {
    let needle = FH.scalar(a[0]);
    if (needle === null) needle = 0;
    const src = noErr(a[1]);
    const d = FH.dims(src);
    if (a.length > 2) {
      if (d[0] > 1 && d[1] > 1) throw Err.NA;
      const res = noErr(a[2]);
      const rd = FH.dims(res);
      if (rd[0] > 1 && rd[1] > 1) throw Err.NA;
      const i = FH.approxAsc(FH.flatten(src), needle);
      if (i < 0) throw Err.NA;
      return vectorAt(res, i);
    }
    const m = FH.matrix(src);
    let vec, pick;
    if (d[1] > d[0]) { // wider than tall: search first row, return last row
      vec = m[0];
      pick = function (i) { return FH.valueAt(src, d[0] - 1, i); };
    } else {
      vec = m.map(function (r) { return r[0]; });
      pick = function (i) { return FH.valueAt(src, i, d[1] - 1); };
    }
    const i = FH.approxAsc(vec, needle);
    if (i < 0) throw Err.NA;
    return pick(i);
  }, { min: 2, max: 3, scalar: true, arrayArgs: [1, 2] });

  // =====================================================================
  // References
  // =====================================================================
  def('OFFSET', function (a) {
    const ref = a[0];
    noErr(ref);
    if (!(ref instanceof OX.Ref)) throw Err.VALUE;
    const dr = Math.trunc(num(a[1])), dc = Math.trunc(num(a[2]));
    const h = given(a, 3) ? Math.trunc(num(a[3])) : ref.rows;
    const w = given(a, 4) ? Math.trunc(num(a[4])) : ref.cols;
    if (h === 0 || w === 0) throw Err.REF;
    let r1 = ref.r1 + dr, c1 = ref.c1 + dc;
    let r2 = r1 + h - 1, c2 = c1 + w - 1;
    if (h < 0) { r2 = r1; r1 = r1 + h + 1; }
    if (w < 0) { c2 = c1; c1 = c1 + w + 1; }
    if (r1 < 0 || c1 < 0 || r2 >= OX.MAX_ROWS || c2 >= OX.MAX_COLS) throw Err.REF;
    return new OX.Ref(ref.sheet, r1, c1, r2, c2);
  }, { min: 3, max: 5, volatile: true });

  /** Parse an R1C1-style reference ("R1C1", "R[-1]C", "R2", "C3:C4", "Sheet1!R1C1") relative to (row, col). */
  function parseR1C1(text, row, col) {
    let sheet = null, body = text;
    const m = /^(?:'((?:[^']|'')+)'|([^!]+))!(.+)$/.exec(text);
    if (m) { sheet = m[1] !== undefined ? m[1].replace(/''/g, "'") : m[2]; body = m[3]; }
    const part = function (s) {
      const pm = /^(?:R(\[-?\d+\]|\d+)?)?(?:C(\[-?\d+\]|\d+)?)?$/i.exec(s);
      if (!pm || s === '') return null;
      const hasR = /^R/i.test(s), hasC = /C/i.test(s);
      const conv = function (x, base) {
        if (x === undefined) return base;
        if (x[0] === '[') return base + parseInt(x.slice(1, -1), 10);
        return parseInt(x, 10) - 1;
      };
      return { r: hasR ? conv(pm[1], row) : null, c: hasC ? conv(pm[2], col) : null };
    };
    const ps = body.split(':');
    if (ps.length > 2) return null;
    const p1 = part(ps[0]), p2 = ps.length === 2 ? part(ps[1]) : p1;
    if (!p1 || !p2) return null;
    if ((p1.r === null) !== (p2.r === null) || (p1.c === null) !== (p2.c === null)) return null;
    const r1 = p1.r === null ? 0 : Math.min(p1.r, p2.r), r2 = p1.r === null ? OX.MAX_ROWS - 1 : Math.max(p1.r, p2.r);
    const c1 = p1.c === null ? 0 : Math.min(p1.c, p2.c), c2 = p1.c === null ? OX.MAX_COLS - 1 : Math.max(p1.c, p2.c);
    if (r1 < 0 || c1 < 0 || r2 >= OX.MAX_ROWS || c2 >= OX.MAX_COLS) return null;
    return { sheet: sheet, r1: r1, c1: c1, r2: r2, c2: c2 };
  }
  OX.parseR1C1 = parseR1C1;

  def('INDIRECT', function (a, ctx) {
    const text = str(a[0]).trim();
    const a1 = given(a, 1) ? FH.bool(a[1]) : true;
    const wb = ctx.wb;
    if (text === '') throw Err.REF;
    const c2 = Object.assign({}, ctx, { vars: null });
    if (!a1) {
      const p = parseR1C1(text, ctx.row, ctx.col);
      if (p) {
        const sh = p.sheet ? wb.getSheet(p.sheet) : ctx.sheet;
        if (!sh) throw Err.REF;
        return new OX.Ref(sh, p.r1, p.c1, p.r2, p.c2);
      }
    }
    let ast;
    try { ast = OX.Formula.parse(text); } catch (e) { throw Err.REF; }
    const okNode = function (n) {
      if (n.t === 'ref' || n.t === 'name') return !(n.t === 'ref' && !a1);
      if (n.t === 'bin' && n.op === ':') return okNode(n.a) && okNode(n.b);
      return false;
    };
    if (!okNode(ast)) throw Err.REF;
    const v = wb.eval(ast, c2);
    if (v instanceof OX.Ref) return v;
    throw Err.REF;
  }, { min: 1, max: 2, volatile: true });

  def('ADDRESS', function (a) {
    const r = Math.trunc(num(a[0])), c = Math.trunc(num(a[1]));
    const abs = given(a, 2) ? Math.trunc(num(a[2])) : 1;
    const a1 = given(a, 3) ? FH.bool(a[3]) : true;
    if (abs < 1 || abs > 4) throw Err.VALUE;
    if (r < 1 || c < 1 || r > OX.MAX_ROWS || c > OX.MAX_COLS) throw Err.VALUE;
    const absR = abs === 1 || abs === 2, absC = abs === 1 || abs === 3;
    let s;
    if (a1) s = (absC ? '$' : '') + OX.colToName(c - 1) + (absR ? '$' : '') + r;
    else s = 'R' + (absR ? r : '[' + r + ']') + 'C' + (absC ? c : '[' + c + ']');
    if (given(a, 4)) {
      const sh = str(a[4]);
      if (sh !== '') s = OX.quoteSheetName(sh) + '!' + s;
    }
    return s;
  }, { scalar: true, min: 2, max: 5 });

  def('AREAS', function (a) {
    noErr(a[0]);
    if (a[0] instanceof OX.Ref) return 1;
    throw Err.VALUE;
  }, { min: 1, max: 1 });

  def('TRANSPOSE', function (a) {
    noErr(a[0]);
    const m = FH.matrix(a[0]);
    if (!m.length || !m[0].length) throw Err.CALC;
    const out = [];
    for (let j = 0; j < m[0].length; j++) {
      const row = [];
      for (let i = 0; i < m.length; i++) row.push(m[i][j]);
      out.push(row);
    }
    return out;
  }, { min: 1, max: 1 });

  def('FORMULATEXT', function (a) {
    const r = noErr(a[0]);
    if (!(r instanceof OX.Ref)) throw Err.NA;
    const cell = r.sheet.getCell(r.r1, r.c1);
    if (!cell || !cell.f) throw Err.NA;
    return '=' + OX.Formula.toString(cell.f);
  }, { min: 1, max: 1 });

  // ----- CELL -----
  /** CELL("format") code for a number format. */
  function cellFormatCode(nf) {
    if (!nf || nf === 'General') return 'G';
    const secs = [];
    let cur = '', q = false;
    for (let i = 0; i < nf.length; i++) {
      const ch = nf[i];
      if (ch === '"') { q = !q; continue; }
      if (q) continue;
      if (ch === '\\' || ch === '_' || ch === '*') { i++; continue; }
      if (ch === ';') { secs.push(cur); cur = ''; continue; }
      cur += ch;
    }
    secs.push(cur);
    const first = secs[0];
    const neg = secs.length > 1 ? secs[1] : '';
    let suffix = '';
    if (/\[(red|black|blue|cyan|green|magenta|white|yellow|color\s*\d+)\]/i.test(neg)) suffix += '-';
    if (/\(/.test(first.replace(/\[[^\]]*\]/g, ''))) suffix += '()';
    if (OX.NumFmt.isDateFormat(nf)) {
      const f = first.replace(/\[[^\]]*\]/g, '').toLowerCase().trim();
      const hasDate = /[dy]/.test(f) || /m{3,}/.test(f) || (/m/.test(f) && !/[hs]/.test(f));
      const hasTime = /[hs]/.test(f);
      if (hasDate && !hasTime) {
        if (/^m+\/d+\/y+$/.test(f)) return 'D4';
        if (/^d+-m{3}-y+$/.test(f)) return 'D1';
        if (/^d+-m{3}$/.test(f)) return 'D2';
        if (/^m{3}-y+$/.test(f)) return 'D3';
        if (/^m+\/d+$/.test(f)) return 'D5';
        return 'D4';
      }
      if (hasDate && hasTime) return 'D4';
      const ampm = /am\/pm|a\/p/.test(f);
      const sec = /s/.test(f);
      if (ampm) return sec ? 'D6' : 'D7';
      return sec ? 'D8' : 'D9';
    }
    const body = first.replace(/\[[^\]]*\]/g, '');
    if (/\?\/[?\d]/.test(body)) return 'G' + suffix;
    const dm = /\.([0#?]+)/.exec(body);
    const decs = dm ? dm[1].length : 0;
    if (/E[+-]/i.test(body)) return 'S' + decs + suffix;
    if (/%/.test(body)) return 'P' + decs + suffix;
    if (/[$€£¥]/.test(body) || /\[\$/.test(first)) return 'C' + decs + suffix;
    if (/[0#?],[0#?]/.test(body)) return ',' + decs + suffix;
    if (/[0#?]/.test(body)) return 'F' + decs + suffix;
    return 'G' + suffix;
  }
  OX.cellFormatCode = cellFormatCode;

  def('CELL', function (a, ctx) {
    const info = str(a[0]).toLowerCase();
    let ref;
    if (given(a, 1)) {
      ref = noErr(a[1]);
      if (!(ref instanceof OX.Ref)) throw Err.VALUE;
    } else ref = new OX.Ref(ctx.sheet, ctx.row, ctx.col, ctx.row, ctx.col);
    const sh = ref.sheet, r = ref.r1, c = ref.c1;
    const val = function () { return sh.wb.cellValue(sh, r, c); };
    const style = sh.styleAt(r, c) || {};
    switch (info) {
      case 'address': {
        const ad = '$' + OX.colToName(c) + '$' + (r + 1);
        return sh === ctx.sheet ? ad : OX.quoteSheetName(sh.name) + '!' + ad;
      }
      case 'col': return c + 1;
      case 'row': return r + 1;
      case 'contents': { const v = val(); return v === null ? 0 : v; }
      case 'type': { const v = val(); return v === null ? 'b' : typeof v === 'string' ? 'l' : 'v'; }
      case 'filename': return '';
      case 'format': return cellFormatCode(style.nf);
      case 'color': { const code = cellFormatCode(style.nf); return /-/.test(code) ? 1 : 0; }
      case 'parentheses': { const code = cellFormatCode(style.nf); return /\(\)/.test(code) ? 1 : 0; }
      case 'prefix': {
        const v = val();
        if (typeof v !== 'string') return '';
        const al = style.align || style.halign;
        return al === 'right' ? '"' : al === 'center' ? '^' : al === 'fill' ? '\\' : "'";
      }
      case 'protect': return style.locked === false ? 0 : 1;
      case 'width': {
        const px = sh.colWidths.has(c) ? sh.colWidths.get(c) : null;
        return px === null ? 8 : Math.max(0, Math.round((px - 5) / 7));
      }
    }
    throw Err.VALUE;
  }, { min: 1, max: 2, volatile: true });

  def('INFO', function (a, ctx) {
    const t = str(a[0]).toLowerCase();
    const wb = ctx.wb;
    switch (t) {
      case 'directory': return '';
      case 'numfile': return wb.sheets.length;
      case 'origin': return '$A:$A$1';
      case 'osversion': return 'Windows (64-bit) NT 10.00';
      case 'recalc': return wb.calcMode === 'manual' ? 'Manual' : 'Automatic';
      case 'release': return '16.0';
      case 'system': return 'pcdos';
    }
    throw Err.VALUE;
  }, { scalar: true, min: 1, max: 1 });

  def('SHEET', function (a, ctx) {
    const wb = ctx.wb;
    if (!a.length || a[0] === MISSING) return wb.sheetIndex(ctx.sheet) + 1;
    const v = noErr(a[0]);
    if (v instanceof OX.Ref) return wb.sheetIndex(v.sheet) + 1;
    if (typeof v === 'string') {
      const sh = wb.getSheet(v);
      if (!sh) throw Err.NA;
      return wb.sheetIndex(sh) + 1;
    }
    throw Err.NA;
  }, { min: 0, max: 1 });

  def('SHEETS', function (a, ctx) {
    if (!a.length || a[0] === MISSING) return ctx.wb.sheets.length;
    const v = noErr(a[0]);
    if (v instanceof OX.Ref) return 1;
    throw Err.NA;
  }, { min: 0, max: 1 });

  def('GETPIVOTDATA', function () { throw Err.REF; }, { min: 2 });
})(globalThis.OX = globalThis.OX || {});
