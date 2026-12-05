/* Correctness tests for the data-table engine (js/big/*). Run in a browser page (tests/big/test.html):
 *   await runBigTests({forceMemory})  -> {backend, passed, failed, failures:[...], log:[...]}
 * The Python driver tests/big/run_tests.py runs it over http (OPFS) and file:// (memory backend). */
(function () {
  'use strict';

  let passed = 0, failed = 0;
  const failures = [], log = [];
  function ok(cond, msg) { if (cond) passed++; else { failed++; failures.push(msg); } }
  function eq(a, b, msg) {
    const x = JSON.stringify(a), y = JSON.stringify(b);
    if (x === y) { passed++; return; }
    failed++;
    let i = 0;
    if (Array.isArray(a) && Array.isArray(b)) { while (i < a.length && JSON.stringify(a[i]) === JSON.stringify(b[i])) i++; msg += ' [first difference at index ' + i + ']'; i = Math.max(0, i - 3); }
    const ga = Array.isArray(a) && i ? JSON.stringify(a.slice(i, i + 12)) : x, wb = Array.isArray(b) && i ? JSON.stringify(b.slice(i, i + 12)) : y;
    failures.push(msg + '\n   got: ' + ga.slice(0, 600) + '\n  want: ' + wb.slice(0, 600));
  }
  async function throwsAsync(fn, re, msg) {
    try { await fn(); failed++; failures.push(msg + ': did not throw'); }
    catch (e) { if (!re || re.test(e.message) || re.test(e.name)) passed++; else { failed++; failures.push(msg + ': wrong error ' + e.name + ': ' + e.message); } }
  }
  function blobOf(text) { return new Blob([text], { type: 'text/csv' }); }
  async function allRows(t, info) {
    info = info || await t.info();
    const out = [];
    for (let r = 0; r < info.rows; r += 10000) {
      const g = await t.getRows(r, 10000, 0, info.cols.length - 1);
      for (const row of g.values) out.push(row);
    }
    return out;
  }
  function csvField(v) {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function toCSV(header, rows) {
    return [header.map(csvField).join(',')].concat(rows.map(function (r) { return r.map(csvField).join(','); })).join('\r\n') + '\r\n';
  }

  // seeded PRNG
  function rng(seed) { let s = seed >>> 0; return function () { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

  // Excel sort order on wire values
  function rank(v) {
    if (v === null || v === undefined) return 9;
    if (typeof v === 'number') return 0;
    if (typeof v === 'string') return 1;
    if (typeof v === 'boolean') return 2;
    return 3;
  }
  function cmpVal(a, b, asc) {
    const ra = rank(a), rb = rank(b);
    if (ra === 9 || rb === 9) return ra === rb ? 0 : ra === 9 ? 1 : -1;
    let c;
    if (ra !== rb) c = ra - rb;
    else if (ra === 0) c = a < b ? -1 : a > b ? 1 : 0;
    else if (ra === 1) { const x = a.toLowerCase(), y = b.toLowerCase(); c = x < y ? -1 : x > y ? 1 : 0; }
    else if (ra === 2) c = (a ? 1 : 0) - (b ? 1 : 0);
    else c = 0;
    return asc ? c : -c;
  }
  function refSort(rows, keys) {
    const idx = rows.map(function (r, i) { return i; });
    idx.sort(function (i, j) {
      for (const k of keys) { const c = cmpVal(rows[i][k.col], rows[j][k.col], k.asc !== false); if (c) return c; }
      return i - j;
    });
    return idx.map(function (i) { return rows[i]; });
  }

  async function testImportTypes(store) {
    const csv = [
      'id,amount,name,when,flag,misc',
      '1,10.5,Alpha,2024-01-15,TRUE,"a,b"',
      '2,-3,beta,2023-12-31,FALSE,"line1\nline2"',
      '3,,Gamma,,true,"say ""hi"""',
      '4,1e3,"",2024-02-29,,#N/A',
      '5,"1,234.5",delta,1/2/2020,FALSE,$12.50',
      '6,0.1,=SUM(A1),2024-13-01,TRUE,50%',
      '7,007,\'0042,2024-1-5,FALSE, padded ',
      '8,123456789012345678,Épée,2000-01-01,TRUE,'
    ].join('\n');
    const info = await store.importCSV(blobOf(csv), { name: 'types' });
    const t = store.table(info.id);
    eq(info.cols.map(function (c) { return c.name; }), ['id', 'amount', 'name', 'when', 'flag', 'misc'], 'header names');
    eq(info.rows, 8, 'row count');
    const rows = await allRows(t, info);
    eq(rows[0], [1, 10.5, 'Alpha', 45306, true, 'a,b'], 'row 1');
    eq(rows[1], [2, -3, 'beta', 45291, false, 'line1\nline2'], 'row 2 (quoted newline)');
    eq(rows[2], [3, null, 'Gamma', null, true, 'say "hi"'], 'row 3 (blanks, escaped quotes)');
    eq(rows[3], [4, 1000, null, 45351, null, { e: '#N/A' }], 'row 4 (exp, empty quoted, leap day, error)');
    eq(rows[4], [5, 1234.5, 'delta', 43832, false, 12.5], 'row 5 (grouped number, m/d/yyyy, currency)');
    eq(rows[5], [6, 0.1, '=SUM(A1)', '2024-13-01', true, 0.5], 'row 6 (formula text, invalid date, percent)');
    eq(rows[6], [7, 7, '0042', 45296, false, ' padded '], 'row 7 (leading zeros, apostrophe, short iso date)');
    eq(rows[7], [8, 123456789012345680, 'Épée', 36526, true, null], 'row 8 (long int, utf-8)');
    eq(info.cols.map(function (c) { return c.kind; }), ['number', 'number', 'text', 'mixed', 'bool', 'mixed'], 'kinds');
    eq(info.cols[3].nf, 'm/d/yyyy', 'date nf');
    // header detection: numeric first row -> no header
    const i2 = await store.importCSV(blobOf('1,2\n3,4\n'), { name: 'nohdr' });
    eq([i2.rows, i2.cols.map(function (c) { return c.name; })], [2, ['Column1', 'Column2']], 'no header when first row numeric');
    // header with a blank first cell (an unnamed index column, as pandas writes): still a header
    const i2b = await store.importCSV(blobOf(',week,store\n0,2317,STOP\n1,2317,SHOP\n'), { name: 'idxhdr' });
    eq([i2b.rows, i2b.cols.map(function (c) { return c.name; })], [2, ['Column1', 'week', 'store']], 'header with blank first cell');
    const i2c = await store.importCSV(blobOf('a,,b\n1,2,3\n4,5,6\n'), { name: 'gaphdr' });
    eq(i2c.rows, 3, 'blank header cell after the first: not a header');
    const i3 = await store.importCSV(blobOf('a;b\n1;2\n3;4'), { name: 'semi' });
    eq([i3.rows, i3.cols.length, (await store.table(i3.id).getRows(1, 1)).values[0]], [2, 2, [3, 4]], 'semicolon delimiter, no trailing newline');
    const i4 = await store.importCSV(blobOf('x,y\n1,2\n3\n4,5,6\n'), { name: 'ragged' });
    eq((await allRows(store.table(i4.id), i4)), [[1, 2, null], [3, null, null], [4, 5, 6]], 'ragged rows add columns');
    const i5 = await store.importCSV(blobOf('﻿h1,h2\r\n"a\r\nb",2\r\n\r\nz,3\r\n'), { name: 'bom' });
    eq([i5.cols[0].name, await allRows(store.table(i5.id), i5)], ['h1', [['a\r\nb', 2], [null, null], ['z', 3]]], 'BOM, CRLF, blank line, quoted CRLF');
    for (const x of [info, i2, i3, i4, i5]) await store.deleteTable(x.id);
  }

  async function testChunkBoundaries(store) {
    // ~20 MB: quoted fields with embedded newlines, quotes and delimiters straddle the 8 MB read chunks
    const parts = ['k,txt,n\n'];
    const N = 120000;
    let expectSum = 0;
    for (let i = 0; i < N; i++) {
      const s = 'row ' + i + ' "q" ,\n' + 'x'.repeat(100 + (i % 37));
      parts.push(i + ',"' + s.replace(/"/g, '""') + '",' + (i % 1000) + '\n');
      expectSum += i % 1000;
    }
    const blob = new Blob(parts);
    ok(blob.size > 16 * 1048576, 'chunk test file is > 2 chunks (' + blob.size + ')');
    let progress = 0;
    const info = await store.importCSV(blob, { name: 'chunks', onProgress: function () { progress++; } });
    eq(info.rows, N, 'rows across chunks');
    const t = store.table(info.id);
    const agg = await t.aggregate(2, 0, N - 1);
    eq([agg.sum, agg.count], [expectSum, N], 'aggregate across chunks');
    const r = await t.getRows(0, 10000, 0, 2);
    let bad = 0;
    for (let i = 0; i < r.values.length; i++) {
      const want = 'row ' + i + ' "q" ,\n' + 'x'.repeat(100 + (i % 37));
      if (r.values[i][1] !== want || r.values[i][0] !== i) bad++;
    }
    eq(bad, 0, 'quoted multiline values intact');
    const last = await t.getRows(N - 1, 1);
    eq(last.values[0][0], N - 1, 'last row');
    await store.deleteTable(info.id);
  }

  function mixedRows(n, seed) {
    const R = rng(seed);
    const words = ['apple', 'Apple', 'APPLE', 'banana', 'cherry', 'Cherry pie', 'cherry pie a la mode', 'cherry pie a la carte',
      'zebra', 'éclair', 'Éclair', 'a', 'B', 'customer_000123', 'customer_000124', 'customer_000012', 'mañana'];
    const rows = [];
    for (let i = 0; i < n; i++) {
      const x = R();
      let v;
      if (x < 0.35) v = Math.round((R() - 0.5) * 2000) / (R() < 0.5 ? 1 : 8);
      else if (x < 0.7) v = words[Math.floor(R() * words.length)];
      else if (x < 0.8) v = R() < 0.5;
      else if (x < 0.85) v = { e: ['#N/A', '#DIV/0!', '#VALUE!'][Math.floor(R() * 3)] };
      else v = null;
      rows.push([i, v, Math.floor(R() * 5), words[Math.floor(R() * 4)]]);
    }
    return rows;
  }
  async function tableFromRows(store, name, header, rows) {
    const info = await store.createEmpty(name, header);
    const t = store.table(info.id);
    await t.insertRows(0, rows.length);
    const cells = [];
    rows.forEach(function (r, i) { r.forEach(function (v, j) { if (v !== null) cells.push({ row: i, col: j, value: v }); }); });
    for (let k = 0; k < cells.length; k += 20000) await t.setCells(cells.slice(k, k + 20000));
    return t;
  }

  async function testSort(store) {
    const rows = mixedRows(3000, 7);
    const t = await tableFromRows(store, 'sort', ['id', 'v', 'g', 'w'], rows);
    for (const keys of [[{ col: 1, asc: true }], [{ col: 1, asc: false }], [{ col: 2, asc: true }, { col: 1, asc: false }], [{ col: 3, asc: false }, { col: 2, asc: true }], [{ col: 0, asc: false }]]) {
      // sorting is relative to the current order: reference must start from the current display order
      const before = await allRows(t);
      await t.sort(keys);
      const got = await allRows(t);
      const want = refSort(before, keys);
      eq(got.map(function (r) { return [r[0], r[1], r[2], r[3]]; }), want.map(function (r) { return [r[0], r[1], r[2], r[3]]; }), 'sort ' + JSON.stringify(keys));
    }
    const info = await t.info();
    eq(info.sort, [{ col: 0, asc: false }], 'info.sort');
    await store.deleteTable(t.id);

    // multi-run external merge: force tiny in-memory runs
    await store.config({ sortBudgetMB: 2 });
    const big = [];
    const R = rng(3);
    for (let i = 0; i < 150000; i++) big.push([i, R() < 0.1 ? null : (R() < 0.5 ? Math.floor(R() * 1000) : 'k' + Math.floor(R() * 300) + (R() < 0.3 ? '-long-suffix-' + Math.floor(R() * 5) : ''))]);
    const csv = toCSV(['i', 'v'], big);
    const bi = await store.importCSV(blobOf(csv), { name: 'merge' });
    const bt = store.table(bi.id);
    let src = await allRows(bt, bi);
    for (const keys of [[{ col: 1, asc: true }], [{ col: 1, asc: false }]]) {
      await bt.sort(keys);
      const got = await allRows(bt);
      const want = refSort(src, keys);
      eq(got, want, 'merged-run sort ' + JSON.stringify(keys));
      src = got;
      // small windows on a permuted table use point reads; must agree with the bulk path
      let mism = 0;
      for (const st of [0, 777, 51234, 149980]) {
        const w = (await bt.getRows(st, 20)).values;
        for (let i = 0; i < w.length; i++) if (JSON.stringify(w[i]) !== JSON.stringify(got[st + i])) mism++;
      }
      eq(mism, 0, 'sparse getRows agrees with bulk read');
    }
    await store.config({ sortBudgetMB: 256 });
    await store.deleteTable(bi.id);
  }

  async function testFilterDistinctAggregate(store) {
    const rows = mixedRows(2000, 11);
    const t = await tableFromRows(store, 'filter', ['id', 'v', 'g', 'w'], rows);
    await t.setColumnProps(1, { nf: '0.00' });
    const disp = function (v) {
      if (v === null) return '';
      if (typeof v === 'number') return OX.NumFmt.format(v, '0.00').text;
      if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
      if (typeof v === 'object') return v.e;
      return v;
    };
    const check = async function (filters, pred, msg) {
      const info = await t.filter(filters);
      const got = await allRows(t, info);
      const want = rows.filter(pred);
      eq(got.map(function (r) { return r[0]; }), want.map(function (r) { return r[0]; }), msg);
      return info;
    };
    await check({ 2: { values: ['1', '3'] } }, function (r) { return r[2] === 1 || r[2] === 3; }, 'values filter');
    await check({ 1: { values: ['apple', ''] } }, function (r) { return r[1] === null || (typeof r[1] === 'string' && r[1].toLowerCase() === 'apple'); }, 'values filter case-insensitive + blanks');
    await check({ 1: { values: ['5.00', '-3.13'] } }, function (r) { return typeof r[1] === 'number' && (disp(r[1]) === '5.00' || disp(r[1]) === '-3.13'); }, 'values filter on formatted numbers');
    await check({ 1: { cond: { op: 'gt', v: 100 } } }, function (r) { return typeof r[1] === 'number' && r[1] > 100; }, 'cond gt');
    await check({ 1: { cond: { op: 'le', v: '0' } } }, function (r) { return typeof r[1] === 'number' && r[1] <= 0; }, 'cond le (string number)');
    await check({ 1: { cond: { op: 'contains', v: 'PIE' } } }, function (r) { return disp(r[1]).toLowerCase().indexOf('pie') >= 0; }, 'cond contains');
    await check({ 1: { cond: { op: 'begins', v: 'ch' } }, 2: { values: ['0', '4'] } }, function (r) { return disp(r[1]).toLowerCase().startsWith('ch') && (r[2] === 0 || r[2] === 4); }, 'two filters');
    await check({ 1: { cond: { op: 'ne', v: 'apple' } } }, function (r) { return disp(r[1]).toLowerCase() !== 'apple'; }, 'cond ne (blanks pass)');
    await check({ 3: { cond: { op: 'eq', v: 'ch*' } } }, function (r) { return /^ch/i.test(r[3]); }, 'cond eq wildcard');
    await check({ 1: { cond: { op: 'ends', v: '.50' } } }, function (r) { return typeof r[1] === 'number' && disp(r[1]).endsWith('.50'); }, 'cond ends on number display');
    // distinct over rows passing other filters
    await t.filter({ 2: { values: ['2'] }, 3: { values: ['apple'] } });
    const d = await t.distinct(3);
    const want = new Map();
    rows.filter(function (r) { return r[2] === 2; }).forEach(function (r) { const k = r[3].toLowerCase(); want.set(k, (want.get(k) || 0) + 1); });
    eq(d.values.map(function (x) { return [x.display.toLowerCase(), x.count]; }).sort(), Array.from(want.entries()).sort(), 'distinct ignores own filter');
    const dv = await t.distinct(1, 5);
    eq([dv.values.length, dv.truncated], [5, true], 'distinct limit');
    // aggregate over the filtered view
    const inView = rows.filter(function (r) { return r[2] === 2 && r[3].toLowerCase() === 'apple'; });
    const nums = inView.map(function (r) { return r[1]; }).filter(function (v) { return typeof v === 'number'; });
    const ag = await t.aggregate(1, 0, inView.length - 1);
    eq([ag.count, ag.numCount, ag.min, ag.max], [inView.filter(function (r) { return r[1] !== null; }).length, nums.length, nums.length ? Math.min.apply(null, nums) : null, nums.length ? Math.max.apply(null, nums) : null], 'aggregate filtered');
    ok(Math.abs(ag.sum - nums.reduce(function (a, b) { return a + b; }, 0)) < 1e-6, 'aggregate sum');
    const ag2 = await t.aggregate(0, 2, 4);
    eq(ag2.sum, inView.slice(2, 5).reduce(function (a, r) { return a + r[0]; }, 0), 'aggregate partial range');
    // filter + sort interplay
    await t.sort([{ col: 0, asc: false }]);
    const g = await allRows(t);
    eq(g.map(function (r) { return r[0]; }), inView.map(function (r) { return r[0]; }).reverse(), 'sort keeps filter');
    const cleared = await t.filter(null);
    eq([cleared.rows, cleared.filters], [2000, null], 'clear filter');
    await store.deleteTable(t.id);
  }

  async function testFormulas(store) {
    const rows = [];
    const R = rng(5);
    for (let i = 0; i < 3000; i++) {
      const a = R() < 0.05 ? null : R() < 0.05 ? 'txt' : R() < 0.05 ? '12' : Math.round((R() - 0.3) * 100) / 4;
      const b = R() < 0.1 ? 0 : R() < 0.05 ? null : R() < 0.03 ? true : Math.round((R() - 0.5) * 40) / 2;
      rows.push([a, b, ['x', 'y', 'z'][i % 3]]);
    }
    const t = await tableFromRows(store, 'calc', ['a', 'b', 'c'], rows);
    // reference evaluator: the normal engine on a scratch sheet
    const wb = OX.Workbook.create(1), sh = wb.sheets[0];
    const evalRef = function (formula, row, extra) {
      const cells = new Map();
      row.concat(extra || []).forEach(function (v, j) { if (v !== null) cells.set(16384 + j, { v: typeof v === 'object' && v && v.e ? OX.err(v.e) : v }); });
      sh.cells = cells;
      let v = wb.evaluateFormula(formula, sh, 1, 9);
      if (Array.isArray(v)) v = v[0][0];
      if (v instanceof OX.FormulaError) return { e: v.code };
      return v;
    };
    const norm = function (v) { return typeof v === 'number' ? +v.toPrecision(14) : v; };
    const formulas = ['=A2*B2', '=A2/B2', '=(A2+B2)*2-A2%', '=A2^2-B2', '=A2>B2', '=A2<=B2*2', '=A2=B2', '=-A2+0.1-0.1', '=A2-B2-A2+B2',
      '=IF(A2>B2,"big",IF(A2<B2,"small",""))', '=A2&"-"&C2', '=ROUND(A2/3,2)', '=IFERROR(A2/B2,"err")', '=LEN(C2)+A2', '=UPPER(C2)', '=SUM(A2:B2)'];
    let cols = 3;
    for (const f of formulas) {
      const info = await t.addColumn('f' + cols, cols);
      await t.setColumnFormula(cols, f);
      const got = (await allRows(t)).map(function (r) { return r[cols]; });
      let bad = 0, first = '';
      for (let i = 0; i < rows.length; i++) {
        const w = evalRef(f, rows[i]);
        if (JSON.stringify(norm(got[i])) !== JSON.stringify(norm(w))) { bad++; if (!first) first = 'row ' + i + ' ' + JSON.stringify(rows[i]) + ' got ' + JSON.stringify(got[i]) + ' want ' + JSON.stringify(w); }
      }
      eq(bad, 0, 'formula ' + f + ' matches engine (' + first + ')');
      eq((await t.info()).cols[cols].formula, f, 'formula text ' + f);
      void info;
      cols++;
    }
    // whole-column aggregates
    await t.addColumn('agg', cols);
    await t.setColumnFormula(cols, '=A2/SUM(A:A)');
    const sumA = rows.reduce(function (s, r) { return s + (typeof r[0] === 'number' ? r[0] : 0); }, 0);
    const r5 = (await t.getRows(5, 1)).values[0];
    ok(typeof rows[5][0] !== 'number' || Math.abs(r5[cols] - rows[5][0] / sumA) < 1e-12, 'SUM(A:A) precomputed');
    await t.setColumnFormula(cols, '=COUNTIF(C:C,"x")+SUMIF(C:C,"y",B:B)*0+AVERAGE(B:B)*0+MAX(A:A)-MAX(A:A)');
    eq((await t.getRows(0, 1)).values[0][cols], 1000, 'COUNTIF whole column');
    // errors
    await throwsAsync(function () { return t.setColumnFormula(0, '=A3*2'); }, /same row/, 'other-row reference rejected');
    await throwsAsync(function () { return t.setColumnFormula(cols, '=' + OX.colToName(cols) + '2+1'); }, /itself/, 'self reference rejected');
    await throwsAsync(function () { return t.setColumnFormula(3, '=A:A*2'); }, /Whole-column/, 'C:C outside aggregate rejected');
    await throwsAsync(function () { return t.setColumnFormula(3, '=Sheet2!A2'); }, /columns of this table/, 'other sheet rejected');
    await throwsAsync(function () { return t.setColumnFormula(3, '=A2*('); }, /problem/, 'syntax error rejected');
    // chain + setCells recompute
    const n0 = cols + 1;
    await t.addColumn('chain', n0);
    await t.setColumnFormula(n0, '=D2+1');
    await t.setCells([{ row: 0, col: 0, value: 6 }, { row: 0, col: 1, value: 7 }]);
    const r0 = (await t.getRows(0, 1)).values[0];
    eq([r0[3], r0[n0]], [42, 43], 'setCells recomputes dependents (chain)');
    await throwsAsync(function () { return t.setColumnFormula(3, '=' + OX.colToName(n0) + '2'); }, /circular/, 'circular chain rejected');
    eq((await t.info()).cols[3].formula, '=A2*B2', 'failed setColumnFormula leaves formula');
    await throwsAsync(function () { return t.setCells([{ row: 0, col: 3, value: 1 }]); }, /calculated column/, 'edit of calculated cell rejected');
    // insert rows computes formulas for new rows
    await t.insertRows(0, 2);
    const ins = (await t.getRows(0, 3)).values;
    eq([ins[0][3], ins[0][n0], ins[2][3]], [0, 1, 42], 'insertRows evaluates formulas');
    // delete a referenced column -> #REF!
    await t.deleteColumns(1, 1);
    const afterDel = await t.info();
    eq(afterDel.cols[2].formula, '=A2*#REF!', 'formula after deleting referenced column');
    eq((await t.getRows(2, 1)).values[0][2], { e: '#REF!' }, '#REF! values after delete');
    // remove formula keeps values
    await t.setColumnFormula(2, null);
    eq((await t.info()).cols[2].formula, null, 'formula removed');
    await t.setCells([{ row: 2, col: 2, value: 5 }]);
    eq((await t.getRows(2, 1)).values[0][2], 5, 'former calculated column editable');
    await store.deleteTable(t.id);
  }

  async function testEditsStructure(store) {
    const base = [];
    for (let i = 0; i < 50; i++) base.push([i, 'r' + i, i % 2 === 0]);
    const t = await tableFromRows(store, 'edit', ['n', 's', 'b'], base);
    const model = base.map(function (r) { return r.slice(); });
    await t.setCells([{ row: 3, col: 1, value: 'changed' }, { row: 4, col: 0, value: null }, { row: 5, col: 2, value: { e: '#DIV/0!' } }]);
    model[3][1] = 'changed'; model[4][0] = null; model[5][2] = { e: '#DIV/0!' };
    eq(await allRows(t), model, 'setCells');
    await t.insertRows(10, 3); model.splice(10, 0, [null, null, null], [null, null, null], [null, null, null]);
    await t.deleteRows(0, 2); model.splice(0, 2);
    eq(await allRows(t), model, 'insert/delete rows');
    // with a sort and a filter active
    await t.sort([{ col: 0, asc: false }]);
    let sorted = refSort(model, [{ col: 0, asc: false }]);
    await t.filter({ 2: { values: ['TRUE'] } });
    let view = sorted.filter(function (r) { return r[2] === true; });
    eq(await allRows(t), view, 'sorted + filtered');
    await t.deleteRows(1, 2);
    const gone = view.splice(1, 2);
    sorted = sorted.filter(function (r) { return gone.indexOf(r) < 0; });
    eq(await allRows(t), view, 'delete in filtered view');
    await t.insertRows(1, 1);
    view.splice(1, 0, [null, null, null]);
    eq(await allRows(t), view, 'insert in filtered view');
    await t.setCells([{ row: 1, col: 1, value: 'new' }]);
    view[1][1] = 'new';
    await t.filter(null);
    const all = await allRows(t);
    eq(all.length, sorted.length + 1, 'unfiltered row count after edits');
    ok(all.some(function (r) { return r[1] === 'new'; }), 'inserted row present after unfilter');
    // compact keeps display data
    const before = await allRows(t);
    await t.compact();
    eq(await allRows(t), before, 'compact preserves rows');
    // columns
    await t.addColumn('extra', 1);
    let info = await t.info();
    eq(info.cols.map(function (c) { return c.name; }), ['n', 'extra', 's', 'b'], 'addColumn');
    await t.setColumnProps(1, { name: 'renamed', width: 120, nf: '0.0', style: { b: true } });
    info = await t.info();
    eq([info.cols[1].name, info.cols[1].width, info.cols[1].nf, info.cols[1].style], ['renamed', 120, '0.0', { b: true }], 'setColumnProps');
    await t.deleteColumns(1, 2);
    info = await t.info();
    eq(info.cols.map(function (c) { return c.name; }), ['n', 'b'], 'deleteColumns');
    await store.deleteTable(t.id);
  }

  async function testFindReplaceExport(store) {
    const rows = [[1, 'Apple pie', 3.5], [2, 'banana', 10], [3, 'APPLE', null], [4, 'cherry, "red"', 0.25], [5, 'line\nbreak', 1e-7], [6, 'apple', true]];
    const info0 = await store.importCSV(blobOf(toCSV(['id', 'name', 'x'], rows)), { name: 'find' });
    const t = store.table(info0.id);
    eq(await t.find('apple'), { row: 0, col: 1 }, 'find first');
    eq(await t.find('apple', { fromRow: 0, fromCol: 1 }), { row: 2, col: 1 }, 'find next');
    eq(await t.find('apple', { fromRow: 5, fromCol: 1 }), { row: 0, col: 1 }, 'find wraps');
    eq(await t.find('apple', { fromRow: 2, fromCol: 1, backwards: true }), { row: 0, col: 1 }, 'find backwards');
    eq(await t.find('APPLE', { matchCase: true }), { row: 2, col: 1 }, 'find match case');
    eq(await t.find('apple', { wholeCell: true }), { row: 2, col: 1 }, 'find whole cell');
    eq(await t.find('10'), { row: 1, col: 2 }, 'find number display');
    eq(await t.find('zzz'), null, 'find none');
    eq(await t.replaceAll('apple', 'pear'), 3, 'replaceAll count');
    eq((await allRows(t)).map(function (r) { return r[1]; }), ['pear pie', 'banana', 'pear', 'cherry, "red"', 'line\nbreak', 'pear'], 'replaceAll values');
    eq(await t.replaceAll('10', '11'), 1, 'replace in number');
    eq((await t.getRows(1, 1)).values[0][2], 11, 'replaced number stays a number');
    // export round trip
    const blob = await t.exportCSV(null);
    const text = await blob.text();
    ok(text.startsWith('id,name,x\r\n1,pear pie,3.5\r\n'), 'export text: ' + JSON.stringify(text.slice(0, 40)));
    const back = await store.importCSV(blob, { name: 'roundtrip' });
    eq(await allRows(store.table(back.id)), await allRows(t), 'export/import round trip');
    // streaming export into a WritableStream
    const chunks = [];
    const ws = new WritableStream({ write: function (c) { chunks.push(c); } });
    const r = await t.exportCSV(ws, { delimiter: ';', limit: 2 });
    const s = await new Blob(chunks).text();
    eq([s, r.rows], ['id;name;x\r\n1;pear pie;3.5\r\n2;banana;11\r\n', 2], 'streamed export with delimiter + limit');
    await store.deleteTable(back.id);
    await store.deleteTable(t.id);
  }

  async function testCancel(store) {
    const N = 1500000;
    const parts = ['a,b\n'];
    const R = rng(9);
    for (let i = 0; i < N; i += 1000) {
      let s = '';
      for (let k = 0; k < 1000; k++) s += Math.floor(R() * 1e9) + ',w' + Math.floor(R() * 1e6) + '\n';
      parts.push(s);
    }
    const blob = new Blob(parts);
    // cancel import
    const ac = new AbortController();
    const before = (await store.listTables()).length;
    const p = store.importCSV(blob, { name: 'cancel', signal: ac.signal, onProgress: function (pr) { if (pr.rows > 100000) ac.abort(); } });
    await throwsAsync(function () { return p; }, /AbortError/, 'import cancel rejects');
    eq((await store.listTables()).length, before, 'cancelled import leaves no table');
    const info = await store.importCSV(blob, { name: 'cancel2' });
    const t = store.table(info.id);
    const first = await t.getRows(0, 20);
    for (const op of [
      function (sig) { return t.sort([{ col: 1, asc: true }], { signal: sig }); },
      function (sig) { return t.filter({ 0: { cond: { op: 'gt', v: 5e8 } } }, { signal: sig }); },
      function (sig) { return t.setColumnFormula(1, '=IF(A2>5,TEXT(A2,"0.0")&"x",A2)', { signal: sig }); }
    ]) {
      const ac2 = new AbortController();
      const pr = op(ac2.signal);
      setTimeout(function () { ac2.abort(); }, 30);
      await throwsAsync(function () { return pr; }, /AbortError/, 'op cancel rejects: ' + op.toString().slice(30, 80));
      const i2 = await t.info();
      eq([i2.sort, i2.filters, i2.cols[1].formula, i2.rows], [null, null, null, N], 'cancelled op leaves table unchanged');
      eq(await t.getRows(0, 20), first, 'cancelled op leaves data unchanged');
    }
    const ac3 = new AbortController(); ac3.abort();
    await throwsAsync(function () { return t.sort([{ col: 0 }], { signal: ac3.signal }); }, /AbortError/, 'pre-aborted signal');
    await store.deleteTable(info.id);
  }

  async function runBigTests(opts) {
    opts = opts || {};
    passed = 0; failed = 0; failures.length = 0; log.length = 0;
    const t0 = performance.now();
    const store = await OX.BigStore.open({ forceMemory: !!opts.forceMemory });
    // clean slate (except a persistence fixture)
    for (const x of await store.listTables()) if (x.name !== 'persist') await store.deleteTable(x.id);
    const suites = [testImportTypes, testChunkBoundaries, testSort, testFilterDistinctAggregate, testFormulas, testEditsStructure, testFindReplaceExport, testCancel];
    for (const s of suites) {
      const ts = performance.now();
      const f0 = failed;
      try { await s(store); } catch (e) { failed++; failures.push(s.name + ' threw: ' + (e && e.stack || e)); }
      log.push(s.name + ': ' + (failed === f0 ? 'ok' : 'FAILED') + ' (' + Math.round(performance.now() - ts) + ' ms)');
    }
    return { backend: store.backend, passed: passed, failed: failed, failures: failures.slice(), log: log.slice(), ms: Math.round(performance.now() - t0) };
  }

  // persistence fixture: create on one page load, verify after reload
  async function persistSetup() {
    const store = await OX.BigStore.open();
    for (const x of await store.listTables()) if (x.name === 'persist') await store.deleteTable(x.id);
    const info = await store.importCSV(blobOf('k,v\n1,one\n2,two\n3,three\n'), { name: 'persist' });
    const t = store.table(info.id);
    await t.setCells([{ row: 1, col: 1, value: 'TWO' }]);
    await t.sort([{ col: 0, asc: false }]);
    await t.filter({ 0: { cond: { op: 'ge', v: 2 } } });
    await t.addColumn('calc', 2);
    await t.setColumnFormula(2, '=A2*10');
    await t.setColumnProps(1, { width: 99 });
    return { backend: store.backend, rows: (await t.getRows(0, 10)).values };
  }
  async function persistCheck() {
    const store = await OX.BigStore.open();
    const list = await store.listTables();
    const x = list.find(function (i) { return i.name === 'persist'; });
    if (!x) return { found: false, names: list.map(function (i) { return i.name; }) };
    const t = store.table(x.id);
    const r = { found: true, backend: store.backend, info: x, rows: (await t.getRows(0, 10)).values };
    await store.deleteTable(x.id);
    return r;
  }

  window.runBigTests = runBigTests;
  window.persistSetup = persistSetup;
  window.persistCheck = persistCheck;
})();
