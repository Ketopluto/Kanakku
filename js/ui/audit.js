/* Formula auditing: error explanations (hover tips + Explain dialog), background error checking (green
 * triangles + error-options smart tag), workbook-wide Error Checking, Trace Precedents / Dependents / Error
 * arrows, Watch Window, and the Formulas › Formula Auditing ribbon group.
 * The analysis part (OX.Audit.explain, issueOf, computeArrows, suggest) is DOM-free and unit-tested. */
(function (OX) {
  'use strict';
  const Err = OX.Err;

  const TITLES = {
    '#DIV/0!': 'Division by zero', '#N/A': 'Value not available', '#REF!': 'Invalid cell reference',
    '#NAME?': 'Unrecognized name', '#SPILL!': 'Array can\'t spill', '#VALUE!': 'Wrong type of value',
    '#NUM!': 'Invalid number', '#NULL!': 'Ranges don\'t intersect', '#CALC!': 'Calculation error', '#GETTING_DATA': 'Waiting for data'
  };
  const GENERIC = {
    '#DIV/0!': 'A number is divided by zero or by an empty cell.',
    '#N/A': 'A value the formula needs isn\'t available — usually a lookup that found no match.',
    '#REF!': 'The formula refers to cells that don\'t exist, for example because rows, columns or a sheet were deleted.',
    '#NAME?': 'The formula contains text that isn\'t a recognized function or defined name.',
    '#SPILL!': 'The formula returns several values, but the cells they would spill into aren\'t empty.',
    '#VALUE!': 'A value has the wrong type, for example text where a number is needed.',
    '#NUM!': 'A number is invalid for the calculation, or the result is too large or too small.',
    '#NULL!': 'The formula uses an intersection of two ranges that don\'t intersect.',
    '#CALC!': 'The calculation couldn\'t produce a result, for example an empty array.',
    '#GETTING_DATA': 'The value is still being calculated.'
  };
  const HINTS = {
    '#DIV/0!': 'Make sure the divisor isn\'t 0 or blank, or handle it: =IF(divisor=0, 0, x/divisor) or IFERROR(…).',
    '#N/A': 'Check that the value exists in the lookup range (watch for extra spaces and numbers stored as text), or wrap the formula in IFNA(…, "Not found").',
    '#REF!': 'Edit the formula so it points at existing cells, or undo the deletion.',
    '#NAME?': 'Check the spelling of function and range names. Text values need double quotes.',
    '#SPILL!': 'Clear the obstructing cells, or move the formula to where its results have room.',
    '#VALUE!': 'Convert text to numbers, or use functions such as SUM that skip text.',
    '#NUM!': 'Check the function\'s arguments are in its valid range.',
    '#NULL!': 'Use a comma (union) or colon (range) between references instead of a space.',
    '#CALC!': 'Give the function a fallback, e.g. FILTER(…, …, "None").'
  };
  const LOOKUPS = { VLOOKUP: 1, HLOOKUP: 1, MATCH: 1, XLOOKUP: 1, XMATCH: 1, LOOKUP: 1, INDEX: 1, FILTER: 1, GETPIVOTDATA: 1 };
  const AVG_FNS = { AVERAGE: 1, AVERAGEA: 1, AVERAGEIF: 1, AVERAGEIFS: 1, DAVERAGE: 1 };
  const SAMPLE_FNS = { STDEV: 1, 'STDEV.S': 1, VAR: 1, 'VAR.S': 1, STDEVA: 1, VARA: 1, DSTDEV: 1, DVAR: 1, SKEW: 1, KURT: 1, CORREL: 1, PEARSON: 1, SLOPE: 1, INTERCEPT: 1, RSQ: 1, STEYX: 1, 'COVARIANCE.S': 1 };

  function cellName(sheet, r, c, host) { return (host && host === sheet ? '' : OX.quoteSheetName(sheet.name) + '!') + OX.addr(r, c); }

  // ---------- "did you mean" ----------
  function lev(a, b) {
    const m = a.length, n = b.length;
    if (Math.abs(m - n) > 3) return 99;
    let prev = new Array(n + 1), cur = new Array(n + 1);
    for (let j = 0; j <= n; j++) prev[j] = j;
    for (let i = 1; i <= m; i++) {
      cur[0] = i;
      for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      const t = prev; prev = cur; cur = t;
    }
    return prev[n];
  }
  /** Best close match for `word` among `cands` (fuzzy score + edit distance), or null. */
  function suggest(word, cands) {
    const w = String(word).toUpperCase();
    let best = null, bestScore = -Infinity;
    const fz = OX.fuzzyScore || function (q, t) { return t.toLowerCase().indexOf(q.toLowerCase()) >= 0 ? 600 : 0; };
    for (let i = 0; i < cands.length; i++) {
      const c = String(cands[i]), cu = c.toUpperCase();
      if (cu === w) continue;
      const d = lev(w, cu);
      const f = fz(w, cu);
      const ok = d <= Math.max(1, Math.floor(w.length / 3)) || (f >= 600 && w.length >= 3);
      if (!ok) continue;
      const score = f - d * 150 - Math.abs(cu.length - w.length) * 10;
      if (score > bestScore) { bestScore = score; best = c; }
    }
    return best;
  }

  // ---------- error explanation ----------
  function children(n) {
    switch (n.t) {
      case 'fn': return n.args;
      case 'bin': return n.op === ':' ? [] : [n.a, n.b];
      case 'un': case 'pct': case 'paren': return [n.a];
    }
    return [];
  }
  function firstErrorIn(ref, code) {
    const sh = ref.sheet, wb = sh.wb;
    let hit = null;
    const area = (ref.r2 - ref.r1 + 1) * (ref.c2 - ref.c1 + 1);
    if (area > 2e6) return null;
    try {
      wb.forEachValue(ref, function (v, r, c) { if (!hit && v instanceof OX.FormulaError && v.code === code) hit = { sheet: sh, r: r, c: c }; });
    } catch (e) { return null; }
    return hit;
  }

  /**
   * Explain the error in a cell. Returns null when the cell has no error, else
   * {code, title, message, hint, where (sub-expression text), chain: [{sheet,r,c}] (cells the error passed through),
   *  root: {sheet,r,c} (cell where it originates), blockers: [{r,c}] (for #SPILL!), suggestion}.
   */
  function explain(wb, sheet, r, c, depth, seen) {
    depth = depth || 0;
    seen = seen || new Set();
    const v = sheet.getValue(r, c);
    if (!(v instanceof OX.FormulaError)) return null;
    const code = v.code;
    const res = { code: code, title: TITLES[code] || 'Error', message: GENERIC[code] || '', hint: HINTS[code] || '', chain: [], root: { sheet: sheet, r: r, c: c }, sheet: sheet, r: r, c: c };
    const cell = sheet.getCell(r, c);
    const anc = sheet.spillAnchor(r, c);
    if ((!cell || !cell.f) && anc) {
      res.message = 'This value is part of the dynamic array spilled by the formula in ' + OX.addr(anc.r, anc.c) + ', which produced ' + code + ' at this position. ' + res.message;
      res.root = { sheet: sheet, r: anc.r, c: anc.c };
      return res;
    }
    if (!cell || !cell.f) { res.message = 'The cell contains the error value ' + code + ' typed as a constant.'; res.hint = 'Replace it with a value or a formula.'; return res; }
    const key = sheet.id + ':' + r + ':' + c;
    seen.add(key);
    if (code === '#SPILL!') return explainSpill(wb, sheet, r, c, cell, res);
    const ctx = { wb: wb, sheet: sheet, row: r, col: c };
    const ev = function (n) {
      try { return wb.eval(n, ctx); } catch (e) { return e instanceof OX.FormulaError ? e : Err.VALUE; }
    };
    const scalarOf = function (x) { return x instanceof OX.Ref ? (x.isCell() ? wb.cellValue(x.sheet, x.r1, x.c1) : x) : x; };
    const errIn = function (x, allowRange) {
      if (x instanceof OX.FormulaError) return x.code === code ? {} : null;
      if (x instanceof OX.Ref) {
        if (x.isCell()) { const cv = wb.cellValue(x.sheet, x.r1, x.c1); return cv instanceof OX.FormulaError && cv.code === code ? { cell: { sheet: x.sheet, r: x.r1, c: x.c1 } } : null; }
        if (!allowRange) return null;
        const hit = firstErrorIn(x, code);
        return hit ? { cell: hit } : null;
      }
      if (Array.isArray(x)) {
        for (let i = 0; i < x.length; i++) for (let j = 0; j < x[i].length; j++) { const e = x[i][j]; if (e instanceof OX.FormulaError && e.code === code) return {}; }
      }
      return null;
    };
    const origin = function (n, guard) {
      if (guard > 200) return { node: n };
      let kids = children(n);
      if (n.t === 'fn' && n.name === 'IF' && kids.length) {
        const cv = ev(kids[0]);
        const cs = scalarOf(cv);
        if (errIn(cv, false) || cs instanceof OX.FormulaError) kids = [kids[0]];
        else { let t = false; try { t = cs === null || cs === OX.MISSING ? false : OX.toBool(cs); } catch (e) { t = false; } kids = [t ? kids[1] : kids[2]].filter(Boolean); }
      } else if (n.t === 'fn' && (n.name === 'IFERROR' || n.name === 'IFNA')) kids = kids.slice(1);
      const allowRange = !(n.t === 'fn' && LOOKUPS[n.name]);
      for (let i = 0; i < kids.length; i++) {
        const k = kids[i];
        if (!k || k.t === 'missing') continue;
        const kv = ev(k);
        const e = errIn(kv, allowRange);
        if (!e) continue;
        if (e.cell) return { node: k, cell: e.cell };
        return origin(k, guard + 1);
      }
      return { node: n };
    };
    const o = origin(cell.f, 0);
    res.where = OX.Formula.toString(o.node);
    if (o.cell) {
      const k2 = o.cell.sheet.id + ':' + o.cell.r + ':' + o.cell.c;
      const from = cellName(o.cell.sheet, o.cell.r, o.cell.c, sheet);
      if (depth < 25 && !seen.has(k2)) {
        const sub = explain(wb, o.cell.sheet, o.cell.r, o.cell.c, depth + 1, seen);
        if (sub) {
          res.chain = [o.cell].concat(sub.chain);
          res.root = sub.root;
          res.message = (depth ? '' : 'The error comes from ' + from + '. ') + sub.message;
          res.hint = sub.hint; res.suggestion = sub.suggestion; res.blockers = sub.blockers; res.rootWhere = sub.where;
          return res;
        }
      }
      res.chain = [o.cell];
      res.message = 'The error comes from ' + from + '.';
      return res;
    }
    describe(wb, o.node, code, res, ev, scalarOf, sheet);
    return res;
  }

  function txt(n) { return OX.Formula.toString(n); }
  function lit(v) { return OX.FormulaIDE ? OX.FormulaIDE.fmtScalar(v) : String(v); }

  function describe(wb, n, code, res, ev, scalarOf, sheet) {
    const fn = n.t === 'fn' ? n.name : null;
    if (n.t === 'err') { res.message = 'The formula contains the error value ' + code + ' as a constant.'; return; }
    switch (code) {
      case '#DIV/0!':
        if (n.t === 'bin' && n.op === '/') {
          const d = scalarOf(ev(n.b));
          const dt = txt(n.b);
          const isRef = n.b.t === 'ref' || n.b.t === 'name';
          res.message = 'The formula divides by ' + dt + (isRef ? (d === null ? ', which is empty (an empty cell counts as 0).' : ', which is 0.') : ', which evaluates to 0.');
        } else if (fn && AVG_FNS[fn]) res.message = fn + ' found no numbers to average' + (n.args.length ? ' in ' + txt(n.args[fn === 'AVERAGEIFS' || fn === 'AVERAGEIF' ? (n.args.length > 2 && fn === 'AVERAGEIF' ? 2 : 0) : 0]) : '') + '.';
        else if (fn === 'MOD' || fn === 'QUOTIENT') res.message = fn + '\'s divisor (' + txt(n.args[1] || { t: 'missing' }) + ') is 0.';
        else if (fn && SAMPLE_FNS[fn]) res.message = fn + ' needs at least two numbers to calculate a result.';
        else if (fn) res.message = fn + ' tried to divide by zero (its inputs left nothing to divide by).';
        return;
      case '#N/A':
        if (fn === 'NA') { res.message = 'The formula calls NA(), which returns #N/A on purpose.'; res.hint = 'Replace NA() with a value if this isn\'t intended.'; return; }
        if (fn && (fn === 'VLOOKUP' || fn === 'HLOOKUP' || fn === 'MATCH' || fn === 'XLOOKUP' || fn === 'XMATCH' || fn === 'LOOKUP')) {
          const lv = n.args[0] ? scalarOf(ev(n.args[0])) : null;
          const where = n.args[1] ? txt(n.args[1]) : 'the lookup range';
          const part = fn === 'VLOOKUP' ? 'the first column of ' : fn === 'HLOOKUP' ? 'the first row of ' : '';
          res.message = fn + ' couldn\'t find ' + (lv instanceof OX.Ref ? txt(n.args[0]) : lit(lv)) + ' in ' + part + where + '.';
          if (typeof lv === 'string' && /^\s|\s$/.test(lv)) res.message += ' Note: the lookup value has leading or trailing spaces.';
          res.lookup = { fn: fn, value: lv, range: where };
          return;
        }
        if (fn) res.message = fn + ' returned #N/A: a value it needed isn\'t available.';
        return;
      case '#REF!':
        if (n.t === 'referr') { res.message = 'The formula refers to a cell that no longer exists: a row, column or sheet it used was deleted.'; return; }
        if (n.t === 'ref' && n.sheet && !wb.getSheet(n.sheet)) { res.message = 'The sheet "' + n.sheet + '" doesn\'t exist.'; return; }
        if (fn === 'INDIRECT') { res.message = 'INDIRECT\'s text ' + lit(scalarOf(ev(n.args[0]))) + ' isn\'t a valid reference.'; return; }
        if (fn === 'INDEX' || fn === 'OFFSET') { res.message = fn + ' points outside the range or beyond the edge of the sheet.'; return; }
        if (fn) res.message = fn + ' returned an invalid reference.';
        return;
      case '#NAME?': {
        if (n.t === 'fn' && !OX.Functions[n.name]) {
          res.message = '"' + n.name + '" isn\'t a known function.';
          const s = suggest(n.name, Object.keys(OX.Functions).filter(function (x) { return x !== 'ANCHORARRAY'; }));
          if (s) { res.suggestion = s; res.message += ' Did you mean ' + s + '?'; }
          return;
        }
        if (n.t === 'name') {
          res.message = 'The name "' + n.name + '" isn\'t defined.';
          const names = []; wb.names.forEach(function (d) { names.push(d.name); });
          const s = suggest(n.name, names.concat(Object.keys(OX.Functions)));
          if (s) { res.suggestion = s; res.message += ' Did you mean ' + s + '?'; }
          if (/^[A-Za-z][A-Za-z ]*$/.test(n.name)) res.hint = 'If it\'s meant to be text, put it in double quotes: "' + n.name + '". Otherwise define the name in Formulas › Name Manager.';
          return;
        }
        return;
      }
      case '#VALUE!':
        if ((n.t === 'bin' && '+-*/^'.indexOf(n.op) >= 0) || n.t === 'un' || n.t === 'pct') {
          const ops = n.t === 'bin' ? [n.a, n.b] : [n.a];
          for (let i = 0; i < ops.length; i++) {
            const x = scalarOf(ev(ops[i]));
            if (typeof x === 'string' && OX.parseNumberLike(x) === null) {
              const opName = n.t === 'bin' ? '"' + n.op + '"' : n.t === 'pct' ? '"%"' : 'The minus sign';
              res.message = opName + ' can\'t use the text ' + lit(x) + (ops[i].t === 'ref' ? ' (in ' + txt(ops[i]) + ')' : '') + ' as a number.';
              return;
            }
            if (x instanceof OX.Ref) { res.message = 'The range ' + txt(ops[i]) + ' was used where a single value is needed.'; return; }
          }
          return;
        }
        if (fn) {
          const def = OX.Functions[fn];
          const k = n.args.length;
          if (def && def.min !== undefined && k < def.min) { res.message = fn + ' needs ' + (def.max === def.min ? 'exactly ' : 'at least ') + def.min + ' argument' + (def.min === 1 ? '' : 's') + ', but has ' + k + '.'; return; }
          if (def && def.max !== undefined && def.max >= 0 && k > def.max) { res.message = fn + ' accepts at most ' + def.max + ' argument' + (def.max === 1 ? '' : 's') + ', but has ' + k + '.'; return; }
          for (let i = 0; i < k; i++) {
            const a = n.args[i];
            if (a.t !== 'ref' || (a.r1 === a.r2 && a.c1 === a.c2)) continue;
            if (def && def.scalar) { res.message = fn + ' expects a single value but argument ' + (i + 1) + ' is the range ' + txt(a) + '.'; return; }
          }
          res.message = fn + ' received a value of the wrong type (for example text where a number is expected).';
        }
        return;
      case '#NUM!':
        if (fn === 'SQRT') { res.message = 'SQRT can\'t take the square root of a negative number (' + lit(scalarOf(ev(n.args[0]))) + ').'; return; }
        if (n.t === 'bin' && n.op === '^') { res.message = 'The power is too large, or isn\'t a real number (a negative number raised to a fractional power).'; return; }
        if (fn) res.message = fn + ' can\'t return a valid number with these inputs (an argument is out of range, or an iterative calculation didn\'t converge).';
        else res.message = 'The result is too large or too small to be represented.';
        return;
      case '#CALC!':
        if (fn === 'FILTER') { res.message = 'FILTER found no matching rows and has no if_empty argument.'; return; }
        if (fn) res.message = fn + ' returned an empty array.';
        return;
    }
  }

  function explainSpill(wb, sheet, r, c, cell, res) {
    let v;
    try { v = wb.evaluateFormula(cell.f, sheet, r, c); } catch (e) { v = null; }
    if (!Array.isArray(v)) return res;
    const R = v.length, C = v[0].length;
    const rng = OX.rangeAddr(r, c, Math.min(OX.MAX_ROWS - 1, r + R - 1), Math.min(OX.MAX_COLS - 1, c + C - 1));
    res.spillRange = rng;
    if (r + R > OX.MAX_ROWS || c + C > OX.MAX_COLS) {
      res.message = 'The formula returns ' + R + ' × ' + C + ' values, which would extend beyond the edge of the sheet.';
      res.hint = 'Move the formula up or left, or return fewer values.';
      return res;
    }
    const blockers = [];
    let first = null;
    const k = r * 16384 + c;
    for (let i = 0; i < R && blockers.length < 1000; i++) for (let j = 0; j < C; j++) {
      if (!i && !j) continue;
      const rr = r + i, cc = c + j, kk = rr * 16384 + cc;
      const oc = sheet.getCell(rr, cc);
      let why = null;
      if (OX.cellHasContent(oc)) why = 'contains ' + (oc.f ? 'a formula' : lit(oc.v));
      else if (sheet.mergeAt(rr, cc)) why = 'is part of a merged cell';
      else if (sheet.spillMap.has(kk) && sheet.spillMap.get(kk) !== k) { const a = sheet.spillMap.get(kk); why = 'is filled by the array formula in ' + OX.addr(OX.keyRow(a), OX.keyCol(a)); }
      if (why) { blockers.push({ r: rr, c: cc }); if (!first) first = OX.addr(rr, cc) + ' ' + why; }
    }
    res.blockers = blockers;
    res.message = 'The formula returns ' + R + ' × ' + C + ' values, but the spill range ' + rng + ' isn\'t empty' + (first ? ': ' + first + (blockers.length > 1 ? ' (and ' + (blockers.length - 1) + ' more cell' + (blockers.length > 2 ? 's' : '') + ')' : '') : '') + '.';
    return res;
  }

  /** Error-checking issue for a cell: 'error' (formula error), 'text' (number stored as text) or null. */
  function issueOf(cell) {
    if (!cell || cell.ie) return null;
    if (cell.f) return cell.val instanceof OX.FormulaError ? 'error' : null;
    if (typeof cell.v === 'string' && cell.v.length < 40 && OX.isNumericString(cell.v)) return 'text';
    return null;
  }

  // ---------- trace arrows ----------
  function rectOf(d, wb) {
    const ts = d.sheetName ? wb.getSheet(d.sheetName) : d.host;
    return ts ? { sheet: ts, r1: d.r1, c1: d.c1, r2: d.r2, c2: d.c2 } : null;
  }
  function rangeHasError(rect, code) {
    const sh = rect.sheet;
    if (rect.r1 === rect.r2 && rect.c1 === rect.c2) { const v = sh.getValue(rect.r1, rect.c1); return v instanceof OX.FormulaError && (!code || v.code === code); }
    let hit = false;
    const test = function (v) { if (v instanceof OX.FormulaError && (!code || v.code === code)) hit = true; };
    const area = (rect.r2 - rect.r1 + 1) * (rect.c2 - rect.c1 + 1);
    if (area <= 4096) { for (let r = rect.r1; r <= rect.r2 && !hit; r++) for (let c = rect.c1; c <= rect.c2; c++) test(sh.getValue(r, c)); return hit; }
    sh.cells.forEach(function (cell, k) { if (hit || !cell.f) return; const r = OX.keyRow(k), c = OX.keyCol(k); if (r >= rect.r1 && r <= rect.r2 && c >= rect.c1 && c <= rect.c2) test(cell.val); });
    return hit;
  }
  function formulaCellsIn(rect, limit) {
    const sh = rect.sheet, out = [];
    const area = (rect.r2 - rect.r1 + 1) * (rect.c2 - rect.c1 + 1);
    if (area <= 4096) {
      for (let r = rect.r1; r <= rect.r2; r++) for (let c = rect.c1; c <= rect.c2; c++) { const cell = sh.getCell(r, c); if (cell && cell.f && out.length < limit) out.push({ sheet: sh, r: r, c: c }); }
    } else {
      sh.cells.forEach(function (cell, k) { if (!cell.f || out.length >= limit) return; const r = OX.keyRow(k), c = OX.keyCol(k); if (r >= rect.r1 && r <= rect.r2 && c >= rect.c1 && c <= rect.c2) out.push({ sheet: sh, r: r, c: c }); });
    }
    return out;
  }
  function allFormulas(wb) {
    const out = [];
    wb.sheets.forEach(function (sh) { sh.cells.forEach(function (cell, k) { if (cell.f) out.push({ sheet: sh, r: OX.keyRow(k), c: OX.keyCol(k), cell: cell }); }); });
    return out;
  }

  /**
   * Arrows for a list of traces [{kind: 'prec'|'dep'|'err', sheet, r, c, levels}].
   * Returns [{from: {sheet, r1,c1,r2,c2}, to: {sheet, r, c}, kind, err, level}] plus .exhausted per trace index.
   */
  function computeArrows(wb, traces) {
    const arrows = [], keys = new Set();
    let formulas = null;
    const add = function (a) {
      const k = a.kind + '|' + a.from.sheet.id + ':' + a.from.r1 + ':' + a.from.c1 + ':' + a.from.r2 + ':' + a.from.c2 + '>' + a.to.sheet.id + ':' + a.to.r + ':' + a.to.c;
      if (keys.has(k)) return false;
      keys.add(k); arrows.push(a); return true;
    };
    const exhausted = [];
    traces.forEach(function (t, ti) {
      if (wb.sheets.indexOf(t.sheet) < 0) { exhausted[ti] = true; return; }
      let frontier = [{ sheet: t.sheet, r: t.r, c: t.c }];
      const done = new Set();
      let lastAdded = 0;
      const maxLevels = t.kind === 'err' ? 30 : t.levels;
      for (let lvl = 1; lvl <= maxLevels && frontier.length; lvl++) {
        const next = [];
        lastAdded = 0;
        frontier.forEach(function (p) {
          const pk = p.sheet.id + ':' + p.r + ':' + p.c;
          if (done.has(pk)) return;
          done.add(pk);
          if (t.kind === 'dep') {
            if (!formulas) formulas = allFormulas(wb);
            formulas.forEach(function (f) {
              const deps = wb.precedents(f.sheet, f.cell);
              for (let i = 0; i < deps.length; i++) {
                const rr = rectOf(deps[i], wb);
                if (!rr || rr.sheet !== p.sheet || p.r < rr.r1 || p.r > rr.r2 || p.c < rr.c1 || p.c > rr.c2) continue;
                const err = f.cell.val instanceof OX.FormulaError;
                if (add({ kind: 'dep', from: { sheet: p.sheet, r1: p.r, c1: p.c, r2: p.r, c2: p.c }, to: { sheet: f.sheet, r: f.r, c: f.c }, err: err && rangeHasError({ sheet: p.sheet, r1: p.r, c1: p.c, r2: p.r, c2: p.c }), level: lvl })) lastAdded++;
                next.push({ sheet: f.sheet, r: f.r, c: f.c });
                break;
              }
            });
          } else {
            const cell = p.sheet.getCell(p.r, p.c);
            if (!cell || !cell.f) return;
            const code = t.kind === 'err' && cell.val instanceof OX.FormulaError ? cell.val.code : null;
            if (t.kind === 'err' && !code) return;
            wb.precedents(p.sheet, cell).forEach(function (d) {
              const rr = rectOf(d, wb);
              if (!rr) return;
              const err = rangeHasError(rr, code);
              if (t.kind === 'err' && !err) return;
              if (add({ kind: t.kind === 'err' ? 'err' : 'prec', from: rr, to: { sheet: p.sheet, r: p.r, c: p.c }, err: err, level: lvl })) lastAdded++;
              formulaCellsIn(rr, 300).forEach(function (q) {
                if (t.kind === 'err') { const qv = q.sheet.getValue(q.r, q.c); if (!(qv instanceof OX.FormulaError) || qv.code !== code) return; }
                next.push(q);
              });
            });
          }
        });
        frontier = next.slice(0, 2000);
      }
      exhausted[ti] = lastAdded === 0 || !frontier.length;
    });
    arrows.exhausted = exhausted;
    return arrows;
  }

  OX.Audit = { explain: explain, issueOf: issueOf, suggest: suggest, computeArrows: computeArrows, TITLES: TITLES };

  if (typeof document === 'undefined') return; // engine-only environment (unit tests)

  // =====================================================================================================
  // UI
  // =====================================================================================================
  const A = OX.Audit;
  const ARROW = '#2F64D1', ARROW_ERR = '#D2372C', TRIANGLE = '#1E8E3E'; // drawn on the (always white) cell canvas
  const state = { wb: null, traces: [], arrows: [], icons: [], watches: [] };

  function syncWb(app) { if (state.wb !== app.wb) { state.wb = app.wb; state.traces = []; state.arrows = []; state.watches = []; } }
  function recompute(app) {
    syncWb(app);
    state.arrows = state.traces.length ? computeArrows(app.wb, state.traces) : [];
    app.grid.requestRender();
  }
  function errorChecking() { return OX.Settings.get('errorChecking', true); }

  // ---------- canvas: triangles + arrows ----------
  OX.cellIndicators.push(function (ctx, sheet, r, c, rect, grid, cell) {
    if (!cell || !errorChecking() || !A.issueOf(cell)) return;
    const z = grid.zoom || 1, s = Math.round(6 * z);
    ctx.fillStyle = TRIANGLE;
    ctx.beginPath(); ctx.moveTo(rect.x + 1, rect.y + 1); ctx.lineTo(rect.x + 1 + s, rect.y + 1); ctx.lineTo(rect.x + 1, rect.y + 1 + s); ctx.closePath(); ctx.fill();
  });

  function arrowHead(ctx, x1, y1, x2, y2, size) {
    const a = Math.atan2(y2 - y1, x2 - x1);
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - size * Math.cos(a - 0.4), y2 - size * Math.sin(a - 0.4));
    ctx.lineTo(x2 - size * Math.cos(a + 0.4), y2 - size * Math.sin(a + 0.4));
    ctx.closePath(); ctx.fill();
  }
  function sheetIcon(ctx, x, y, color) {
    ctx.save();
    ctx.fillStyle = '#FFFFFF'; ctx.strokeStyle = color; ctx.lineWidth = 1;
    ctx.fillRect(x, y, 16, 13); ctx.strokeRect(x + 0.5, y + 0.5, 15, 12);
    ctx.beginPath(); ctx.moveTo(x + 0.5, y + 4.5); ctx.lineTo(x + 15.5, y + 4.5); ctx.moveTo(x + 0.5, y + 8.5); ctx.lineTo(x + 15.5, y + 8.5); ctx.moveTo(x + 5.5, y + 0.5); ctx.lineTo(x + 5.5, y + 12.5); ctx.stroke();
    ctx.restore();
  }
  function center(grid, sh, r, c) {
    const m = sh.mergeAt(r, c);
    const rc = m ? grid.cellRectScreen(m.r1, m.c1, m.r2, m.c2) : grid.cellRectScreen(r, c, r, c);
    return { x: rc.x + Math.min(rc.w / 2, 24), y: rc.y + rc.h / 2, rc: rc };
  }
  OX.Grid.addDecorator(function (ctx, grid) {
    const app = OX.app;
    if (!app || state.wb !== app.wb) { state.icons = []; placeSmartTag(app); return; }
    const sh = app.sheet;
    state.icons = [];
    const ext = new Map();
    ctx.save();
    ctx.lineWidth = 1.5;
    state.arrows.forEach(function (a) {
      const color = a.err ? ARROW_ERR : ARROW;
      const fromOn = a.from.sheet === sh, toOn = a.to.sheet === sh;
      if (!fromOn && !toOn) return;
      ctx.strokeStyle = color; ctx.fillStyle = color;
      if (fromOn && toOn) {
        const multi = a.from.r1 !== a.from.r2 || a.from.c1 !== a.from.c2;
        let s;
        if (multi) {
          const ext2 = sh.usedExtent ? sh.usedExtent() : { r2: a.from.r2, c2: a.from.c2 };
          const r2 = Math.min(a.from.r2, Math.max(a.from.r1, ext2.r2 + 1)), c2 = Math.min(a.from.c2, Math.max(a.from.c1, ext2.c2 + 1));
          const box = grid.cellRectScreen(a.from.r1, a.from.c1, r2, c2);
          ctx.strokeRect(box.x + 1, box.y + 1, box.w - 2, box.h - 2);
          s = center(grid, sh, a.from.r1, a.from.c1);
        } else s = center(grid, sh, a.from.r1, a.from.c1);
        const t = center(grid, sh, a.to.r, a.to.c);
        if (Math.abs(s.x - t.x) < 1 && Math.abs(s.y - t.y) < 1) return;
        ctx.setLineDash([]);
        ctx.beginPath(); ctx.arc(s.x, s.y, 3, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.moveTo(s.x, s.y); ctx.lineTo(t.x, t.y); ctx.stroke();
        arrowHead(ctx, s.x, s.y, t.x, t.y, 8);
      } else {
        // other sheet: dashed arrow to/from a worksheet icon
        const anchor = toOn ? a.to : { r: a.from.r1, c: a.from.c1 };
        const key = (toOn ? 'in' : 'out') + anchor.r + ':' + anchor.c;
        let g = ext.get(key);
        if (!g) { g = { toOn: toOn, anchor: anchor, refs: [], err: false }; ext.set(key, g); }
        g.refs.push(a); g.err = g.err || a.err;
      }
    });
    ext.forEach(function (g) {
      const color = g.err ? ARROW_ERR : ARROW;
      const t = center(grid, sh, g.anchor.r, g.anchor.c);
      const ix = g.toOn ? Math.max(grid.rowHeaderW + 2, t.x - 52) : t.x + 34, iy = g.toOn ? Math.max(grid.headerH + 2, t.y - 34) : t.y + 22;
      ctx.strokeStyle = color; ctx.fillStyle = color; ctx.setLineDash([4, 3]);
      ctx.beginPath();
      if (g.toOn) { ctx.moveTo(ix + 16, iy + 13); ctx.lineTo(t.x, t.y); } else { ctx.arc(t.x, t.y, 3, 0, Math.PI * 2); ctx.fill(); ctx.beginPath(); ctx.moveTo(t.x, t.y); ctx.lineTo(ix, iy); }
      ctx.stroke(); ctx.setLineDash([]);
      if (g.toOn) arrowHead(ctx, ix + 16, iy + 13, t.x, t.y, 8); else arrowHead(ctx, t.x, t.y, ix, iy, 8);
      sheetIcon(ctx, ix, iy, color);
      state.icons.push({ x: ix - 3, y: iy - 3, w: 22, h: 19, group: g });
    });
    ctx.restore();
    placeSmartTag(app);
  });

  // ---------- smart tag (error options) ----------
  let tag = null;
  function activeIssue(app) {
    if (!app || !app.grid || !errorChecking()) return null;
    const a = app.sel.active;
    const cell = app.sheet.getCell(a.r, a.c);
    const kind = A.issueOf(cell);
    return kind ? { kind: kind, sheet: app.sheet, r: a.r, c: a.c, cell: cell } : null;
  }
  function placeSmartTag(app) {
    if (!app || !app.grid) return;
    if (!tag) {
      tag = document.createElement('button');
      tag.type = 'button'; tag.className = 'err-smarttag';
      tag.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M8 1.5 L15 14 H1 Z" fill="#F2C94C" stroke="#9A7B12" stroke-width="1" stroke-linejoin="round"/><path d="M8 6v4" stroke="#3B2F05" stroke-width="1.6" stroke-linecap="round"/><circle cx="8" cy="12" r=".9" fill="#3B2F05"/></svg>';
      tag.addEventListener('mousedown', function (e) { e.preventDefault(); e.stopPropagation(); });
      tag.addEventListener('click', function () { openErrorMenu(OX.app); });
      app.gridHost.appendChild(tag);
    }
    const is = !app.editor.active && activeIssue(app);
    if (!is) { tag.style.display = 'none'; return; }
    const g = app.grid;
    const rc = g.cellRectScreen(is.r, is.c, is.r, is.c);
    if (rc.y + rc.h < g.headerH || rc.x + rc.w < g.rowHeaderW || rc.y > g.cssH || rc.x > g.cssW) { tag.style.display = 'none'; return; }
    let x = rc.x - 21;
    if (x < g.rowHeaderW + 1) x = rc.x + rc.w + 3;
    tag.style.left = x + 'px';
    tag.style.top = Math.max(g.headerH, rc.y + (rc.h - 18) / 2) + 'px';
    tag.style.display = 'grid';
    const label = (is.kind === 'text' ? 'Number stored as text' : String(is.cell.val.code) + ' error') + ' in ' + OX.addr(is.r, is.c) + ': error options (' + (OX.isMac ? '⌥⇧F10' : 'Alt+Shift+F10') + ')';
    if (tag.getAttribute('aria-label') !== label) { tag.setAttribute('aria-label', label); tag.title = label; }
  }

  function ignoreError(app, cells) {
    app.wb.tx('Ignore Error', function () {
      cells.forEach(function (p) {
        const cell = p.sheet.getCell(p.r, p.c);
        if (!cell) return;
        app.wb.putCell(p.sheet, p.r, p.c, { f: cell.f, v: cell.v, q: cell.q, s: cell.s, n: cell.n, ie: true });
      });
    });
    OX.announce('Error ignored');
  }
  function textNumberCells(app) {
    const out = [];
    app.sel.ranges.forEach(function (rr) {
      const r2 = Math.min(rr.r2, app.sheet.usedExtent().r2), c2 = Math.min(rr.c2, app.sheet.usedExtent().c2);
      if ((r2 - rr.r1 + 1) * (c2 - rr.c1 + 1) > 2e5) return;
      for (let r = rr.r1; r <= r2; r++) for (let c = rr.c1; c <= c2; c++) { const cell = app.sheet.getCell(r, c); if (A.issueOf(cell) === 'text') out.push({ sheet: app.sheet, r: r, c: c }); }
    });
    return out;
  }
  function convertToNumber(app, cells) {
    cells = cells || textNumberCells(app);
    if (!cells.length) { app.toast('There are no numbers stored as text in the selection.'); return; }
    app.wb.tx('Convert to Number', function () {
      cells.forEach(function (p) {
        const cell = p.sheet.getCell(p.r, p.c);
        const n = OX.parseNumberLike(cell.v);
        if (n === null) return;
        const st = cell.s && cell.s.nf === '@' ? OX.Style.merge(cell.s, { nf: null }) : cell.s;
        app.wb.putCell(p.sheet, p.r, p.c, { v: n, f: undefined, q: undefined, s: st });
      });
    });
    OX.announce(cells.length + ' cell' + (cells.length === 1 ? '' : 's') + ' converted to numbers');
  }
  function editInFormulaBar(app) {
    const a = app.sel.active;
    app.editor.start(app.sheet.getInput(a.r, a.c), 'edit', true);
  }

  function openErrorMenu(app, x, y) {
    const is = activeIssue(app);
    if (!is) { app.toast('The active cell has no error to show options for.'); return; }
    if (x === undefined) { const b = tag && tag.style.display !== 'none' ? tag.getBoundingClientRect() : app.gridHost.getBoundingClientRect(); x = b.left; y = b.bottom + 2; }
    const at = { sheet: is.sheet, r: is.r, c: is.c };
    let items;
    if (is.kind === 'text') {
      items = [
        { header: true, label: 'Number Stored as Text' },
        { label: 'Convert to Number', action: function () { convertToNumber(app); } },
        { label: 'Explain This Error…', action: function () { explainDialog(app, at); } },
        { label: 'Ignore Error', action: function () { ignoreError(app, textNumberCells(app)); } },
        { label: 'Edit in Formula Bar', action: function () { editInFormulaBar(app); } },
        { sep: true },
        { label: 'Error Checking Options…', action: function () { app.cmd('audit.errorChecking'); } }
      ];
    } else {
      const ex = A.explain(app.wb, is.sheet, is.r, is.c) || { code: is.cell.val.code, title: '' };
      items = [
        { header: true, label: ex.code + '  ' + ex.title },
        { label: 'Explain This Error…', action: function () { explainDialog(app, at); } },
        { label: 'Evaluate Formula…', action: function () { OX.FormulaIDE.evaluateDialog(app, at); } },
        { label: 'Show Calculation Steps…', action: function () { OX.FormulaIDE.evaluateDialog(app, at); } },
        { label: 'Trace Error', action: function () { app.cmd('audit.traceError'); } },
        ex.blockers && ex.blockers.length ? { label: 'Select Obstructing Cells', action: function () { selectCells(app, ex.blockers); } } : null,
        ex.suggestion ? { label: 'Use ' + ex.suggestion + ' Instead', action: function () { applySuggestion(app, at, ex); } } : null,
        { label: 'Ignore Error', action: function () { ignoreError(app, [at]); } },
        { label: 'Edit in Formula Bar', action: function () { editInFormulaBar(app); } }
      ].filter(Boolean);
    }
    OX.Menu.open(items, x, y);
  }
  function selectCells(app, cells) {
    if (!cells.length) return;
    app.grid.selectRect({ r1: cells[0].r, c1: cells[0].c, r2: cells[0].r, c2: cells[0].c });
    if (cells.length > 1) {
      let r1 = Infinity, c1 = Infinity, r2 = -1, c2 = -1;
      cells.forEach(function (p) { r1 = Math.min(r1, p.r); c1 = Math.min(c1, p.c); r2 = Math.max(r2, p.r); c2 = Math.max(c2, p.c); });
      app.grid.selectRect({ r1: r1, c1: c1, r2: r2, c2: c2 }, { r: cells[0].r, c: cells[0].c });
    }
    app.grid.scrollTo(cells[0].r, cells[0].c);
    app.onSelectionChange();
  }
  function applySuggestion(app, at, ex) {
    const cell = at.sheet.getCell(at.r, at.c);
    if (!cell || !cell.f) return;
    const bad = ex.where && /^([A-Za-z_][\w.]*)\(/.exec(ex.where);
    const wrong = bad ? bad[1] : ex.where;
    if (!wrong) return;
    const ast = OX.Formula.map(cell.f, function (n) {
      if (n.t === 'fn' && n.name.toUpperCase() === String(wrong).toUpperCase()) return Object.assign({}, n, { name: ex.suggestion.toUpperCase(), args: n.args.map(function (a) { return OX.Formula.map(a, function () { return undefined; }); }) });
      if (n.t === 'name' && n.name.toUpperCase() === String(wrong).toUpperCase()) return Object.assign({}, n, { name: ex.suggestion });
      return undefined;
    });
    app.run(function () { app.wb.tx('Fix Formula', function () { app.wb.setInput(at.sheet, at.r, at.c, '=' + OX.Formula.toString(ast)); }); });
  }
  function goTo(app, p) {
    const i = app.wb.sheets.indexOf(p.sheet);
    if (i < 0) return;
    if (p.sheet !== app.sheet) app.activateSheet(i);
    app.grid.select(p.r, p.c);
    app.grid.scrollTo(p.r, p.c);
    app.onSelectionChange();
  }

  // ---------- explanation dialog ----------
  function explainDialog(app, at) {
    const ex = A.explain(app.wb, at.sheet, at.r, at.c);
    const h = OX.h;
    if (!ex) {
      const cell = at.sheet.getCell(at.r, at.c);
      if (A.issueOf(cell) === 'text') {
        OX.Dialogs.dialog({ title: 'Number Stored as Text', width: 440, body: [h('p', 'The cell holds ' + JSON.stringify(cell.v) + ' as text, so formulas such as SUM ignore it and sorting treats it as text.'), h('p.dim', 'Use Convert to Number to turn it into a number.')],
          buttons: [{ label: 'Convert to Number', action: function () { convertToNumber(app, [at]); } }, { label: 'Close', primary: true }] });
      } else app.alert('The cell doesn\'t contain an error.', 'Explain Error');
      return;
    }
    const body = [h('p.explain-msg', ex.message)];
    if (ex.chain.length) {
      const path = h('div.explain-chain', h('span.dim', 'Error path: '));
      [{ sheet: at.sheet, r: at.r, c: at.c }].concat(ex.chain).forEach(function (p, i) {
        if (i) path.appendChild(document.createTextNode(' ← '));
        const b = h('button.linkbtn', { type: 'button' }, cellName(p.sheet, p.r, p.c, at.sheet));
        b.addEventListener('click', function () { goTo(app, p); });
        path.appendChild(b);
      });
      body.push(path);
    }
    if (ex.rootWhere || ex.where) body.push(h('div.explain-where', h('span.dim', 'Occurs in: '), h('code', ex.rootWhere || ex.where)));
    if (ex.hint) body.push(h('p.dim', ex.hint));
    const buttons = [
      { label: 'Evaluate Formula…', left: true, action: function () { setTimeout(function () { OX.FormulaIDE.evaluateDialog(app, ex.chain.length ? ex.root : at); }, 0); } }
    ];
    if (ex.chain.length) buttons.push({ label: 'Go to Source', action: function () { goTo(app, ex.root); } });
    buttons.push({ label: 'Close', primary: true });
    OX.Dialogs.dialog({ title: ex.code + ' — ' + ex.title, width: 480, body: body, buttons: buttons });
  }

  // ---------- hover tooltip ----------
  let tip = null, tipKey = null, tipTimer = null;
  function hideTip() { clearTimeout(tipTimer); tipTimer = null; tipKey = null; if (tip) tip.style.display = 'none'; }
  function showTip(app, r, c, x, y) {
    const sh = app.sheet;
    const v = sh.getValue(r, c);
    let title, msg, hint = '';
    if (v instanceof OX.FormulaError) {
      const ex = A.explain(app.wb, sh, r, c);
      if (!ex) return;
      title = ex.code + ' · ' + ex.title; msg = ex.message; hint = ex.hint;
    } else if (errorChecking() && A.issueOf(sh.getCell(r, c)) === 'text') {
      title = 'Number stored as text'; msg = 'This number is formatted as text or preceded by an apostrophe, so calculations treat it as text.';
    } else return;
    if (!tip) { tip = document.createElement('div'); tip.className = 'err-tip'; tip.setAttribute('role', 'tooltip'); tip.id = 'err-tip'; document.body.appendChild(tip); }
    tip.innerHTML = '';
    tip.appendChild(OX.h('div.err-tip-title', title));
    tip.appendChild(OX.h('div.err-tip-msg', msg));
    if (hint) tip.appendChild(OX.h('div.err-tip-hint', hint));
    tip.style.display = 'block';
    const W = window.innerWidth, H = window.innerHeight, b = tip.getBoundingClientRect();
    tip.style.left = Math.max(4, Math.min(W - b.width - 8, x + 12)) + 'px';
    tip.style.top = (y + 18 + b.height > H - 4 ? Math.max(4, y - b.height - 10) : y + 18) + 'px';
  }
  function bindHover(app) {
    const g = app.grid, sc = g.scroller;
    sc.addEventListener('mousemove', function (e) {
      if (e.buttons || app.editor.active || g.dragging) { hideTip(); return; }
      const p = g.localXY(e), hh = g.hit(p.x, p.y);
      if (hh.area !== 'cell') { hideTip(); return; }
      const key = app.sheet.id + ':' + hh.r + ':' + hh.c;
      if (key === tipKey) return;
      hideTip();
      tipKey = key;
      const v = app.sheet.getValue(hh.r, hh.c);
      if (!(v instanceof OX.FormulaError) && !A.issueOf(app.sheet.getCell(hh.r, hh.c))) return;
      const x = e.clientX, y = e.clientY;
      tipTimer = setTimeout(function () { if (tipKey === key) showTip(app, hh.r, hh.c, x, y); }, 350);
    });
    sc.addEventListener('mouseleave', hideTip);
    sc.addEventListener('scroll', hideTip);
    sc.addEventListener('mousedown', function (e) {
      hideTip();
      if (!state.icons.length || e.button !== 0) return;
      const p = g.localXY(e);
      const hit = state.icons.find(function (ic) { return p.x >= ic.x && p.x <= ic.x + ic.w && p.y >= ic.y && p.y <= ic.y + ic.h; });
      if (!hit) return;
      e.preventDefault(); e.stopImmediatePropagation();
      const items = [{ header: true, label: hit.group.toOn ? 'Precedents on other sheets' : 'Dependents on other sheets' }];
      hit.group.refs.forEach(function (a) {
        const target = hit.group.toOn ? { sheet: a.from.sheet, r: a.from.r1, c: a.from.c1 } : { sheet: a.to.sheet, r: a.to.r, c: a.to.c };
        const label = hit.group.toOn ? OX.quoteSheetName(a.from.sheet.name) + '!' + OX.rangeAddr(a.from.r1, a.from.c1, a.from.r2, a.from.c2) : cellName(a.to.sheet, a.to.r, a.to.c);
        items.push({ label: 'Go to ' + label, action: function () { goTo(app, target); } });
      });
      OX.Menu.open(items, e.clientX, e.clientY);
    }, true);
    document.addEventListener('keydown', hideTip, true);
  }

  // ---------- tracing commands ----------
  function trace(app, kind) {
    syncWb(app);
    const a = app.sel.active, sh = app.sheet;
    const existing = state.traces.findIndex(function (t) { return t.kind === kind && t.sheet === sh && t.r === a.r && t.c === a.c; });
    if (existing >= 0) {
      const prev = state.arrows.length;
      state.traces[existing].levels++;
      recompute(app);
      if (state.arrows.length === prev) { state.traces[existing].levels--; OX.announce('No further ' + (kind === 'dep' ? 'dependents' : 'precedents') + ' to trace'); app.toast('There are no more ' + (kind === 'dep' ? 'dependents' : 'precedents') + ' to trace.'); return; }
    } else {
      state.traces.push({ kind: kind, sheet: sh, r: a.r, c: a.c, levels: 1 });
      const prev = state.arrows.length;
      recompute(app);
      if (state.arrows.length === prev) {
        state.traces.pop(); recompute(app);
        const msg = kind === 'dep' ? 'No formulas refer to the active cell.' : kind === 'err' ? 'The active cell doesn\'t contain an error that comes from other cells.' : 'The active cell doesn\'t contain a formula that refers to other cells.';
        app.toast(msg); OX.announce(msg);
        return;
      }
    }
    const n = state.arrows.filter(function (x) { return x.kind === (kind === 'err' ? 'err' : kind); }).length;
    OX.announce(n + ' ' + (kind === 'dep' ? 'dependent' : kind === 'err' ? 'error source' : 'precedent') + ' arrow' + (n === 1 ? '' : 's') + ' shown');
  }
  function removeArrows(app, kind) {
    syncWb(app);
    state.traces = kind ? state.traces.filter(function (t) { return kind === 'prec' ? t.kind === 'dep' : t.kind !== 'dep'; }) : [];
    recompute(app);
    OX.announce('Arrows removed');
  }

  // ---------- Error Checking (workbook-wide) ----------
  function collectIssues(app) {
    const out = [];
    const sheets = app.wb.sheets;
    const start = sheets.indexOf(app.sheet), a = app.sel.active;
    for (let i = 0; i < sheets.length; i++) {
      const sh = sheets[(start + i) % sheets.length];
      const list = [];
      sh.cells.forEach(function (cell, k) { if (A.issueOf(cell)) list.push(k); });
      list.sort(function (x, y) { return x - y; });
      let items = list.map(function (k) { return { sheet: sh, r: OX.keyRow(k), c: OX.keyCol(k) }; });
      if (i === 0) {
        const ak = a.r * 16384 + a.c;
        const after = items.filter(function (p) { return p.r * 16384 + p.c >= ak; });
        const before = items.filter(function (p) { return p.r * 16384 + p.c < ak; });
        items = after.concat(before);
      }
      out.push.apply(out, items);
    }
    return out;
  }
  function errorCheckingDialog(app) {
    if (app.editor.active && !app.editor.commit()) return;
    let list = collectIssues(app), idx = 0;
    if (!list.length) { app.alert('The error check has completed for the entire workbook. No errors were found.', 'Error Checking'); return; }
    const h = OX.h;
    const head = h('div.ec-head'), formula = h('div.ec-formula.mono'), title = h('div.ec-title'), msg = h('p.ec-msg'), pos = h('div.ec-pos.dim');
    const actions = h('div.ec-actions');
    const body = h('div.ec-body', { 'aria-live': 'polite' }, head, formula, title, msg, actions, pos);
    let dlg = null;
    const valid = function (p) { return app.wb.sheets.indexOf(p.sheet) >= 0 && A.issueOf(p.sheet.getCell(p.r, p.c)); };
    const btn = function (label, fn) { const b = h('button.btn', { type: 'button' }, label); b.addEventListener('click', fn); return b; };
    const show = function () {
      list = list.filter(valid);
      if (!list.length) { if (dlg) dlg.close(); app.alert('The error check has completed for the entire workbook.', 'Error Checking'); return; }
      idx = Math.max(0, Math.min(idx, list.length - 1));
      const p = list[idx];
      goTo(app, p);
      const cell = p.sheet.getCell(p.r, p.c);
      const kind = A.issueOf(cell);
      head.textContent = 'Error in cell ' + cellName(p.sheet, p.r, p.c);
      formula.textContent = p.sheet.getInput(p.r, p.c);
      actions.innerHTML = '';
      if (kind === 'text') {
        title.textContent = 'Number Stored as Text';
        msg.textContent = 'The number in this cell is formatted as text or preceded by an apostrophe.';
        actions.appendChild(btn('Convert to Number', function () { convertToNumber(app, [p]); show(); }));
      } else {
        const ex = A.explain(app.wb, p.sheet, p.r, p.c) || { code: cell.val.code, title: '', message: '' };
        title.textContent = ex.code + ' — ' + ex.title;
        msg.textContent = ex.message;
        actions.appendChild(btn('Show Calculation Steps…', function () { OX.FormulaIDE.evaluateDialog(app, p); }));
        if (ex.chain && ex.chain.length) actions.appendChild(btn('Go to Source', function () { goTo(app, ex.root); }));
      }
      actions.appendChild(btn('Ignore Error', function () { ignoreError(app, [p]); show(); }));
      actions.appendChild(btn('Edit in Formula Bar', function () { if (dlg) dlg.close(); goTo(app, p); editInFormulaBar(app); }));
      pos.textContent = (idx + 1) + ' of ' + list.length;
      OX.announce('Error in cell ' + cellName(p.sheet, p.r, p.c) + '. ' + title.textContent + '. ' + msg.textContent);
    };
    dlg = OX.Dialogs.dialog({ title: 'Error Checking', width: 500, modeless: true, body: body, buttons: [
      { label: 'Previous', left: true, action: function () { idx = (idx - 1 + list.length) % list.length; show(); return false; } },
      { label: 'Next', primary: true, action: function () {
        if (idx + 1 >= list.length) { list = list.filter(valid); if (dlg) dlg.close(); app.alert('The error check has completed for the entire workbook.', 'Error Checking'); return; }
        idx++; show(); return false;
      } },
      { label: 'Close' }
    ] });
    dlg.box.classList.add('ec-dialog');
    show();
    state.ecDialog = dlg;
  }

  // ---------- Watch Window ----------
  function watchRows(app) {
    syncWb(app);
    state.watches = state.watches.filter(function (w) { return app.wb.sheets.indexOf(w.sheet) >= 0; });
    return state.watches;
  }
  function addWatches(app) {
    syncWb(app);
    let added = 0;
    const ext = app.sheet.usedExtent();
    app.sel.ranges.forEach(function (rr) {
      const r2 = Math.min(rr.r2, Math.max(rr.r1, ext.r2)), c2 = Math.min(rr.c2, Math.max(rr.c1, ext.c2));
      for (let r = rr.r1; r <= r2 && added < 200; r++) for (let c = rr.c1; c <= c2 && added < 200; c++) {
        if (state.watches.some(function (w) { return w.sheet === app.sheet && w.r === r && w.c === c; })) continue;
        state.watches.push({ sheet: app.sheet, r: r, c: c }); added++;
      }
    });
    if (!OX.Panels.isOpen('watch')) openWatch(app); else OX.Panels.refresh();
    OX.announce(added + ' watch' + (added === 1 ? '' : 'es') + ' added');
  }
  function renderWatch(body, app) {
    body.innerHTML = '';
    const h = OX.h;
    const add = h('button.btn', { type: 'button' }, 'Add Watch');
    const del = h('button.btn', { type: 'button' }, 'Delete Watch');
    add.addEventListener('click', function () { addWatches(app); });
    const table = h('table.watch-table', { role: 'grid', 'aria-label': 'Watches' });
    const head = h('tr', ['Sheet', 'Name', 'Cell', 'Value', 'Formula'].map(function (t) { return h('th', { scope: 'col' }, t); }));
    table.appendChild(h('thead', head));
    const tb = h('tbody');
    table.appendChild(tb);
    const rows = watchRows(app);
    let sel = Math.min(state.watchSel || 0, rows.length - 1);
    const select = function (i, focus) {
      sel = state.watchSel = i;
      Array.from(tb.children).forEach(function (tr, j) { tr.classList.toggle('sel', j === i); tr.setAttribute('aria-selected', j === i ? 'true' : 'false'); });
      if (focus && tb.children[i]) tb.children[i].focus();
    };
    const remove = function () {
      if (sel < 0 || !rows[sel]) return;
      state.watches.splice(state.watches.indexOf(rows[sel]), 1);
      renderWatch(body, app);
      const trs = body.querySelectorAll('tbody tr');
      if (trs.length) trs[Math.min(sel, trs.length - 1)].focus(); else add.focus();
      OX.announce('Watch deleted');
    };
    del.addEventListener('click', remove);
    del.disabled = !rows.length;
    rows.forEach(function (w, i) {
      const v = w.sheet.getValue(w.r, w.c);
      const st = w.sheet.styleAt(w.r, w.c);
      const val = v === null ? '' : v instanceof OX.FormulaError ? v.code : OX.NumFmt.format(v, st && st.nf).text;
      const nm = app.nameForRange && w.sheet === app.sheet ? app.nameForRange({ r1: w.r, c1: w.c, r2: w.r, c2: w.c }) : '';
      const cell = w.sheet.getCell(w.r, w.c);
      const tr = h('tr', { tabindex: '-1', role: 'row', 'aria-selected': 'false' },
        h('td', w.sheet.name), h('td', nm || ''), h('td', OX.addr(w.r, w.c)),
        h('td.watch-val' + (v instanceof OX.FormulaError ? '.err' : ''), val), h('td.mono', cell && cell.f ? '=' + OX.Formula.toString(cell.f) : ''));
      tr.addEventListener('click', function () { select(i); });
      tr.addEventListener('dblclick', function () { goTo(app, w); });
      tr.addEventListener('keydown', function (e) {
        if (e.key === 'ArrowDown') { e.preventDefault(); select(Math.min(rows.length - 1, i + 1), true); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); select(Math.max(0, i - 1), true); }
        else if (e.key === 'Enter') { e.preventDefault(); goTo(app, w); app.focusGrid(); }
        else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); remove(); }
      });
      tb.appendChild(tr);
    });
    if (rows.length) { tb.children[Math.max(0, sel)].tabIndex = 0; select(Math.max(0, sel)); }
    body.appendChild(h('div.watch-toolbar', add, del));
    body.appendChild(rows.length ? table : h('p.dim.watch-empty', 'Select cells you want to keep an eye on, then click Add Watch. Their values update here as the workbook recalculates.'));
  }
  function openWatch(app) {
    OX.Panels.open('watch', { title: 'Watch Window', width: 440, render: function (body, a) { renderWatch(body, a); }, refresh: function (body, a) { renderWatch(body, a); } });
    OX.Ribbon.refresh && OX.Ribbon.refresh(app);
  }

  // ---------- icons, commands, ribbon ----------
  const P = function (d) { return '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">' + d + '</svg>'; };
  Object.assign(OX.ICONS, {
    tracePrec: P('<rect x="1.5" y="1.5" width="5" height="4" fill="none" stroke="currentColor" stroke-width="1.1"/><circle cx="4" cy="3.5" r="1.1" fill="' + ARROW + '"/><path d="M4 3.5 L12 11.5" stroke="' + ARROW + '" stroke-width="1.4"/><path d="M13.5 13 L9.6 12 L12.5 9.1 Z" fill="' + ARROW + '"/><rect x="9.5" y="10.5" width="5" height="4" fill="none" stroke="currentColor" stroke-width="1.1"/>'),
    traceDep: P('<rect x="9.5" y="1.5" width="5" height="4" fill="none" stroke="currentColor" stroke-width="1.1"/><circle cx="4" cy="12.5" r="1.1" fill="' + ARROW + '"/><path d="M4 12.5 L11.6 4.6" stroke="' + ARROW + '" stroke-width="1.4"/><path d="M13 3 L12.2 7 L9.2 4.1 Z" fill="' + ARROW + '"/><rect x="1.5" y="10.5" width="5" height="4" fill="none" stroke="currentColor" stroke-width="1.1"/>'),
    removeArrows: P('<path d="M2 13 L10 5" stroke="' + ARROW + '" stroke-width="1.4"/><path d="M11.5 3.5 L10.6 7.2 L7.8 4.4 Z" fill="' + ARROW + '"/><path d="M9.5 9.5 L14 14 M14 9.5 L9.5 14" stroke="#D2372C" stroke-width="1.6" stroke-linecap="round"/>'),
    showFormulas: '<span class="glyph serif" style="font-size:12px"><i>fx</i></span>',
    errorCheck: P('<rect x="1.5" y="2.5" width="13" height="11" fill="none" stroke="currentColor" stroke-width="1.1"/><path d="M1.5 2.5 L6 2.5 L1.5 7 Z" fill="' + TRIANGLE + '"/><path d="M6.5 8.5 L8.5 10.5 L12 6" fill="none" stroke="currentColor" stroke-width="1.4"/>'),
    evaluate: P('<rect x="1.5" y="3" width="13" height="10" rx="1" fill="none" stroke="currentColor" stroke-width="1.1"/><text x="3.4" y="10.6" font-size="6.5" font-family="Georgia,serif" font-style="italic" fill="currentColor">fx</text><path d="M9.5 6 L12.5 8 L9.5 10 Z" fill="currentColor"/>'),
    watch: P('<rect x="2" y="2.5" width="12" height="9" rx="1" fill="none" stroke="currentColor" stroke-width="1.2"/><circle cx="8" cy="7" r="2.3" fill="none" stroke="currentColor" stroke-width="1.2"/><circle cx="8" cy="7" r=".9" fill="currentColor"/><path d="M5.5 14 H10.5" stroke="currentColor" stroke-width="1.2"/>')
  });

  OX.events.on('init', function (app) {
    const reg = function (d) { OX.CommandRegistry.register(Object.assign({ category: 'Formula Auditing' }, d)); };
    reg({ id: 'audit.tracePrecedents', label: 'Trace Precedents', icon: 'tracePrec', keywords: 'arrows audit which cells feed affect this formula inputs sources referenced', run: function (a) { trace(a, 'prec'); } });
    reg({ id: 'audit.traceDependents', label: 'Trace Dependents', icon: 'traceDep', keywords: 'arrows audit which formulas use depend on this cell affected outputs', run: function (a) { trace(a, 'dep'); } });
    reg({ id: 'audit.traceError', label: 'Trace Error', icon: 'errorCheck', keywords: 'red arrows error source where does this error come from', run: function (a) { trace(a, 'err'); } });
    reg({ id: 'audit.removeArrows', label: 'Remove Arrows', icon: 'removeArrows', keywords: 'clear tracer arrows hide trace', run: function (a) { removeArrows(a); } });
    reg({ id: 'audit.removePrecedentArrows', label: 'Remove Precedent Arrows', keywords: 'clear tracer arrows', run: function (a) { removeArrows(a, 'prec'); } });
    reg({ id: 'audit.removeDependentArrows', label: 'Remove Dependent Arrows', keywords: 'clear tracer arrows', run: function (a) { removeArrows(a, 'dep'); } });
    reg({ id: 'audit.errorChecking', label: 'Error Checking…', icon: 'errorCheck', keywords: 'find errors check workbook formula problems green triangles numbers stored as text', run: function (a) { errorCheckingDialog(a); } });
    reg({ id: 'audit.errorOptions', label: 'Error Options', shortcut: { mac: 'Alt+Shift+F10', win: 'Alt+Shift+F10' }, keywords: 'smart tag error menu ignore convert', run: function (a) { openErrorMenu(a); } });
    reg({ id: 'audit.explainError', label: 'Explain Error…', keywords: 'why error help what does this error mean div/0 n/a ref name value', run: function (a) { explainDialog(a, { sheet: a.sheet, r: a.sel.active.r, c: a.sel.active.c }); } });
    reg({ id: 'audit.ignoreError', label: 'Ignore Error', keywords: 'dismiss green triangle', run: function (a) { const is = activeIssue(a); if (is) ignoreError(a, is.kind === 'text' ? textNumberCells(a) : [is]); } });
    reg({ id: 'audit.convertToNumber', label: 'Convert to Number', keywords: 'numbers stored as text fix convert text to numbers', run: function (a) { convertToNumber(a); } });
    reg({ id: 'audit.watchWindow', label: 'Watch Window', icon: 'watch', keywords: 'monitor watch cells values panel', run: function (a) { if (OX.Panels.isOpen('watch')) OX.Panels.close(); else openWatch(a); } });
    reg({ id: 'audit.addWatch', label: 'Add Watch', keywords: 'watch window monitor selected cells', run: function (a) { addWatches(a); } });
    reg({ id: 'audit.toggleErrorChecking', label: 'Background Error Checking', category: 'Formulas', keywords: 'green triangles error indicators enable disable', checked: function () { return errorChecking(); }, run: function (a) { OX.Settings.set('errorChecking', !errorChecking()); a.grid.requestRender(); } });
    OX.CommandRegistry.register({ id: 'showFormulas', keywords: 'formula view display formulas instead of values formula auditing' });

    OX.Ribbon.addGroup('formulas', { label: 'Formula Auditing', items: [
      { stack: [
        { icon: 'tracePrec', label: 'Trace Precedents', cmd: 'audit.tracePrecedents' },
        { icon: 'traceDep', label: 'Trace Dependents', cmd: 'audit.traceDependents' },
        { icon: 'removeArrows', label: 'Remove Arrows', cmd: 'audit.removeArrows', menu: function () { return [
          { label: 'Remove Arrows', action: function () { app.cmd('audit.removeArrows'); } },
          { label: 'Remove Precedent Arrows', action: function () { app.cmd('audit.removePrecedentArrows'); } },
          { label: 'Remove Dependent Arrows', action: function () { app.cmd('audit.removeDependentArrows'); } }]; } }
      ] },
      { stack: [
        { icon: 'showFormulas', label: 'Show Formulas', cmd: 'showFormulas', active: function () { return app.grid.showFormulas; } },
        { icon: 'errorCheck', label: 'Error Checking', cmd: 'audit.errorChecking', menu: function () { return [
          { label: 'Error Checking…', action: function () { app.cmd('audit.errorChecking'); } },
          { label: 'Trace Error', action: function () { app.cmd('audit.traceError'); } },
          { label: 'Explain Error…', action: function () { app.cmd('audit.explainError'); } },
          { sep: true },
          { label: 'Background Error Checking', checked: errorChecking(), action: function () { app.cmd('audit.toggleErrorChecking'); } }]; } },
        { icon: 'evaluate', label: 'Evaluate Formula', cmd: 'audit.evaluateFormula' }
      ] },
      { big: true, icon: 'watch', label: 'Watch Window', cmd: 'audit.watchWindow', active: function () { return OX.Panels.isOpen('watch'); } }
    ] }, { before: 'Calculation' });

    OX.events.on('change', function () {
      if (state.wb !== app.wb) syncWb(app);
      if (state.traces.length) state.arrows = computeArrows(app.wb, state.traces);
      if (OX.Panels.isOpen('watch')) OX.Panels.refresh();
      placeSmartTag(app);
    });
    OX.events.on('selection', function () { hideTip(); placeSmartTag(app); });
    OX.events.on('editor', function () { placeSmartTag(app); });
    OX.events.on('panel', function () { OX.Ribbon.refresh && OX.Ribbon.refresh(app); });
    OX.events.on('settings', function (s) { if (s && s.key === 'errorChecking') { app.grid.requestRender(); placeSmartTag(app); } });
    // Alt+Shift+F10 opens the error options (Excel's smart-tag shortcut)
    window.addEventListener('keydown', function (e) {
      if (e.key === 'F10' && e.altKey && e.shiftKey && !app.editor.active && !document.querySelector('.dialog-backdrop:not(.modeless)')) { e.preventDefault(); e.stopPropagation(); openErrorMenu(app); }
    }, true);
    setTimeout(function () { bindHover(app); }, 0);
  });

  OX.Audit.ui = { state: state, trace: trace, removeArrows: removeArrows, explainDialog: explainDialog, errorCheckingDialog: errorCheckingDialog, openWatch: openWatch, addWatches: addWatches, openErrorMenu: openErrorMenu, convertToNumber: convertToNumber, ignoreError: ignoreError };
})(globalThis.OX = globalThis.OX || {});
