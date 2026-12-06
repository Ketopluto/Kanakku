/* Dynamic-array functions (FILTER, SORT, UNIQUE, SEQUENCE, TAKE/DROP, VSTACK/HSTACK, ...) and LAMBDA
 * helpers (LAMBDA, MAP, REDUCE, SCAN, BYROW, BYCOL, MAKEARRAY, ISOMITTED).
 * Conventions: see functions/base.js.
 *
 * Lambda values are plain objects {lambda: true, params: [UPPER names], body: AST, vars, ctx, wb};
 * OX.finalizeValue turns a lambda left as a cell result into #CALC!. OX.callLambda(lam, args) invokes
 * one (missing trailing args are bound to OX.MISSING, which ISOMITTED detects). */
(function (OX) {
  'use strict';
  const FH = OX.FH, def = FH.def, Err = OX.Err, MISSING = OX.MISSING;
  const num = FH.num;

  function given(a, i) { return i < a.length && a[i] !== MISSING; }
  function noErr(v) { if (v instanceof OX.FormulaError) throw v; return v; }
  function mat(v) { noErr(v); return FH.matrix(v); }
  function optInt(a, i, dflt) { return given(a, i) ? Math.trunc(num(a[i])) : dflt; }
  function nonEmpty(m) { if (!m.length || !m[0].length) throw Err.CALC; return m; }
  function fill(R, C, v) { const out = []; for (let i = 0; i < R; i++) out.push(new Array(C).fill(v)); return out; }
  function transpose(m) {
    const out = [];
    for (let j = 0; j < m[0].length; j++) { const row = []; for (let i = 0; i < m.length; i++) row.push(m[i][j]); out.push(row); }
    return out;
  }
  function truthy(v) {
    if (v instanceof OX.FormulaError) throw v;
    if (typeof v === 'boolean') return v;
    if (typeof v === 'number') return v !== 0;
    if (v === null || v === undefined) return false;
    throw Err.VALUE;
  }

  // =====================================================================
  // FILTER / SORT / SORTBY / UNIQUE
  // =====================================================================
  def('FILTER', function (a) {
    const m = mat(a[0]);
    const inc = mat(a[1]);
    const R = m.length, C = m[0].length, ir = inc.length, ic = inc[0].length;
    let out;
    if (ic === 1 && ir === R) {
      out = m.filter(function (row, i) { return truthy(inc[i][0]); });
    } else if (ir === 1 && ic === C) {
      const keep = inc[0].map(truthy);
      out = m.map(function (row) { return row.filter(function (x, j) { return keep[j]; }); });
      if (!out[0].length) out = [];
    } else throw Err.VALUE;
    if (!out.length) {
      if (given(a, 2)) return a[2];
      throw Err.CALC;
    }
    return out;
  }, { min: 2, max: 3 });

  function cmpVals(x, y, order) {
    const c = OX.sortCompare(x === undefined ? null : x, y === undefined ? null : y);
    return order < 0 ? -c : c;
  }
  function vecArg(v) {
    noErr(v);
    if (v instanceof OX.Ref || Array.isArray(v)) return FH.flatten(v);
    return [v];
  }
  def('SORT', function (a) {
    let m = mat(a[0]);
    const byCol = given(a, 3) ? FH.bool(a[3]) : false;
    if (byCol) m = transpose(m);
    const C = m[0].length;
    const idx = given(a, 1) ? vecArg(a[1]).map(function (x) { return Math.trunc(OX.toNumber(x)); }) : [1];
    let ord = given(a, 2) ? vecArg(a[2]).map(function (x) { return Math.trunc(OX.toNumber(x)); }) : [1];
    idx.forEach(function (i) { if (i < 1 || i > C) throw Err.VALUE; });
    ord.forEach(function (o) { if (o !== 1 && o !== -1) throw Err.VALUE; });
    if (ord.length === 1 && idx.length > 1) ord = idx.map(function () { return ord[0]; });
    if (ord.length !== idx.length) throw Err.VALUE;
    const rows = m.slice();
    rows.sort(function (r1, r2) {
      for (let k = 0; k < idx.length; k++) {
        const c = cmpVals(r1[idx[k] - 1], r2[idx[k] - 1], ord[k]);
        if (c) return c;
      }
      return 0;
    });
    return byCol ? transpose(rows) : rows;
  }, { min: 1, max: 4 });

  def('SORTBY', function (a) {
    const m = mat(a[0]);
    const R = m.length, C = m[0].length;
    if ((a.length - 1) < 1) throw Err.VALUE;
    const keys = [];
    let byCol = null;
    for (let i = 1; i < a.length; i += 2) {
      const bm = mat(a[i]); // matrix dims (whole-column refs trimmed like the array)
      const d = [bm.length, bm[0].length];
      let col;
      if (d[1] === 1 && d[0] === R && R > 1) col = false;
      else if (d[0] === 1 && d[1] === C && C > 1) col = true;
      else if (d[0] === 1 && d[1] === 1 && R === 1) col = false;
      else throw Err.VALUE;
      if (byCol !== null && byCol !== col) throw Err.VALUE;
      byCol = col;
      const order = i + 1 < a.length && a[i + 1] !== MISSING ? Math.trunc(num(a[i + 1])) : 1;
      if (order !== 1 && order !== -1) throw Err.VALUE;
      const vals = FH.flatten(bm);
      keys.push({ vals: vals, order: order });
    }
    const n = byCol ? C : R;
    const perm = [];
    for (let i = 0; i < n; i++) perm.push(i);
    perm.sort(function (p, q) {
      for (let k = 0; k < keys.length; k++) {
        const c = cmpVals(keys[k].vals[p], keys[k].vals[q], keys[k].order);
        if (c) return c;
      }
      return 0;
    });
    if (byCol) return m.map(function (row) { return perm.map(function (j) { return row[j]; }); });
    return perm.map(function (i) { return m[i]; });
  }, { min: 2 });

  function valueKey(v) {
    if (v === null || v === undefined) return 'e';
    if (typeof v === 'number') return 'n' + OX.round15(v);
    if (typeof v === 'string') return 's' + v.toLowerCase();
    if (typeof v === 'boolean') return 'b' + v;
    if (v instanceof OX.FormulaError) return 'x' + v.code;
    return 'o' + String(v);
  }
  def('UNIQUE', function (a) {
    let m = mat(a[0]);
    const byCol = given(a, 1) ? FH.bool(a[1]) : false;
    const once = given(a, 2) ? FH.bool(a[2]) : false;
    if (byCol) m = transpose(m);
    const counts = new Map(), first = [];
    m.forEach(function (row) {
      const k = row.map(valueKey).join('\u0001');
      if (!counts.has(k)) { counts.set(k, 0); first.push({ k: k, row: row }); }
      counts.set(k, counts.get(k) + 1);
    });
    let out = first.filter(function (e) { return !once || counts.get(e.k) === 1; }).map(function (e) { return e.row; });
    if (!out.length) throw Err.CALC;
    return byCol ? transpose(out) : out;
  }, { min: 1, max: 3 });

  // =====================================================================
  // Generators
  // =====================================================================
  function sizeArg(a, i, dflt) {
    const n = optInt(a, i, dflt);
    if (n < 0) throw Err.VALUE;
    if (n === 0) throw Err.CALC;
    return n;
  }
  function checkSize(R, C) {
    if (R > OX.MAX_ROWS || C > OX.MAX_COLS) throw Err.VALUE;
    if (R * C > 5000000) throw Err.NUM;
  }
  def('SEQUENCE', function (a) {
    const R = sizeArg(a, 0, 1), C = sizeArg(a, 1, 1);
    const start = given(a, 2) ? num(a[2]) : 1, step = given(a, 3) ? num(a[3]) : 1;
    checkSize(R, C);
    const out = [];
    for (let i = 0; i < R; i++) {
      const row = new Array(C);
      for (let j = 0; j < C; j++) row[j] = start + (i * C + j) * step;
      out.push(row);
    }
    return out;
  }, { min: 1, max: 4 });

  def('RANDARRAY', function (a) {
    const R = sizeArg(a, 0, 1), C = sizeArg(a, 1, 1);
    const lo = given(a, 2) ? num(a[2]) : 0, hi = given(a, 3) ? num(a[3]) : 1;
    const integer = given(a, 4) ? FH.bool(a[4]) : false;
    if (lo > hi) throw Err.VALUE;
    if (integer && (lo !== Math.trunc(lo) || hi !== Math.trunc(hi))) throw Err.VALUE;
    checkSize(R, C);
    const out = [];
    for (let i = 0; i < R; i++) {
      const row = new Array(C);
      for (let j = 0; j < C; j++) row[j] = integer ? lo + Math.floor(Math.random() * (hi - lo + 1)) : lo + Math.random() * (hi - lo);
      out.push(row);
    }
    return out;
  }, { min: 0, max: 5, volatile: true });

  // =====================================================================
  // Reshaping
  // =====================================================================
  function takeCount(n, len) { return n >= 0 ? [0, Math.min(n, len)] : [Math.max(0, len + n), len]; }
  def('TAKE', function (a) {
    let m = mat(a[0]);
    if (given(a, 1)) {
      const n = Math.trunc(num(a[1]));
      if (n === 0) throw Err.CALC;
      const r = takeCount(n, m.length);
      m = m.slice(r[0], r[1]);
    }
    if (given(a, 2)) {
      const n = Math.trunc(num(a[2]));
      if (n === 0) throw Err.CALC;
      const r = takeCount(n, m[0].length);
      m = m.map(function (row) { return row.slice(r[0], r[1]); });
    }
    return nonEmpty(m);
  }, { min: 2, max: 3 });

  def('DROP', function (a) {
    let m = mat(a[0]);
    if (given(a, 1)) {
      const n = Math.trunc(num(a[1]));
      if (Math.abs(n) >= m.length && n !== 0) throw Err.CALC;
      m = n >= 0 ? m.slice(n) : m.slice(0, m.length + n);
    }
    if (given(a, 2)) {
      const n = Math.trunc(num(a[2]));
      const C = m[0].length;
      if (Math.abs(n) >= C && n !== 0) throw Err.CALC;
      m = m.map(function (row) { return n >= 0 ? row.slice(n) : row.slice(0, C + n); });
    }
    return nonEmpty(m);
  }, { min: 2, max: 3 });

  function pickIndexes(args, len) {
    const out = [];
    args.forEach(function (v) {
      vecArg(v === MISSING ? null : v).forEach(function (x) {
        if (x instanceof OX.FormulaError) throw x;
        const i = Math.trunc(OX.toNumber(x));
        if (i === 0 || Math.abs(i) > len) throw Err.VALUE;
        out.push(i > 0 ? i - 1 : len + i);
      });
    });
    return out;
  }
  def('CHOOSEROWS', function (a) {
    const m = mat(a[0]);
    return pickIndexes(a.slice(1), m.length).map(function (i) { return m[i].slice(); });
  }, { min: 2 });
  def('CHOOSECOLS', function (a) {
    const m = mat(a[0]);
    const idx = pickIndexes(a.slice(1), m[0].length);
    return m.map(function (row) { return idx.map(function (j) { return row[j]; }); });
  }, { min: 2 });

  def('VSTACK', function (a) {
    const ms = a.map(mat);
    const W = Math.max.apply(null, ms.map(function (m) { return m[0].length; }));
    const out = [];
    ms.forEach(function (m) { m.forEach(function (row) { const r = row.slice(); while (r.length < W) r.push(Err.NA); out.push(r); }); });
    return out;
  }, { min: 1 });
  def('HSTACK', function (a) {
    const ms = a.map(mat);
    const H = Math.max.apply(null, ms.map(function (m) { return m.length; }));
    const out = [];
    for (let i = 0; i < H; i++) {
      let row = [];
      ms.forEach(function (m) {
        if (i < m.length) row = row.concat(m[i]);
        else for (let j = 0; j < m[0].length; j++) row.push(Err.NA);
      });
      out.push(row);
    }
    return out;
  }, { min: 1 });

  function flatList(a) {
    const m = mat(a[0]);
    const ignore = optInt(a, 1, 0);
    const byCol = given(a, 2) ? FH.bool(a[2]) : false;
    if (ignore < 0 || ignore > 3) throw Err.VALUE;
    const src = byCol ? transpose(m) : m;
    const out = [];
    src.forEach(function (row) {
      row.forEach(function (v) {
        if ((ignore & 1) && (v === null || v === undefined)) return;
        if ((ignore & 2) && v instanceof OX.FormulaError) return;
        out.push(v === undefined ? null : v);
      });
    });
    if (!out.length) throw Err.CALC;
    return out;
  }
  def('TOCOL', function (a) { return flatList(a).map(function (v) { return [v]; }); }, { min: 1, max: 3 });
  def('TOROW', function (a) { return [flatList(a)]; }, { min: 1, max: 3 });

  function wrap(a, byRows) {
    const v = a[0];
    noErr(v);
    const d = FH.dims(v);
    if (d[0] > 1 && d[1] > 1) throw Err.VALUE;
    const vec = FH.flatten(v);
    const n = Math.trunc(num(a[1]));
    if (n < 1) throw Err.NUM;
    // size checked like SEQUENCE (a huge count would otherwise pad until out of memory)
    const groupsN = Math.ceil(vec.length / n);
    if (byRows) checkSize(groupsN, n); else checkSize(n, groupsN);
    const pad = given(a, 2) ? FH.scalarOrValue(a[2]) : Err.NA;
    const groups = [];
    for (let i = 0; i < vec.length; i += n) {
      const g = vec.slice(i, i + n);
      while (g.length < n) g.push(pad);
      groups.push(g);
    }
    return byRows ? groups : transpose(groups);
  }
  def('WRAPROWS', function (a) { return wrap(a, true); }, { min: 2, max: 3 });
  def('WRAPCOLS', function (a) { return wrap(a, false); }, { min: 2, max: 3 });

  def('EXPAND', function (a) {
    const m = mat(a[0]);
    const R = m.length, C = m[0].length;
    const r = given(a, 1) ? Math.trunc(num(a[1])) : R;
    const c = given(a, 2) ? Math.trunc(num(a[2])) : C;
    if (r < R || c < C) throw Err.VALUE;
    checkSize(r, c);
    const pad = given(a, 3) ? FH.scalarOrValue(a[3]) : Err.NA;
    const out = fill(r, c, pad);
    for (let i = 0; i < R; i++) for (let j = 0; j < C; j++) out[i][j] = m[i][j];
    return out;
  }, { min: 2, max: 4 });

  // =====================================================================
  // LAMBDA and helpers
  // =====================================================================
  function isLambda(v) { return !!(v && typeof v === 'object' && v.lambda === true); }
  OX.isLambda = isLambda;

  def('LAMBDA', function (nodes, ctx, wb) {
    if (nodes.length < 1 || nodes.length > 254) return Err.VALUE;
    const params = [];
    for (let i = 0; i < nodes.length - 1; i++) {
      const n = nodes[i];
      if (n.t !== 'name' || n.sheet) return Err.VALUE;
      const up = n.name.toUpperCase();
      if (params.indexOf(up) >= 0) return Err.VALUE;
      params.push(up);
    }
    return { lambda: true, params: params, body: nodes[nodes.length - 1], vars: ctx.vars || null, ctx: ctx, wb: wb };
  }, { lazy: true });

  /** Invoke a lambda value with already-evaluated argument values. Returns the raw result (may be a Ref/array). */
  OX.callLambda = function (lam, args) {
    if (!isLambda(lam)) return Err.VALUE;
    if (args.length > lam.params.length) return Err.VALUE;
    const scope = { map: {}, parent: lam.vars };
    for (let i = 0; i < lam.params.length; i++) scope.map[lam.params[i]] = i < args.length ? args[i] : MISSING;
    const c2 = Object.assign({}, lam.ctx, { vars: scope });
    const wb = lam.wb;
    wb._lambdaDepth = (wb._lambdaDepth || 0) + 1;
    try {
      if (wb._lambdaDepth > 1000) return Err.NUM; // runaway recursion
      return wb.eval(lam.body, c2);
    } catch (e) {
      if (e instanceof OX.FormulaError) return e;
      if (e instanceof RangeError) return Err.NUM;
      throw e;
    } finally {
      wb._lambdaDepth--;
    }
  };

  function lambdaArg(v, nParams) {
    if (!isLambda(v)) { if (v instanceof OX.FormulaError) throw v; throw Err.VALUE; }
    if (nParams !== undefined && v.params.length !== nParams) throw Err.VALUE;
    return v;
  }
  /** Lambda result as a single value for an element of MAP/SCAN/BYROW/... (nested arrays -> #CALC!). */
  function elementValue(v) {
    if (v instanceof OX.Ref) {
      if (!v.isCell()) return Err.CALC;
      v = v.sheet.wb.cellValue(v.sheet, v.r1, v.c1);
    } else if (Array.isArray(v)) {
      if (v.length !== 1 || v[0].length !== 1) return Err.CALC;
      v = v[0][0];
    }
    if (v === MISSING || v === undefined) return null;
    if (isLambda(v)) return Err.CALC;
    return v;
  }
  /** Element accessor for MAP/REDUCE/SCAN: refs yield single-cell refs, arrays yield values. */
  function source(v) {
    noErr(v);
    if (v instanceof OX.Ref) {
      const m = FH.matrix(v); // trimmed to the used area for whole-column refs
      return {
        R: m.length, C: m[0].length,
        at: function (i, j) { return new OX.Ref(v.sheet, v.r1 + i, v.c1 + j, v.r1 + i, v.c1 + j); },
        row: function (i) { return new OX.Ref(v.sheet, v.r1 + i, v.c1, v.r1 + i, v.c1 + m[0].length - 1); },
        col: function (j) { return new OX.Ref(v.sheet, v.r1, v.c1 + j, v.r1 + m.length - 1, v.c1 + j); }
      };
    }
    const m = FH.matrix(v);
    return {
      R: m.length, C: m[0].length,
      at: function (i, j) { return m[i][j]; },
      row: function (i) { return [m[i].slice()]; },
      col: function (j) { return m.map(function (r) { return [r[j]]; }); }
    };
  }

  def('MAP', function (a) {
    if (a.length < 2) throw Err.VALUE;
    const lam = lambdaArg(a[a.length - 1], a.length - 1);
    const srcs = a.slice(0, -1).map(source);
    const R = Math.max.apply(null, srcs.map(function (s) { return s.R; }));
    const C = Math.max.apply(null, srcs.map(function (s) { return s.C; }));
    const out = [];
    for (let i = 0; i < R; i++) {
      const row = [];
      for (let j = 0; j < C; j++) {
        const args = srcs.map(function (s) {
          if (s.R === 1 && s.C === 1) return s.at(0, 0);
          if (i >= s.R || j >= s.C) return Err.NA;
          return s.at(i, j);
        });
        row.push(elementValue(OX.callLambda(lam, args)));
      }
      out.push(row);
    }
    return out;
  }, { min: 2 });

  function initial(v) { return v === MISSING ? null : v; }
  def('REDUCE', function (a) {
    const lam = lambdaArg(a[2], 2);
    const s = source(a[1]);
    let acc = initial(a[0]);
    for (let i = 0; i < s.R; i++) for (let j = 0; j < s.C; j++) acc = OX.callLambda(lam, [acc, s.at(i, j)]);
    if (acc === MISSING || acc === undefined) return null;
    return acc;
  }, { min: 3, max: 3 });

  def('SCAN', function (a) {
    const lam = lambdaArg(a[2], 2);
    const s = source(a[1]);
    let acc = initial(a[0]);
    const out = [];
    for (let i = 0; i < s.R; i++) {
      const row = [];
      for (let j = 0; j < s.C; j++) {
        acc = elementValue(OX.callLambda(lam, [acc, s.at(i, j)]));
        row.push(acc);
      }
      out.push(row);
    }
    return out;
  }, { min: 3, max: 3 });

  def('BYROW', function (a) {
    const lam = lambdaArg(a[1], 1);
    const s = source(a[0]);
    const out = [];
    for (let i = 0; i < s.R; i++) out.push([elementValue(OX.callLambda(lam, [s.row(i)]))]);
    return out;
  }, { min: 2, max: 2 });

  def('BYCOL', function (a) {
    const lam = lambdaArg(a[1], 1);
    const s = source(a[0]);
    const row = [];
    for (let j = 0; j < s.C; j++) row.push(elementValue(OX.callLambda(lam, [s.col(j)])));
    return [row];
  }, { min: 2, max: 2 });

  def('MAKEARRAY', function (a) {
    const R = Math.trunc(num(a[0])), C = Math.trunc(num(a[1]));
    const lam = lambdaArg(a[2], 2);
    if (R < 1 || C < 1) throw Err.VALUE;
    checkSize(R, C);
    const out = [];
    for (let i = 0; i < R; i++) {
      const row = [];
      for (let j = 0; j < C; j++) row.push(elementValue(OX.callLambda(lam, [i + 1, j + 1])));
      out.push(row);
    }
    return out;
  }, { min: 3, max: 3 });

  def('ISOMITTED', function (a) { return a[0] === MISSING; }, { min: 1, max: 1 });
})(globalThis.OX = globalThis.OX || {});
