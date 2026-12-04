/* Database functions: DSUM, DAVERAGE, DCOUNT, DCOUNTA, DGET, DMAX, DMIN, DPRODUCT, DSTDEV, DSTDEVP, DVAR, DVARP.
 *
 * DFUNC(database, field, criteria) with Excel criteria-range semantics:
 *  - database: a range whose first row holds the column labels; each following row is a record.
 *  - field: a column label (case-insensitive) or a 1-based column index. DCOUNT/DCOUNTA may omit it.
 *  - criteria: a range whose first row holds labels and each following row a set of conditions.
 *    Conditions in one row are ANDed; rows are ORed. A blank criteria cell imposes no condition.
 *    Text without an operator matches values that BEGIN with it ("Dav" matches "David"); "=Dav" (typed as
 *    ="=Dav") matches exactly; comparison operators, wildcards (* ? ~) and blanks ("=" / "<>") work as in
 *    COUNTIF. Computed criteria: a criteria cell holding a formula under a label that is blank or isn't a
 *    database column is evaluated once per record, with its relative references shifted from the first
 *    record row to the record being tested (TRUE keeps the record).
 */
(function (OX) {
  'use strict';
  const FH = OX.FH, Err = OX.Err, MISSING = OX.MISSING;

  function labelOf(v) { return v === null || v === undefined ? '' : String(v instanceof OX.FormulaError ? v.code : v).trim().toLowerCase(); }

  /** Predicate for a single (non-computed) criteria value. Returns null for "no condition". */
  function cellPredicate(v) {
    if (v === null || v === undefined || v === '') return null;
    if (typeof v === 'number' || typeof v === 'boolean' || v instanceof OX.FormulaError) return FH.criteria(v);
    const s = String(v);
    if (/^(<=|>=|<>|<|>|=)/.test(s)) return FH.criteria(s);
    const up = s.trim().toUpperCase();
    if (OX.parseNumberLike(s) !== null || up === 'TRUE' || up === 'FALSE' || OX.ERRORS.indexOf(up) >= 0) return FH.criteria(s);
    // plain text: "begins with" (a trailing unescaped ~ would escape our *, so keep it literal)
    const pat = /(^|[^~])~$/.test(s) ? s + '~*' : s;
    const re = FH.wildcardToRegex(pat + '*');
    return function (x) { return typeof x === 'string' && re.test(x); };
  }

  function parseDatabase(db) {
    if (!(db instanceof OX.Ref) && !Array.isArray(db)) throw Err.VALUE;
    const m = FH.matrix(db);
    if (!m.length) throw Err.VALUE;
    return { labels: m[0].map(labelOf), rows: m.slice(1), ref: db instanceof OX.Ref ? db : null };
  }

  function fieldIndex(dbi, field, optional) {
    if (FH.isMissing(field)) { if (optional) return -1; throw Err.VALUE; }
    const f = FH.scalarOrValue(field);
    if (f instanceof OX.FormulaError) throw f;
    if (typeof f === 'number' || typeof f === 'boolean') {
      const i = Math.trunc(Number(f));
      if (i < 1 || i > dbi.labels.length) throw Err.VALUE;
      return i - 1;
    }
    if (f === null) { if (optional) return -1; throw Err.VALUE; }
    const i = dbi.labels.indexOf(labelOf(f));
    if (i < 0) throw Err.VALUE;
    return i;
  }

  /** Build a record filter (rowIndex, rowValues) -> bool from the criteria range. */
  function buildFilter(dbi, crit, ctx) {
    if (!(crit instanceof OX.Ref) && !Array.isArray(crit)) throw Err.VALUE;
    const m = FH.matrix(crit);
    if (m.length < 2) throw Err.VALUE;
    const labels = m[0].map(labelOf);
    const critRef = crit instanceof OX.Ref ? crit : null;
    const wb = ctx && ctx.wb;
    const rows = [];
    for (let i = 1; i < m.length; i++) {
      const conds = [];
      for (let j = 0; j < labels.length; j++) {
        const col = labels[j] === '' ? -1 : dbi.labels.indexOf(labels[j]);
        const cell = critRef ? critRef.sheet.getCell(critRef.r1 + i, critRef.c1 + j) : null;
        if (col < 0 && cell && cell.f && dbi.ref && wb) {
          // computed criteria: re-evaluate the formula for each record, shifting relative refs
          conds.push({ computed: true, ast: cell.f, sheet: critRef.sheet, r: critRef.r1 + i, c: critRef.c1 + j });
          continue;
        }
        const pred = cellPredicate(m[i][j]);
        if (!pred) continue;
        if (col < 0) { conds.push({ never: true }); continue; }
        conds.push({ col: col, pred: pred });
      }
      rows.push(conds);
    }
    return function (k, rec) {
      for (let i = 0; i < rows.length; i++) {
        const conds = rows[i];
        let ok = true;
        for (let q = 0; q < conds.length && ok; q++) {
          const cd = conds[q];
          if (cd.never) ok = false;
          else if (cd.computed) {
            const ast = OX.Formula.translate(cd.ast, k, 0);
            let v = wb.eval(ast, { wb: wb, sheet: cd.sheet, row: cd.r + k, col: cd.c });
            v = FH.scalarOrValue(v);
            if (Array.isArray(v)) v = v[0][0];
            ok = v === true || (typeof v === 'number' && v !== 0);
          } else {
            let x = rec[cd.col];
            if (x === undefined) x = null;
            ok = cd.pred(x);
          }
        }
        if (ok) return true;
      }
      return false;
    };
  }

  /** Values of `field` for the records matching the criteria. Returns {values, count} (values may hold errors). */
  function select(args, ctx, optionalField) {
    const dbi = parseDatabase(args[0]);
    const fi = fieldIndex(dbi, args[1], optionalField);
    const keep = buildFilter(dbi, args[2], ctx);
    const out = [];
    let matched = 0;
    for (let k = 0; k < dbi.rows.length; k++) {
      const rec = dbi.rows[k];
      if (!keep(k, rec)) continue;
      matched++;
      if (fi >= 0) out.push(rec[fi] === undefined ? null : rec[fi]);
    }
    return { values: out, matched: matched, field: fi };
  }

  function numbers(vals) {
    const out = [];
    for (let i = 0; i < vals.length; i++) {
      const v = vals[i];
      if (v instanceof OX.FormulaError) throw v;
      if (typeof v === 'number') out.push(v);
    }
    return out;
  }
  function sum(xs) { let s = 0; for (let i = 0; i < xs.length; i++) s += xs[i]; return s; }
  function variance(xs, pop) {
    const n = xs.length;
    if (n === 0 || (!pop && n < 2)) throw Err.DIV0;
    const mean = sum(xs) / n;
    let ss = 0;
    for (let i = 0; i < n; i++) ss += (xs[i] - mean) * (xs[i] - mean);
    return ss / (pop ? n : n - 1);
  }

  const def = function (name, fn, min) { FH.def(name, function (a, ctx) { return fn(a, ctx); }, { min: min || 3, max: 3 }); };

  def('DSUM', function (a, ctx) { return OX.round15(sum(numbers(select(a, ctx).values))); });
  def('DAVERAGE', function (a, ctx) { const xs = numbers(select(a, ctx).values); if (!xs.length) throw Err.DIV0; return sum(xs) / xs.length; });
  def('DCOUNT', function (a, ctx) {
    const s = select(a, ctx, true);
    if (s.field < 0) return s.matched;
    return s.values.filter(function (v) { return typeof v === 'number'; }).length;
  });
  def('DCOUNTA', function (a, ctx) {
    const s = select(a, ctx, true);
    if (s.field < 0) return s.matched;
    return s.values.filter(function (v) { return v !== null && v !== ''; }).length;
  });
  def('DGET', function (a, ctx) {
    const s = select(a, ctx);
    if (s.values.length === 0) throw Err.VALUE;
    if (s.values.length > 1) throw Err.NUM;
    const v = s.values[0];
    if (v instanceof OX.FormulaError) throw v;
    return v === null ? 0 : v;
  });
  def('DMAX', function (a, ctx) { const xs = numbers(select(a, ctx).values); return xs.length ? Math.max.apply(null, xs) : 0; });
  def('DMIN', function (a, ctx) { const xs = numbers(select(a, ctx).values); return xs.length ? Math.min.apply(null, xs) : 0; });
  def('DPRODUCT', function (a, ctx) { const xs = numbers(select(a, ctx).values); return xs.length ? xs.reduce(function (p, x) { return p * x; }, 1) : 0; });
  def('DSTDEV', function (a, ctx) { return Math.sqrt(variance(numbers(select(a, ctx).values), false)); });
  def('DSTDEVP', function (a, ctx) { return Math.sqrt(variance(numbers(select(a, ctx).values), true)); });
  def('DVAR', function (a, ctx) { return variance(numbers(select(a, ctx).values), false); });
  def('DVARP', function (a, ctx) { return variance(numbers(select(a, ctx).values), true); });

  OX.Database = { cellPredicate: cellPredicate };
  void MISSING;
})(globalThis.OX = globalThis.OX || {});
