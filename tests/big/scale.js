/* In-page helpers for tests/big/scale_test.py (100M-row benchmark). All times in ms. */
(function () {
  'use strict';
  const S = {};
  let store = null, t = null;
  function rnd(seed) { let s = seed >>> 0; return function () { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
  async function timed(fn) { const t0 = performance.now(); const r = await fn(); return { ms: Math.round(performance.now() - t0), r: r }; }

  S.open = async function () {
    store = await OX.BigStore.open();
    for (const x of await store.listTables()) if (x.name === 'scale') await store.deleteTable(x.id);
    return store.backend;
  };
  S.reopen = async function () {
    store = await OX.BigStore.open();
    const x = (await store.listTables()).find(function (i) { return i.name === 'scale'; });
    t = x ? store.table(x.id) : null;
    return x || null;
  };
  S.importFile = async function () {
    const file = document.getElementById('file').files[0];
    let last = null, samples = [];
    const r = await timed(function () {
      return store.importCSV(file, { name: 'scale', onProgress: function (p) { last = p; samples.push([Math.round(performance.now()), p.bytes, p.rows]); } });
    });
    t = store.table(r.r.id);
    return { ms: r.ms, bytes: file.size, info: r.r, progressEvents: samples.length };
  };
  S.info = function () { return t.info(); };
  S.stats = function () { return store.stats(); };
  /** getRows of one screen (50 rows x all columns) at random positions incl. the last row: cold, then the same again (warm). */
  S.screens = async function (n, seed) {
    const info = await t.info();
    const R = rnd(seed || 1);
    const pos = [];
    for (let i = 0; i < n - 1; i++) pos.push(Math.floor(R() * (info.rows - 50)));
    pos.push(info.rows - 50);
    const cold = [], warm = [];
    let last = null;
    for (const p of pos) { const x = await timed(function () { return t.getRows(p, 50, 0, info.cols.length - 1); }); cold.push(x.ms); last = x.r; }
    for (const p of pos) { const x = await timed(function () { return t.getRows(p, 50, 0, info.cols.length - 1); }); warm.push(x.ms); }
    // scrolling: 200 consecutive screens from a random place
    const start = Math.floor(R() * (info.rows - 20000));
    const scroll = [];
    for (let i = 0; i < 200; i++) { const x = await timed(function () { return t.getRows(start + i * 50, 50, 0, info.cols.length - 1); }); scroll.push(x.ms); }
    return { positions: pos, cold: cold, warm: warm, scroll: scroll, lastRow: last.values[last.values.length - 1] };
  };
  S.aggregate = async function (col) {
    const info = await t.info();
    return timed(function () { return t.aggregate(col, 0, info.rows - 1); });
  };
  S.sort = async function (keys) {
    const x = await timed(function () { return t.sort(keys); });
    // verify: first/last 5000 rows non-decreasing in the key, plus a few random windows
    const info = x.r;
    const col = keys[0].col, asc = keys[0].asc !== false;
    let bad = 0;
    const R = rnd(7);
    const starts = [0, info.rows - 5000];
    for (let i = 0; i < 5; i++) starts.push(Math.floor(R() * (info.rows - 5000)));
    for (const st of starts) {
      const g = await t.getRows(st, 5000, col, col);
      for (let i = 1; i < g.values.length; i++) {
        const a = g.values[i - 1][0], b = g.values[i][0];
        if (a === null || b === null) { if (a === null && b !== null) bad++; continue; }
        const c = typeof a === 'string' ? (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0) : (a < b ? -1 : a > b ? 1 : 0);
        if (asc ? c > 0 : c < 0) bad++;
      }
    }
    const first = await t.getRows(0, 3, 0, info.cols.length - 1);
    return { ms: x.ms, unsortedPairs: bad, first: first.values };
  };
  S.filter = async function (filters) { const x = await timed(function () { return t.filter(filters); }); return { ms: x.ms, rows: x.r.rows }; };
  S.addFormula = async function (name, formula) {
    let info = await t.addColumn(name);
    const col = info.cols.length - 1;
    const x = await timed(function () { return t.setColumnFormula(col, formula); });
    const g = await t.getRows(0, 5, 0, col);
    return { ms: x.ms, col: col, sample: g.values, kind: x.r.cols[col].kind };
  };
  S.exportFirst = async function (n) {
    const x = await timed(function () { return t.exportCSV(null, { limit: n }); });
    const head = await x.r.slice(0, 200).text();
    return { ms: x.ms, bytes: x.r.size, head: head };
  };
  S.distinct = async function (col) { const x = await timed(function () { return t.distinct(col); }); return { ms: x.ms, n: x.r.values.length, truncated: x.r.truncated, first: x.r.values.slice(0, 3) }; };
  S.find = async function (text) { const x = await timed(function () { return t.find(text, { fromRow: 0, fromCol: 0 }); }); return { ms: x.ms, hit: x.r }; };
  S.setCell = async function (row, col, v) { const x = await timed(function () { return t.setCells([{ row: row, col: col, value: v }]); }); return { ms: x.ms }; };
  S.drop = async function () { if (t) await store.deleteTable(t.id); t = null; return true; };
  window.Scale = S;
})();
