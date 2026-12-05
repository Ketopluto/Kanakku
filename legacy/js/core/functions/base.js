/* Function library foundation: registration, argument helpers, criteria matching,
 * plus core math/aggregate, logical, info and reference functions.
 *
 * Conventions for function implementations (fn(args, ctx)):
 *  - args are raw evaluated values: number | string | boolean | null | FormulaError | OX.MISSING |
 *    OX.Ref (range reference) | 2D array (array value).
 *  - Throw a FormulaError (e.g. `throw OX.Err.VALUE`) to return an error; the engine catches it.
 *  - Return a scalar, a 2D array (spills) or an OX.Ref.
 *  - opts.scalar = true: every argument is dereferenced to a scalar, and the function is automatically
 *    mapped over array/range arguments (Excel dynamic-array lifting). opts.arrayArgs lists argument
 *    indexes excluded from that (passed through raw).
 *  - opts.lazy = true: fn(astNodes, ctx, wb) receives unevaluated AST nodes (for IF, LET, ...).
 */
(function (OX) {
  'use strict';
  const Err = OX.Err;
  const MISSING = OX.MISSING;
  const FH = OX.FH = {};

  FH.def = function (name, fn, opts) {
    OX.Functions[name] = Object.assign({ name: name, fn: fn }, opts || {});
    if (opts && opts.volatile) OX.VOLATILE[name] = true;
  };
  FH.alias = function (alias, name) { OX.Functions[alias] = OX.Functions[name]; };

  FH.isRef = function (v) { return v instanceof OX.Ref; };
  FH.isMissing = function (v) { return v === MISSING || v === undefined; };
  FH.isErr = OX.isErr;

  /** Dereference to a single scalar. Multi-cell ranges -> #VALUE!. Throws errors. */
  FH.scalar = function (v) {
    if (v instanceof OX.Ref) {
      if (!v.isCell()) throw Err.VALUE;
      v = v.sheet.wb.cellValue(v.sheet, v.r1, v.c1);
    } else if (Array.isArray(v)) {
      v = v[0][0];
    }
    if (v instanceof OX.FormulaError) throw v;
    if (v === MISSING) return null;
    return v;
  };
  FH.num = function (v, dflt) {
    if (FH.isMissing(v)) { if (dflt !== undefined) return dflt; return 0; }
    return OX.toNumber(FH.scalar(v));
  };
  FH.int = function (v, dflt) { return Math.trunc(FH.num(v, dflt)); };
  FH.str = function (v, dflt) {
    if (FH.isMissing(v)) return dflt !== undefined ? dflt : '';
    return OX.toText(FH.scalar(v));
  };
  FH.bool = function (v, dflt) {
    if (FH.isMissing(v)) return dflt !== undefined ? dflt : false;
    const s = FH.scalar(v);
    if (s === null) return false;
    return OX.toBool(s);
  };

  /** Any value -> 2D array of values (refs are read; errors stay as values). */
  FH.matrix = function (v) {
    if (v instanceof OX.Ref) return v.sheet.wb.matrix(v);
    if (Array.isArray(v)) return v;
    if (v === MISSING) return [[null]];
    return [[v]];
  };
  FH.dims = function (v) {
    if (v instanceof OX.Ref) return [v.rows, v.cols];
    if (Array.isArray(v)) return [v.length, v[0].length];
    return [1, 1];
  };
  FH.flatten = function (v) {
    const m = FH.matrix(v), out = [];
    for (let i = 0; i < m.length; i++) for (let j = 0; j < m[i].length; j++) out.push(m[i][j]);
    return out;
  };

  /**
   * Iterate values of arguments like SUM does. fn(value, direct) where direct=true for values typed
   * directly as arguments (vs. coming from a range/array). Sparse for large ranges (blanks skipped).
   */
  FH.eachValue = function (args, fn, includeBlanks) {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === MISSING) { fn(null, true); continue; }
      if (a instanceof OX.Ref) {
        if (includeBlanks) {
          const m = a.sheet.wb.matrix(a);
          for (let r = 0; r < m.length; r++) for (let c = 0; c < m[r].length; c++) fn(m[r][c], false, a.r1 + r, a.c1 + c, a.sheet);
        } else {
          a.sheet.wb.forEachValue(a, function (v, r, c) { fn(v, false, r, c, a.sheet); });
        }
      } else if (Array.isArray(a)) {
        for (let r = 0; r < a.length; r++) for (let c = 0; c < a[r].length; c++) { if (includeBlanks || a[r][c] !== null) fn(a[r][c], false); }
      } else fn(a, true);
    }
  };

  /** Collect numbers SUM-style: refs/arrays contribute numbers only; direct args are coerced. Errors throw. */
  FH.numbers = function (args, opts) {
    opts = opts || {};
    const out = [];
    FH.eachValue(args, function (v, direct, r, c, sheet) {
      if (v instanceof OX.FormulaError) throw v;
      if (opts.skipHidden && sheet && sheet.isRowHidden(r)) return;
      if (opts.skipFiltered && sheet && sheet.isRowFiltered(r)) return;
      if (typeof v === 'number') { out.push(v); return; }
      if (direct) {
        if (v === null) { if (opts.directBlankAsZero !== false) out.push(0); return; }
        out.push(OX.toNumber(v));
        return;
      }
      if (opts.textAsZero) {
        if (typeof v === 'string') out.push(0);
        else if (typeof v === 'boolean') out.push(v ? 1 : 0);
      }
    });
    return out;
  };

  // ---------- Criteria (COUNTIF, SUMIF, ...) ----------
  FH.wildcardToRegex = function (pat) {
    let re = '';
    for (let i = 0; i < pat.length; i++) {
      const ch = pat[i];
      if (ch === '~' && i + 1 < pat.length && (pat[i + 1] === '*' || pat[i + 1] === '?' || pat[i + 1] === '~')) { re += '\\' + pat[++i]; continue; }
      if (ch === '*') re += '[\\s\\S]*';
      else if (ch === '?') re += '[\\s\\S]';
      else re += ch.replace(/[.+^${}()|[\]\\\/-]/g, '\\$&');
    }
    return new RegExp('^' + re + '$', 'i');
  };
  FH.hasWildcard = function (s) { return /(^|[^~])[*?]/.test(s); };

  const critCache = new Map();
  /** Build a predicate for an Excel criteria value. */
  FH.criteria = function (crit) {
    crit = FH.scalarOrValue(crit);
    if (typeof crit === 'number') {
      return function (v) {
        if (typeof v === 'number') return OX.numEq(v, crit);
        if (typeof v === 'string') { const n = OX.parseNumberLike(v); return n !== null && OX.numEq(n, crit); }
        return false;
      };
    }
    if (typeof crit === 'boolean') return function (v) { return v === crit; };
    if (crit instanceof OX.FormulaError) return function (v) { return v instanceof OX.FormulaError && v.code === crit.code; };
    if (crit === null) return function (v) { return v === null || v === ''; };
    const s = String(crit);
    if (critCache.has(s)) return critCache.get(s);
    let op = '=', rest = s;
    const m = /^(<=|>=|<>|<|>|=)/.exec(s);
    if (m) { op = m[1]; rest = s.slice(m[1].length); }
    let pred;
    const restU = rest.toUpperCase();
    const numV = rest.trim() === '' ? null : OX.parseNumberLike(rest);
    if (rest === '') {
      if (op === '=') pred = m ? function (v) { return v === null; } : function (v) { return v === null || v === ''; };
      else if (op === '<>') pred = function (v) { return v !== null && v !== ''; };
      else pred = function () { return false; };
    } else if (numV !== null) {
      pred = function (v) {
        let x = v;
        if (typeof x === 'string') { if (op === '=' || op === '<>') { const n = OX.parseNumberLike(x); x = n === null ? x : n; } }
        if (typeof x !== 'number') return op === '<>';
        const c = OX.compare(x, numV);
        return cmpOp(op, c);
      };
    } else if (restU === 'TRUE' || restU === 'FALSE') {
      const b = restU === 'TRUE';
      pred = function (v) { if (typeof v !== 'boolean') return op === '<>'; return cmpOp(op, OX.compare(v, b)); };
    } else if (OX.ERRORS.indexOf(restU) >= 0) {
      pred = function (v) { const eq = v instanceof OX.FormulaError && v.code === restU; return op === '<>' ? !eq : (op === '=' ? eq : false); };
    } else if ((op === '=' || op === '<>') && FH.hasWildcard(rest)) {
      const re = FH.wildcardToRegex(rest);
      pred = function (v) {
        const t = typeof v === 'string' ? re.test(v) : false;
        return op === '=' ? t : !t;
      };
    } else {
      const lit = rest.replace(/~([*?~])/g, '$1').toLowerCase();
      pred = function (v) {
        if (op === '=' || op === '<>') {
          const eq = typeof v === 'string' && v.toLowerCase() === lit;
          return op === '=' ? eq : !eq;
        }
        if (typeof v !== 'string') return false;
        const a = v.toLowerCase();
        return cmpOp(op, a === lit ? 0 : (a < lit ? -1 : 1));
      };
    }
    if (critCache.size > 500) critCache.clear();
    critCache.set(s, pred);
    return pred;
  };
  function cmpOp(op, c) {
    switch (op) {
      case '=': return c === 0; case '<>': return c !== 0; case '<': return c < 0;
      case '>': return c > 0; case '<=': return c <= 0; case '>=': return c >= 0;
    }
    return false;
  }
  FH.scalarOrValue = function (v) {
    if (v instanceof OX.Ref) return v.isCell() ? v.sheet.wb.cellValue(v.sheet, v.r1, v.c1) : v.sheet.wb.cellValue(v.sheet, v.r1, v.c1);
    if (Array.isArray(v)) return v[0][0];
    if (v === MISSING) return null;
    return v;
  };

  /** Matrix for a criteria range. For refs, also returns geometry so sum ranges can be aligned. */
  FH.rangeMatrix = function (v) {
    if (v instanceof OX.Ref) {
      return { m: v.sheet.wb.matrix(v), ref: v };
    }
    if (Array.isArray(v)) return { m: v, ref: null };
    throw Err.VALUE;
  };
  /** Value at offset (i,j) of a ref/array, honouring Excel's "sum range takes the shape of criteria range" rule */
  FH.valueAt = function (v, i, j) {
    if (v instanceof OX.Ref) {
      const r = v.r1 + i, c = v.c1 + j;
      if (r >= OX.MAX_ROWS || c >= OX.MAX_COLS) return null;
      return v.sheet.wb.cellValue(v.sheet, r, c);
    }
    if (Array.isArray(v)) return v[i] && v[i][j] !== undefined ? v[i][j] : null;
    return null;
  };

  /** Evaluate (criteria_range, criteria) pairs -> boolean matrix of matches (dims of first range). */
  FH.multiCriteria = function (pairs, R, C) {
    const mask = [];
    for (let i = 0; i < R; i++) { mask.push(new Array(C).fill(true)); }
    for (let p = 0; p < pairs.length; p++) {
      const range = pairs[p][0], pred = FH.criteria(pairs[p][1]);
      const d = FH.dims(range);
      if (d[0] !== R || d[1] !== C) throw Err.VALUE;
      const m = FH.matrix(range);
      for (let i = 0; i < R; i++) for (let j = 0; j < C; j++) {
        if (!mask[i][j]) continue;
        const v = m[i] ? m[i][j] : null;
        if (!pred(v === undefined ? null : v)) mask[i][j] = false;
      }
    }
    return mask;
  };

  FH.toArray2 = function (v) { return Array.isArray(v) ? v : [[v]]; };
  FH.checkNum = function (x) { if (typeof x !== 'number' || !isFinite(x)) throw Err.NUM; return x; };

  const def = FH.def;
  const num = FH.num, str = FH.str, bool = FH.bool;

  // =====================================================================
  // Math & aggregates (core)
  // =====================================================================
  def('SUM', function (args) {
    let s = 0;
    FH.numbers(args).forEach(function (x) { s += x; });
    return s;
  }, { min: 1 });
  def('PRODUCT', function (args) {
    const xs = FH.numbers(args);
    if (!xs.length) return 0;
    return xs.reduce(function (a, b) { return a * b; }, 1);
  }, { min: 1 });
  def('AVERAGE', function (args) {
    const xs = FH.numbers(args);
    if (!xs.length) throw Err.DIV0;
    let s = 0; xs.forEach(function (x) { s += x; });
    return s / xs.length;
  }, { min: 1 });
  def('MIN', function (args) { const xs = FH.numbers(args); return xs.length ? xs.reduce(function (a, b) { return b < a ? b : a; }) : 0; }, { min: 1 });
  def('MAX', function (args) { const xs = FH.numbers(args); return xs.length ? xs.reduce(function (a, b) { return b > a ? b : a; }) : 0; }, { min: 1 });
  def('COUNT', function (args) {
    let n = 0;
    FH.eachValue(args, function (v, direct) {
      if (typeof v === 'number') n++;
      else if (direct && (typeof v === 'boolean' || (typeof v === 'string' && OX.parseNumberLike(v) !== null))) n++;
    });
    return n;
  }, { min: 1 });
  def('COUNTA', function (args) {
    let n = 0;
    FH.eachValue(args, function (v, direct) { if (v !== null || direct) n++; });
    return n;
  }, { min: 1 });
  def('COUNTBLANK', function (args) {
    const a = args[0];
    if (!(a instanceof OX.Ref) && !Array.isArray(a)) throw Err.VALUE;
    const d = FH.dims(a);
    let nonBlank = 0;
    FH.eachValue([a], function (v) { if (v !== null && v !== '') nonBlank++; });
    return d[0] * d[1] - nonBlank;
  }, { min: 1, max: 1 });

  def('ABS', function (a) { return Math.abs(num(a[0])); }, { scalar: true, min: 1, max: 1 });
  def('SIGN', function (a) { const x = num(a[0]); return x > 0 ? 1 : x < 0 ? -1 : 0; }, { scalar: true, min: 1, max: 1 });
  def('INT', function (a) { return Math.floor(num(a[0])); }, { scalar: true, min: 1, max: 1 });
  def('TRUNC', function (a) {
    const x = num(a[0]), d = FH.int(a[1], 0);
    const f = Math.pow(10, d);
    const r = Math.trunc(OX.round15(x * f)) / f;
    return r;
  }, { scalar: true, min: 1, max: 2 });
  def('ROUND', function (a) { return OX.roundHalfAway(num(a[0]), FH.int(a[1])); }, { scalar: true, min: 2, max: 2 });
  def('ROUNDUP', function (a) {
    const x = num(a[0]), d = FH.int(a[1]);
    const f = Math.pow(10, d);
    const y = OX.round15(Math.abs(x) * f);
    return Math.sign(x) * Math.ceil(y) / f;
  }, { scalar: true, min: 2, max: 2 });
  def('ROUNDDOWN', function (a) {
    const x = num(a[0]), d = FH.int(a[1]);
    const f = Math.pow(10, d);
    const y = OX.round15(Math.abs(x) * f);
    return Math.sign(x) * Math.floor(y) / f;
  }, { scalar: true, min: 2, max: 2 });
  def('MOD', function (a) {
    const n = num(a[0]), d = num(a[1]);
    if (d === 0) throw Err.DIV0;
    const r = n - d * Math.floor(n / d);
    return OX.round15(r) === OX.round15(d) ? 0 : r;
  }, { scalar: true, min: 2, max: 2 });
  def('POWER', function (a) { return OX.binaryOp('^', num(a[0]), num(a[1])); }, { scalar: true, min: 2, max: 2 });
  def('SQRT', function (a) { const x = num(a[0]); if (x < 0) throw Err.NUM; return Math.sqrt(x); }, { scalar: true, min: 1, max: 1 });
  def('PI', function () { return Math.PI; }, { min: 0, max: 0 });

  def('SUMPRODUCT', function (args) {
    const ms = args.map(function (a) {
      if (a instanceof OX.FormulaError) throw a;
      return FH.matrix(a);
    });
    const R = ms[0].length, C = ms[0][0].length;
    ms.forEach(function (m) { if (m.length !== R || m[0].length !== C) throw Err.VALUE; });
    let s = 0;
    for (let i = 0; i < R; i++) for (let j = 0; j < C; j++) {
      let p = 1;
      for (let k = 0; k < ms.length; k++) {
        const v = ms[k][i][j];
        if (v instanceof OX.FormulaError) throw v;
        p *= typeof v === 'number' ? v : 0;
      }
      s += p;
    }
    return s;
  }, { min: 1 });

  // ----- conditional aggregates -----
  function ifAggregate(args, kind) {
    // SUMIF(range, criteria, [sum_range]) / COUNTIF(range, criteria) / AVERAGEIF
    const range = args[0];
    if (!(range instanceof OX.Ref) && !Array.isArray(range)) throw Err.VALUE;
    const pred = FH.criteria(args[1]);
    const m = FH.matrix(range);
    const sumR = args[2] && args[2] !== MISSING ? args[2] : range;
    let s = 0, n = 0;
    for (let i = 0; i < m.length; i++) for (let j = 0; j < m[i].length; j++) {
      if (!pred(m[i][j])) continue;
      if (kind === 'count') { n++; continue; }
      const v = FH.valueAt(sumR, i, j);
      if (v instanceof OX.FormulaError) throw v;
      if (typeof v === 'number') { s += v; n++; }
    }
    if (kind === 'count') {
      // blanks beyond the trimmed used range also match blank criteria
      const d = FH.dims(range);
      const seen = m.length * (m[0] ? m[0].length : 0);
      if (d[0] * d[1] > seen && pred(null)) n += d[0] * d[1] - seen;
      return n;
    }
    if (kind === 'avg') { if (!n) throw Err.DIV0; return s / n; }
    return s;
  }
  def('SUMIF', function (a) { return ifAggregate(a, 'sum'); }, { min: 2, max: 3 });
  def('COUNTIF', function (a) { return ifAggregate(a, 'count'); }, { min: 2, max: 2 });
  def('AVERAGEIF', function (a) { return ifAggregate(a, 'avg'); }, { min: 2, max: 3 });

  function ifsAggregate(args, kind, offset) {
    // kind: sum/avg/max/min (target first), count (pairs only)
    const target = offset ? args[0] : null;
    const rest = args.slice(offset);
    if (rest.length < 2 || rest.length % 2) throw Err.VALUE;
    const pairs = [];
    for (let i = 0; i < rest.length; i += 2) {
      if (!(rest[i] instanceof OX.Ref) && !Array.isArray(rest[i])) throw Err.VALUE;
      pairs.push([rest[i], rest[i + 1]]);
    }
    const d = FH.dims(target || pairs[0][0]);
    let R = d[0], C = d[1];
    // trim huge whole-column ranges to used area for performance
    const tm = target ? FH.matrix(target) : FH.matrix(pairs[0][0]);
    const Rt = Math.min(R, tm.length), Ct = Math.min(C, tm[0] ? tm[0].length : C);
    pairs.forEach(function (p) { const pd = FH.dims(p[0]); if (pd[0] !== R || pd[1] !== C) throw Err.VALUE; });
    const preds = pairs.map(function (p) { return FH.criteria(p[1]); });
    const mats = pairs.map(function (p) { return FH.matrix(p[0]); });
    let s = 0, n = 0, best = null;
    const rows = kind === 'count' ? Math.max.apply(null, mats.map(function (m) { return m.length; }).concat([Rt])) : Rt;
    let counted = 0;
    for (let i = 0; i < rows; i++) for (let j = 0; j < (kind === 'count' ? C : Ct); j++) {
      counted++;
      let ok = true;
      for (let p = 0; p < preds.length && ok; p++) {
        const row = mats[p][i];
        const v = row ? (row[j] === undefined ? null : row[j]) : null;
        if (!preds[p](v)) ok = false;
      }
      if (!ok) continue;
      if (kind === 'count') { n++; continue; }
      const v = tm[i][j];
      if (v instanceof OX.FormulaError) throw v;
      if (typeof v !== 'number') continue;
      n++; s += v;
      if (best === null || (kind === 'max' ? v > best : v < best)) best = v;
    }
    if (kind === 'count') {
      const total = R * C;
      if (total > counted && preds.every(function (p) { return p(null); })) n += total - counted;
      return n;
    }
    if (kind === 'avg') { if (!n) throw Err.DIV0; return s / n; }
    if (kind === 'max' || kind === 'min') return best === null ? 0 : best;
    return s;
  }
  def('SUMIFS', function (a) { return ifsAggregate(a, 'sum', 1); }, { min: 3 });
  def('AVERAGEIFS', function (a) { return ifsAggregate(a, 'avg', 1); }, { min: 3 });
  def('MAXIFS', function (a) { return ifsAggregate(a, 'max', 1); }, { min: 3 });
  def('MINIFS', function (a) { return ifsAggregate(a, 'min', 1); }, { min: 3 });
  def('COUNTIFS', function (a) { return ifsAggregate(a, 'count', 0); }, { min: 2 });

  // =====================================================================
  // Logical
  // =====================================================================
  function evalArg(wb, node, ctx) { return wb.eval(node, ctx); }

  def('IF', function (nodes, ctx, wb) {
    if (nodes.length < 1 || nodes.length > 3) return Err.VALUE;
    let c = wb.deref(evalArg(wb, nodes[0], ctx));
    const pick = function (cond) {
      if (cond instanceof OX.FormulaError) return cond;
      let t;
      try { t = cond === MISSING || cond === null ? false : OX.toBool(cond); } catch (e) { return e; }
      if (t) return nodes.length > 1 ? (nodes[1].t === 'missing' ? 0 : evalArg(wb, nodes[1], ctx)) : true;
      return nodes.length > 2 ? (nodes[2].t === 'missing' ? 0 : evalArg(wb, nodes[2], ctx)) : false;
    };
    if (Array.isArray(c)) {
      return c.map(function (row) {
        return row.map(function (x) {
          let v = wb.deref(pick(x));
          if (Array.isArray(v)) v = v[0][0];
          return v;
        });
      });
    }
    return pick(c);
  }, { lazy: true });

  def('IFS', function (nodes, ctx, wb) {
    if (nodes.length < 2 || nodes.length % 2) return Err.VALUE;
    for (let i = 0; i < nodes.length; i += 2) {
      const c = FH.scalar(wb.deref(evalArg(wb, nodes[i], ctx)));
      if (OX.toBool(c)) return evalArg(wb, nodes[i + 1], ctx);
    }
    return Err.NA;
  }, { lazy: true });

  def('IFERROR', function (nodes, ctx, wb) {
    if (nodes.length !== 2) return Err.VALUE;
    const v = wb.deref(evalArg(wb, nodes[0], ctx));
    if (Array.isArray(v)) {
      let alt = null;
      return v.map(function (row) { return row.map(function (x) {
        if (x instanceof OX.FormulaError) { if (alt === null) alt = FH.scalarOrValue(wb.deref(evalArg(wb, nodes[1], ctx))); return alt; }
        return x;
      }); });
    }
    if (v instanceof OX.FormulaError) return nodes[1].t === 'missing' ? 0 : evalArg(wb, nodes[1], ctx);
    return v;
  }, { lazy: true });
  def('IFNA', function (nodes, ctx, wb) {
    if (nodes.length !== 2) return Err.VALUE;
    const v = wb.deref(evalArg(wb, nodes[0], ctx));
    if (Array.isArray(v)) {
      let alt = null;
      return v.map(function (row) { return row.map(function (x) {
        if (x instanceof OX.FormulaError && x.code === '#N/A') { if (alt === null) alt = FH.scalarOrValue(wb.deref(evalArg(wb, nodes[1], ctx))); return alt; }
        return x;
      }); });
    }
    if (v instanceof OX.FormulaError && v.code === '#N/A') return nodes[1].t === 'missing' ? 0 : evalArg(wb, nodes[1], ctx);
    return v;
  }, { lazy: true });

  function logicalValues(args) {
    const out = [];
    FH.eachValue(args, function (v, direct) {
      if (v instanceof OX.FormulaError) throw v;
      if (typeof v === 'boolean') out.push(v);
      else if (typeof v === 'number') out.push(v !== 0);
      else if (direct && typeof v === 'string') out.push(OX.toBool(v));
      else if (direct && v === null) out.push(false);
    });
    if (!out.length) throw Err.VALUE;
    return out;
  }
  def('AND', function (a) { return logicalValues(a).every(function (x) { return x; }); }, { min: 1 });
  def('OR', function (a) { return logicalValues(a).some(function (x) { return x; }); }, { min: 1 });
  def('XOR', function (a) { return logicalValues(a).filter(function (x) { return x; }).length % 2 === 1; }, { min: 1 });
  def('NOT', function (a) { return !bool(a[0]); }, { scalar: true, min: 1, max: 1 });
  def('TRUE', function () { return true; }, { min: 0, max: 0 });
  def('FALSE', function () { return false; }, { min: 0, max: 0 });

  def('SWITCH', function (nodes, ctx, wb) {
    if (nodes.length < 3) return Err.VALUE;
    const v = FH.scalar(wb.deref(evalArg(wb, nodes[0], ctx)));
    let i = 1;
    for (; i + 1 < nodes.length; i += 2) {
      const c = FH.scalar(wb.deref(evalArg(wb, nodes[i], ctx)));
      if (OX.compare(v, c) === 0 && OX.typeRank(v === null ? 0 : v) === OX.typeRank(c === null ? 0 : c)) return evalArg(wb, nodes[i + 1], ctx);
    }
    if (i < nodes.length) return evalArg(wb, nodes[i], ctx);
    return Err.NA;
  }, { lazy: true });

  def('CHOOSE', function (nodes, ctx, wb) {
    if (nodes.length < 2) return Err.VALUE;
    const idx = wb.deref(evalArg(wb, nodes[0], ctx));
    if (Array.isArray(idx)) {
      return idx.map(function (row) { return row.map(function (x) {
        const i = Math.trunc(OX.toNumber(x));
        if (i < 1 || i >= nodes.length) return Err.VALUE;
        return FH.scalarOrValue(wb.deref(evalArg(wb, nodes[i], ctx)));
      }); });
    }
    if (idx instanceof OX.FormulaError) return idx;
    const i = Math.trunc(OX.toNumber(idx));
    if (i < 1 || i >= nodes.length) return Err.VALUE;
    return evalArg(wb, nodes[i], ctx);
  }, { lazy: true });

  def('LET', function (nodes, ctx, wb) {
    if (nodes.length < 3 || nodes.length % 2 === 0) return Err.VALUE;
    const scope = { map: {}, parent: ctx.vars || null };
    const c2 = Object.assign({}, ctx, { vars: scope });
    for (let i = 0; i < nodes.length - 1; i += 2) {
      if (nodes[i].t !== 'name') return Err.VALUE;
      scope.map[nodes[i].name.toUpperCase()] = evalArg(wb, nodes[i + 1], c2);
    }
    return evalArg(wb, nodes[nodes.length - 1], c2);
  }, { lazy: true });

  // =====================================================================
  // Information
  // =====================================================================
  function rawScalar(v) {
    if (v instanceof OX.Ref) return v.sheet.wb.cellValue(v.sheet, v.r1, v.c1);
    if (Array.isArray(v)) return v[0][0];
    if (v === MISSING) return null;
    return v;
  }
  const isFn = function (test) {
    return function (a) { return test(a[0]); };
  };
  def('ISBLANK', isFn(function (v) { return v === null; }), { scalar: true, min: 1, max: 1 });
  def('ISNUMBER', isFn(function (v) { return typeof v === 'number'; }), { scalar: true, min: 1, max: 1 });
  def('ISTEXT', isFn(function (v) { return typeof v === 'string'; }), { scalar: true, min: 1, max: 1 });
  def('ISNONTEXT', isFn(function (v) { return typeof v !== 'string'; }), { scalar: true, min: 1, max: 1 });
  def('ISLOGICAL', isFn(function (v) { return typeof v === 'boolean'; }), { scalar: true, min: 1, max: 1 });
  def('ISERROR', isFn(function (v) { return v instanceof OX.FormulaError; }), { scalar: true, min: 1, max: 1 });
  def('ISERR', isFn(function (v) { return v instanceof OX.FormulaError && v.code !== '#N/A'; }), { scalar: true, min: 1, max: 1 });
  def('ISNA', isFn(function (v) { return v instanceof OX.FormulaError && v.code === '#N/A'; }), { scalar: true, min: 1, max: 1 });
  def('ISEVEN', function (a) { return Math.trunc(num(a[0])) % 2 === 0; }, { scalar: true, min: 1, max: 1 });
  def('ISODD', function (a) { return Math.abs(Math.trunc(num(a[0])) % 2) === 1; }, { scalar: true, min: 1, max: 1 });
  def('ISREF', function (a) { return a[0] instanceof OX.Ref; }, { min: 1, max: 1 });
  def('ISFORMULA', function (a) {
    const r = a[0];
    if (!(r instanceof OX.Ref)) throw Err.VALUE;
    const c = r.sheet.getCell(r.r1, r.c1);
    return !!(c && c.f);
  }, { min: 1, max: 1 });
  def('NA', function () { return Err.NA; }, { min: 0, max: 0 });
  def('ERROR.TYPE', function (a) {
    const v = rawScalar(a[0]);
    if (v instanceof OX.FormulaError) return OX.ERROR_TYPE_NUM[v.code] || Err.NA;
    return Err.NA;
  }, { min: 1, max: 1 });
  def('TYPE', function (a) {
    const v = a[0];
    if (Array.isArray(v) || (v instanceof OX.Ref && !v.isCell())) return 64;
    const s = rawScalar(v);
    if (typeof s === 'number' || s === null) return 1;
    if (typeof s === 'string') return 2;
    if (typeof s === 'boolean') return 4;
    if (s instanceof OX.FormulaError) return 16;
    return 1;
  }, { min: 1, max: 1 });
  def('N', function (a) {
    const v = rawScalar(a[0]);
    if (v instanceof OX.FormulaError) throw v;
    if (typeof v === 'number') return v;
    if (typeof v === 'boolean') return v ? 1 : 0;
    return 0;
  }, { min: 1, max: 1 });

  // =====================================================================
  // Reference
  // =====================================================================
  def('ROW', function (a, ctx) {
    if (!a.length || a[0] === MISSING) return ctx.row + 1;
    const r = a[0];
    if (!(r instanceof OX.Ref)) throw Err.VALUE;
    if (r.rows === 1) return r.r1 + 1;
    const out = [];
    for (let i = r.r1; i <= r.r2; i++) out.push([i + 1]);
    return out;
  }, { min: 0, max: 1 });
  def('COLUMN', function (a, ctx) {
    if (!a.length || a[0] === MISSING) return ctx.col + 1;
    const r = a[0];
    if (!(r instanceof OX.Ref)) throw Err.VALUE;
    if (r.cols === 1) return r.c1 + 1;
    const row = [];
    for (let i = r.c1; i <= r.c2; i++) row.push(i + 1);
    return [row];
  }, { min: 0, max: 1 });
  // A1# — the spill range of the dynamic array anchored at a cell
  def('ANCHORARRAY', function (a) {
    const r = a[0];
    if (!(r instanceof OX.Ref) || !r.isCell()) throw Err.REF;
    const wb = r.sheet.wb;
    wb.cellValue(r.sheet, r.r1, r.c1); // make sure the anchor is calculated
    const cell = r.sheet.getCell(r.r1, r.c1);
    if (!cell || !cell.f || !cell.arr) throw Err.REF;
    return new OX.Ref(r.sheet, r.r1, r.c1, r.r1 + cell.arr.length - 1, r.c1 + cell.arr[0].length - 1);
  }, { min: 1, max: 1 });

  def('ROWS', function (a) { if (a[0] instanceof OX.FormulaError) throw a[0]; return FH.dims(a[0])[0]; }, { min: 1, max: 1 });
  def('COLUMNS', function (a) { if (a[0] instanceof OX.FormulaError) throw a[0]; return FH.dims(a[0])[1]; }, { min: 1, max: 1 });

  def('INDEX', function (a) {
    const src = a[0];
    if (src instanceof OX.FormulaError) throw src;
    const d = FH.dims(src);
    let r = FH.isMissing(a[1]) ? 0 : FH.int(a[1]);
    let c = FH.isMissing(a[2]) ? 0 : FH.int(a[2]);
    if (r < 0 || c < 0) throw Err.VALUE;
    // single row/column vector with one index -> index along the vector
    if (a.length === 2 || FH.isMissing(a[2])) {
      if (d[0] === 1 && d[1] > 1) { c = r; r = 0; if (a.length === 2) { /* INDEX(row, n) */ } }
    }
    if (r > d[0] || c > d[1]) throw Err.REF;
    if (src instanceof OX.Ref) {
      const sh = src.sheet;
      if (r === 0 && c === 0) return src;
      if (r === 0) return new OX.Ref(sh, src.r1, src.c1 + c - 1, src.r2, src.c1 + c - 1);
      if (c === 0) {
        if (d[1] === 1) return new OX.Ref(sh, src.r1 + r - 1, src.c1, src.r1 + r - 1, src.c1);
        return new OX.Ref(sh, src.r1 + r - 1, src.c1, src.r1 + r - 1, src.c2);
      }
      return new OX.Ref(sh, src.r1 + r - 1, src.c1 + c - 1, src.r1 + r - 1, src.c1 + c - 1);
    }
    const m = FH.matrix(src);
    if (r === 0 && c === 0) return m;
    if (r === 0) return m.map(function (row) { return [row[c - 1]]; });
    if (c === 0) return d[1] === 1 ? m[r - 1][0] : [m[r - 1].slice()];
    return m[r - 1][c - 1];
  }, { min: 2, max: 4 });

  // Exact/approximate lookup helpers shared by MATCH/VLOOKUP/HLOOKUP/XLOOKUP
  FH.lookupEq = function (needle, v) {
    if (v === null || v === undefined) return false;
    if (typeof needle === 'string' && typeof v === 'string') return needle.toLowerCase() === v.toLowerCase();
    if (typeof needle !== typeof v) return false;
    return OX.compare(needle, v) === 0;
  };
  /** Binary search approximate match on sorted ascending vector: largest value <= needle. Returns index or -1. */
  FH.approxAsc = function (vec, needle) {
    let lo = 0, hi = vec.length - 1, ans = -1;
    const t = OX.typeRank(needle);
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      let v = vec[mid];
      // skip blanks / other types by linear probing (Excel behaviour approximated)
      let m = mid;
      while (m <= hi && (vec[m] === null || OX.typeRank(vec[m]) !== t)) m++;
      if (m > hi) { hi = mid - 1; continue; }
      v = vec[m];
      const c = OX.compare(v, needle);
      if (c <= 0) { ans = m; lo = m + 1; } else hi = mid - 1;
    }
    return ans;
  };
  FH.matchIndex = function (vec, needle, type) {
    if (type === 0) {
      if (typeof needle === 'string' && FH.hasWildcard(needle)) {
        const re = FH.wildcardToRegex(needle);
        for (let i = 0; i < vec.length; i++) if (typeof vec[i] === 'string' && re.test(vec[i])) return i;
        return -1;
      }
      for (let i = 0; i < vec.length; i++) if (FH.lookupEq(needle, vec[i])) return i;
      return -1;
    }
    if (type > 0) return FH.approxAsc(vec, needle);
    // descending: smallest value >= needle
    let ans = -1;
    for (let i = 0; i < vec.length; i++) {
      const v = vec[i];
      if (v === null || OX.typeRank(v) !== OX.typeRank(needle)) continue;
      if (OX.compare(v, needle) >= 0) ans = i; else break;
    }
    return ans;
  };

  def('MATCH', function (a) {
    const needle = FH.scalar(a[0]);
    const type = a.length > 2 ? (a[2] === MISSING ? 0 : Math.sign(FH.num(a[2]))) : 1;
    const d = FH.dims(a[1]);
    if (d[0] > 1 && d[1] > 1) throw Err.NA;
    const vec = FH.flatten(a[1]);
    const i = FH.matchIndex(vec, needle === null ? 0 : needle, type);
    if (i < 0) throw Err.NA;
    return i + 1;
  }, { min: 2, max: 3, scalar: true, arrayArgs: [1] });

  function vhlookup(a, vertical) {
    const needle = FH.scalar(a[0]);
    const table = a[1];
    if (table instanceof OX.FormulaError) throw table;
    const idx = FH.int(a[2]);
    const approx = a.length > 3 ? (a[3] === MISSING ? false : FH.bool(a[3])) : true;
    const d = FH.dims(table);
    if (idx < 1) throw Err.VALUE;
    if (idx > (vertical ? d[1] : d[0])) throw Err.REF;
    let vec;
    if (table instanceof OX.Ref) {
      const sub = vertical ? new OX.Ref(table.sheet, table.r1, table.c1, table.r2, table.c1) : new OX.Ref(table.sheet, table.r1, table.c1, table.r1, table.c2);
      vec = FH.flatten(sub);
    } else {
      const m = FH.matrix(table);
      vec = vertical ? m.map(function (r) { return r[0]; }) : m[0].slice();
    }
    const i = FH.matchIndex(vec, needle === null ? 0 : needle, approx ? 1 : 0);
    if (i < 0) throw Err.NA;
    if (table instanceof OX.Ref) {
      const wb = table.sheet.wb;
      return vertical ? wb.cellValue(table.sheet, table.r1 + i, table.c1 + idx - 1) : wb.cellValue(table.sheet, table.r1 + idx - 1, table.c1 + i);
    }
    const m = FH.matrix(table);
    return vertical ? m[i][idx - 1] : m[idx - 1][i];
  }
  def('VLOOKUP', function (a) { return vhlookup(a, true); }, { min: 3, max: 4, scalar: true, arrayArgs: [1] });
  def('HLOOKUP', function (a) { return vhlookup(a, false); }, { min: 3, max: 4, scalar: true, arrayArgs: [1] });
})(globalThis.OX = globalThis.OX || {});
