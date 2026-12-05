/* Minimal test harness for jsc / browser. */
(function (G) {
  const T = G.T = { passed: 0, failed: 0, failures: [], current: '' };
  T.suite = function (name, fn) { T.current = name; try { fn(); } catch (e) { T.fail('suite threw: ' + e + '\n' + (e.stack || '')); } };
  T.fail = function (msg) { T.failed++; T.failures.push('[' + T.current + '] ' + msg); };
  T.pass = function () { T.passed++; };
  function fmt(v) {
    if (v instanceof OX.FormulaError) return v.code;
    if (Array.isArray(v)) return '[' + v.map(fmt).join(',') + ']';
    if (typeof v === 'string') return JSON.stringify(v);
    return String(v);
  }
  T.fmt = fmt;
  function same(a, b, tol) {
    if (a instanceof OX.FormulaError && typeof b === 'string') return a.code === b;
    if (a instanceof OX.FormulaError || b instanceof OX.FormulaError) return a instanceof OX.FormulaError && b instanceof OX.FormulaError && a.code === b.code;
    if (typeof b === 'string' && b[0] === '#' && a instanceof OX.FormulaError) return a.code === b;
    if (Array.isArray(a) || Array.isArray(b)) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) if (!same(a[i], b[i], tol)) return false;
      return true;
    }
    if (typeof a === 'number' && typeof b === 'number') {
      if (tol) return Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));
      return a === b || Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b));
    }
    return a === b;
  }
  T.eq = function (actual, expected, msg, tol) {
    if (typeof expected === 'string' && /^#[A-Z/0!?]+[!?A]?$/.test(expected) && actual instanceof OX.FormulaError) {
      if (actual.code === expected) return T.pass();
      return T.fail((msg || '') + ' expected ' + expected + ' got ' + fmt(actual));
    }
    if (same(actual, expected, tol)) T.pass();
    else T.fail((msg || '') + ' expected ' + fmt(expected) + ' got ' + fmt(actual));
  };
  T.ok = function (cond, msg) { if (cond) T.pass(); else T.fail(msg || 'assertion failed'); };
  /** Build a workbook. cells: {'A1': input, 'Sheet2!B2': input}. */
  T.wb = function (cells, sheets) {
    const wb = OX.Workbook.create(1);
    (sheets || []).forEach(function (n, i) { if (i === 0) wb.sheets[0].name = n; else wb.sheets.push(new OX.Sheet(wb, n)); });
    wb.beginTx('init');
    for (const a in cells) {
      let sh = wb.sheets[0], ad = a;
      if (a.indexOf('!') > 0) { sh = wb.getSheet(a.split('!')[0]); ad = a.split('!')[1]; }
      const p = OX.parseAddr(ad);
      const res = wb.setInput(sh, p.r, p.c, cells[a]);
      if (!res.ok) T.fail('setInput ' + a + ' ' + cells[a] + ': ' + res.error);
    }
    wb.commitTx();
    wb.undoStack = [];
    return wb;
  };
  T.val = function (wb, a) {
    let sh = wb.sheets[0], ad = a;
    if (a.indexOf('!') > 0) { sh = wb.getSheet(a.split('!')[0]); ad = a.split('!')[1]; }
    const p = OX.parseAddr(ad);
    return sh.getValue(p.r, p.c);
  };
  /** Evaluate a formula with optional cells. Returns final value (spill arrays returned as matrix). */
  T.calc = function (formula, cells) {
    const all = Object.assign({}, cells || {});
    all['ZZ1000'] = formula;
    const wb = T.wb(all);
    const cell = wb.sheets[0].getCell(999, OX.nameToCol('ZZ'));
    if (cell.arr) return cell.arr;
    return cell.val;
  };
  /** Assert a formula's result. */
  T.f = function (formula, expected, cells, tol) { T.eq(T.calc(formula, cells), expected, formula, tol); };
  T.report = function () {
    const lines = T.failures.slice(0, 200);
    lines.push('PASSED ' + T.passed + '  FAILED ' + T.failed);
    return lines.join('\n');
  };
})(globalThis);
