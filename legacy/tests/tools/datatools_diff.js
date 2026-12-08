#!/usr/bin/env node
// SPDX-License-Identifier: MIT OR Apache-2.0
/* Differential tests of the data tools engines: the JavaScript engines (js/core/pivot.js, js/core/flashfill.js)
 * against the Rust ones (crates/datatools), both reached through the page's bridge (js/ui/rustdata.js) as the app
 * reaches them. The Rust side is the datatools_serve example on a pair of FIFOs, so the bridge's blocking calls
 * work as the app's blocking IPC requests do.
 *
 *   node legacy/tests/tools/datatools_diff.js [--cases N] [--seed S] [--perf] [--bin PATH]
 *
 * 1. The unit tests (tests/pivot.test.js, tests/flashfill.test.js) run with the Rust engine answering, and every
 *    call is also answered by the JavaScript engine and compared.
 * 2. Random PivotTable sources (numbers, text with case and accents, blanks, errors, logicals, dates with date
 *    formats, duplicates) x random configurations (every summary, show-values-as with base fields and items,
 *    layouts, subtotals, grand totals, hidden items, label and value filters, top N, sorting, date and number
 *    grouping, report filters, empty text, banding): field typing, compute, drill-down, field items, suggestions.
 * 3. Random Flash Fill example sets (learn and plan), and the data tools (criteria matching, cleanup, numbers
 *    stored as text, split).
 * --perf (or --perf-only, without the comparisons) times a 200k-row PivotTable source and Flash Fill over 100k rows, JavaScript vs Rust.
 * Needs `cargo build --release -p datatools --example datatools_serve`. Exits 1 on any difference. */
'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm'), os = require('os'), cp = require('child_process');

const LEGACY = path.resolve(__dirname, '../..');
const ROOT = path.resolve(LEGACY, '..');
const argv = process.argv.slice(2);
const opt = function (name, dflt) { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const CASES = parseInt(opt('--cases', '3000'), 10);
const SEED = parseInt(opt('--seed', '12345'), 10);
const PERF = argv.indexOf('--perf') >= 0 || argv.indexOf('--perf-only') >= 0;
const ONLY_PERF = argv.indexOf('--perf-only') >= 0;
const BIN = opt('--bin', path.join(ROOT, 'target/release/examples/datatools_serve'));

// ---------- the engine, as tests/run.sh loads it ----------
globalThis.print = function (s) { console.log(s); };
const core = ['js/core/util.js', 'js/core/dates.js', 'js/core/numfmt.js', 'js/core/parser.js', 'js/core/engine.js', 'js/core/functions/base.js', 'js/core/ops.js'];
fs.readdirSync(path.join(LEGACY, 'js/core/functions')).sort().forEach(function (f) { if (f !== 'base.js' && f.endsWith('.js')) core.push('js/core/functions/' + f); });
fs.readdirSync(path.join(LEGACY, 'js/core')).sort().forEach(function (f) { const p = 'js/core/' + f; if (f.endsWith('.js') && core.indexOf(p) < 0) core.push(p); });
const load = function (f) { vm.runInThisContext(fs.readFileSync(path.join(LEGACY, f), 'utf8'), { filename: f }); };
core.forEach(load);
load('js/ui/rustdata.js');
const RD = OX.RustData, P = OX.Pivot, FF = OX.FlashFill, DT = OX.DataTools;

// ---------- the Rust engine on two FIFOs ----------
if (!fs.existsSync(BIN)) { console.error('missing ' + BIN + ': cargo build --release -p datatools --example datatools_serve'); process.exit(2); }
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtdiff-'));
cp.execFileSync('mkfifo', [dir + '/in', dir + '/out']);
const child = cp.spawn('/bin/sh', ['-c', 'exec "$0" --time < "$1" > "$2"', BIN, dir + '/in', dir + '/out'], { stdio: ['ignore', 'ignore', 'inherit'] });
const wfd = fs.openSync(dir + '/in', 'w');
const rfd = fs.openSync(dir + '/out', 'r');
let pending = Buffer.alloc(0);
let rustMs = 0;
const chunk = Buffer.alloc(1 << 20);
function readLine() {
  // a pipe read returns at most a pipe buffer: keep the pieces, look for the end of line only in each new one
  const parts = [];
  let nl = pending.indexOf(10);
  while (nl < 0) {
    parts.push(pending);
    const n = fs.readSync(rfd, chunk, 0, chunk.length, null);
    if (n === 0) throw new Error('the Rust engine exited');
    pending = Buffer.from(chunk.subarray(0, n));
    nl = pending.indexOf(10);
  }
  parts.push(pending.subarray(0, nl));
  pending = pending.subarray(nl + 1);
  return Buffer.concat(parts).toString('utf8');
}
function transport(cmd, args) {
  const buf = Buffer.from(JSON.stringify({ cmd: cmd, args: args }) + '\n', 'utf8');
  let off = 0;
  while (off < buf.length) off += fs.writeSync(wfd, buf, off, buf.length - off);
  const ans = JSON.parse(readLine());
  rustMs += ans.ms || 0;
  if (ans.err !== undefined) throw new Error(cmd + ': ' + ans.err);
  return ans.ok;
}
function close() { try { fs.closeSync(wfd); fs.closeSync(rfd); } catch (e) { /* closed */ } child.kill(); fs.rmSync(dir, { recursive: true, force: true }); }
RD.setTransport(transport);
let inOracle = false;
/** Runs fn with the JavaScript engines only. */
function oracle(fn) {
  RD.setTransport(null); inOracle = true;
  try { return fn(); } finally { inOracle = false; RD.setTransport(transport); }
}

// ---------- canonical forms ----------
function stable(x) {
  if (x === undefined) return 'undefined';
  if (x instanceof OX.FormulaError) return '"#E:' + x.code + '"';
  if (typeof x === 'number') return Object.is(x, -0) ? '0' : (isFinite(x) ? String(x) : '"' + String(x) + '"');
  if (x === null || typeof x !== 'object') return JSON.stringify(x);
  if (Array.isArray(x)) return '[' + x.map(stable).join(',') + ']';
  return '{' + Object.keys(x).filter(function (k) { return x[k] !== undefined; }).sort().map(function (k) { return JSON.stringify(k) + ':' + stable(x[k]); }).join(',') + '}';
}
function chain(n) {
  const out = [];
  while (n && n.depth > 0) { out.unshift([n.key, n.label, !!n.blank, n.level.field, n.level.nf || null, n.level.part || null]); n = n.parent; }
  return out;
}
function canonRes(res) {
  if (!res || res.error) return stable({ error: res && res.error });
  return stable({
    cells: res.cells.map(function (row) { return row.map(function (c) { return c ? [c.v, c.k, c.l, c.nf === undefined ? null : c.nf, c.b === undefined ? null : c.b, c.d || 0, c.t || 0] : null; }); }),
    geo: [res.width, res.height, res.bodyTop, res.hdrRows, res.labelCols, res.dataTop, res.valueCount],
    fc: res.filterCells, hc: res.headerCells, cfg: res.cfg,
    rr: res.rowRefs.map(function (ri) { return ri ? [ri.type, !!ri.parent, !!ri.solo, chain(ri.node)] : null; }),
    cr: res.colRefs.map(function (dc) { return dc ? [dc.vi, dc.item.type, chain(dc.item.node)] : null; })
  });
}
function canonData(d) {
  if (!d || d.error) return stable({ error: d && d.error });
  return stable({ fields: d.fields, rows: d.rows.length });
}
function canonPlan(p) {
  if (!p || p.error) return stable({ error: p && p.error });
  return stable({ program: p.program, describe: p.describe, numeric: p.numeric, rows: p.rows.map(function (x) { return [x.r, x.value, p.numeric ? (x.num !== undefined ? x.num : OX.parseNumberLike(x.value)) : null]; }) });
}

// ---------- comparing ----------
const diffs = [];
let compared = 0;
function check(what, a, b, input) {
  compared++;
  if (a === b) return;
  diffs.push(what);
  if (diffs.length <= 12) {
    console.log('DIFF ' + what + '\n  input: ' + stable(input).slice(0, 3000));
    let i = 0; while (i < a.length && a[i] === b[i]) i++;
    console.log('  rust: …' + a.slice(Math.max(0, i - 200), i + 400) + '\n  js:   …' + b.slice(Math.max(0, i - 200), i + 400));
  }
}
function both(rustFn, jsFn) {
  let a, b;
  try { a = { v: rustFn() }; } catch (e) { a = { threw: e instanceof Error ? e.constructor.name : String(e) }; }
  try { b = { v: oracle(jsFn) }; } catch (e) { b = { threw: e instanceof Error ? e.constructor.name : String(e) }; }
  return [a, b];
}
function cmp(what, rustFn, jsFn, canon, input) {
  const r = both(rustFn, jsFn);
  const ca = r[0].threw ? 'THROW ' + r[0].threw : canon(r[0].v), cb = r[1].threw ? 'THROW ' + r[1].threw : canon(r[1].v);
  check(what, ca, cb, input);
  return r;
}

// ---------- 1. the unit tests, each call compared ----------
function wrap(obj, name, canon, jsCall) {
  const rustFn = obj[name];
  obj[name] = function () {
    const args = arguments, self = this;
    if (inOracle) return rustFn.apply(self, args);
    let a, ae, b, be;
    try { a = rustFn.apply(self, args); } catch (e) { ae = e; }
    try { b = oracle(function () { return jsCall ? jsCall.apply(self, args) : rustFn.apply(self, args); }); } catch (e) { be = e; }
    check('unit ' + name, ae ? 'THROW' : canon(a), be ? 'THROW' : canon(b), Array.prototype.slice.call(args, 1, 4));
    if (ae) throw ae;
    return a;
  };
  return function () { obj[name] = rustFn; };
}
function unitTests() {
  load('tests/harness.js');
  const restore = [
    wrap(P, 'typeSource', canonData), wrap(P, 'compute', canonRes),
    wrap(P, 'drillRows', stable, function (data, res, r, c) { return P.drillRows(data, P.compute(data, res.cfg), r, c); }),
    wrap(P, 'fieldItems', stable), wrap(P, 'suggest', stable),
    wrap(FF, 'learn', stable), wrap(FF, 'planFrom', canonPlan),
    wrap(DT, 'matchRows', stable), wrap(DT, 'transformTexts', stable), wrap(DT, 'parseNumbers', stable), wrap(DT, 'splitTexts', stable), wrap(DT, 'split', stable)
  ];
  load('tests/pivot.test.js');
  load('tests/flashfill.test.js');
  restore.forEach(function (f) { f(); });
  console.log('unit tests with the Rust engine: ' + T.report().split('\n').pop() + ' (' + compared + ' calls compared)');
  if (T.failed) { console.log(T.report()); diffs.push('unit tests failed'); }
}

// ---------- random data ----------
function mulberry32(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
let rng = mulberry32(SEED);
const R = function () { return rng(); };
const int = function (n) { return Math.floor(R() * n); };
const pick = function (a) { return a[int(a.length)]; };
const chance = function (p) { return R() < p; };
const WORDS = ['East', 'east', 'EAST', 'West', 'North', 'Éast', 'éast', 'Zoë', 'zoe', 'Zoe', 'Ångström', 'angstrom', 'apple', 'Apple', 'banana', 'Ünter', 'unter', 'b', 'B', 'a b', 'a-b', 'ab', '10', '2', 'x1', 'Straße', 'STRASSE', 'café', 'cafe', 'Ña', 'n/a', '(blank)', ' sp', 'z'];
const ERRS = ['#N/A', '#DIV/0!', '#VALUE!', '#REF!'];
const DATE_NFS = ['m/d/yyyy', 'd-mmm-yy', 'mmm-yy', 'yyyy-mm-dd', 'm/d/yyyy h:mm'];
const NUM_NFS = [null, null, '#,##0.00', '0%', '$#,##0', '0.0'];
function genValue(kind) {
  if (chance(0.07)) return null;
  if (chance(0.025)) return OX.err(pick(ERRS));
  switch (kind) {
    case 'cat': return pick(WORDS.slice(0, 6 + int(WORDS.length - 6)));
    case 'num': return chance(0.5) ? int(20) - 5 : Math.round((R() * 2000 - 500) * 100) / 100;
    case 'int': return int(8);
    case 'date': return chance(0.1) ? pick([0, 1, 59, 60, 61, 2958465.5]) : 36000 + int(12000) + (chance(0.2) ? Math.round(R() * 96) / 96 : 0);
    case 'bool': return chance(0.5);
    default: { const k = pick(['cat', 'num', 'date', 'bool']); return genValue(k); }
  }
}
const NAMES = ['Region', 'Rep', 'Product', 'Date', 'Sales', 'Units', 'Qty', 'Note', 'Flag'];
function genRaw() {
  const W = 2 + int(5), N = int(70);
  const kinds = [], headers = [], hnfs = [], nfs = [];
  for (let j = 0; j < W; j++) {
    const k = pick(['cat', 'cat', 'num', 'num', 'int', 'date', 'date', 'bool', 'mixed']);
    kinds.push(k);
    let h = pick(NAMES);
    if (chance(0.05)) h = h.toLowerCase();
    if (chance(0.03)) h = ' ' + h + ' ';
    if (chance(0.03)) h = 2024;
    if (chance(0.01)) h = null;
    headers.push(h);
    hnfs.push(typeof h === 'number' && chance(0.5) ? '0.0' : null);
    nfs.push(k === 'date' ? pick(DATE_NFS) : (k === 'num' || k === 'int' || k === 'mixed') ? pick(NUM_NFS) : null);
  }
  const rows = [], srcRows = [];
  for (let i = 0; i < N; i++) {
    const row = kinds.map(genValue);
    if (chance(0.3) && rows.length) row[0] = rows[int(rows.length)][0];  // duplicates
    if (row.every(function (v) { return v === null; })) continue;
    rows.push(row); srcRows.push(i + 1);
  }
  return { headers: headers, hnfs: hnfs, cols: headers.map(function (_, j) { return j + int(2) * 30; }), nfs: nfs, rows: rows, srcRows: srcRows, sheet: null, rect: null, table: null };
}
const AGGS = ['sum', 'count', 'average', 'max', 'min', 'product', 'countNums', 'stdDev', 'stdDevp', 'var', 'varp'];
const SHOW = ['normal', 'pctGrand', 'pctCol', 'pctRow', 'pctOf', 'diff', 'pctDiff', 'running'];
const LOPS = ['eq', 'ne', 'begins', 'notBegins', 'ends', 'notEnds', 'contains', 'notContains', 'gt', 'ge', 'lt', 'le', 'between', 'notBetween'];
const VOPS = ['eq', 'ne', 'gt', 'ge', 'lt', 'le', 'between', 'notBetween'];
const PARTS = ['years', 'quarters', 'months', 'days'];
function genConfig(data) {
  const names = data.fields.map(function (f) { return f.name; });
  const take = function (n) { const out = []; for (let i = 0; i < n; i++) { let nm = pick(names); if (chance(0.05)) nm = nm.toUpperCase(); if (chance(0.03)) nm = 'Gone'; out.push(nm); } return out; };
  const cfg = { rows: take(int(4)), cols: take(chance(0.5) ? int(3) : 0), filters: take(chance(0.3) ? 1 + int(2) : 0), values: [], fields: {} };
  const axis = cfg.rows.concat(cfg.cols);
  const nv = int(4);
  for (let i = 0; i < nv; i++) {
    const v = { field: pick(names) };
    if (chance(0.85)) v.agg = pick(AGGS);
    if (chance(0.1)) v.name = 'Custom ' + i;
    if (chance(0.1)) v.nf = pick(['0.0', '#,##0']);
    if (chance(0.45)) {
      const t = pick(SHOW), sa = { type: t };
      if (/diff|pctOf|pctDiff|running/.test(t)) {
        sa.field = axis.length && chance(0.9) ? pick(axis) : 'Nope';
        if (t !== 'running') {
          const its = sa.field !== 'Nope' ? oracle(function () { return P.fieldItems(data, cfg, sa.field); }) : [];
          sa.item = chance(0.5) ? pick(['(previous)', '(next)']) : (its.length && chance(0.85) ? pick(its).key : 's:missing');
        }
      }
      v.showAs = sa;
    }
    cfg.values.push(v);
  }
  ['layout', 'subtotals', 'repeatLabels', 'rowGrand', 'colGrand', 'emptyText', 'banded'].forEach(function (k) {
    if (!chance(0.4)) return;
    cfg[k] = { layout: pick(['compact', 'outline', 'tabular']), subtotals: pick(['top', 'bottom', 'none']), repeatLabels: chance(0.5),
      rowGrand: chance(0.5), colGrand: chance(0.5), emptyText: pick(['', '-', 0, 'n/a']), banded: chance(0.5) }[k];
  });
  axis.concat(cfg.filters).forEach(function (name) {
    if (!chance(0.5)) return;
    const fs = cfg.fields[name] = cfg.fields[name] || {};
    const fi = data.fields.find(function (f) { return f.name.toLowerCase() === String(name).toLowerCase(); });
    if (chance(0.25) && fi) {
      if (fi.date || chance(0.2)) fs.group = { type: 'date', by: PARTS.filter(function () { return chance(0.5); }) };
      else if (fi.numeric || chance(0.2)) { fs.group = { type: 'number', by: pick([1, 2, 5, 10, 0.5, 100, 0]) }; if (chance(0.5)) { fs.group.start = int(10) - 3; fs.group.end = fs.group.start + int(300); } }
    }
    const its = oracle(function () { return P.fieldItems(data, cfg, name); });
    if (chance(0.3) && its.length) fs.hidden = its.filter(function () { return chance(0.3); }).map(function (it) { return it.key; });
    if (chance(0.3)) fs.sort = { by: chance(0.5) ? 'value' : 'label', dir: chance(0.5) ? 'desc' : 'asc', vi: chance(0.8) ? int(Math.max(1, nv)) : 7 };
    if (chance(0.15)) fs.subtotal = false;
    if (chance(0.2)) { const lv = chance(0.5) ? pick(['e', 'a', 'east', '1', '5', '(blank)', 'Qtr1', '2024', 'z']) : int(10); fs.labelFilter = { op: pick(LOPS), v: lv, v2: chance(0.5) ? pick(['m', 'z', '9', 20]) : undefined }; }
    if (chance(0.15)) fs.valueFilter = { op: pick(VOPS), v: int(400) - 100, v2: int(800), vi: chance(0.9) ? int(Math.max(1, nv)) : 5 };
    if (chance(0.15)) fs.top = { n: pick([1, 2, 3, 10, 50, 2.5]), dir: pick(['top', 'bottom']), by: pick(['items', 'percent', 'sum']), vi: chance(0.9) ? int(Math.max(1, nv)) : 9 };
  });
  return cfg;
}
function randomPivots(n) {
  let computed = 0, thrown = 0;
  for (let k = 0; k < n; k++) {
    const raw = genRaw();
    const d = cmp('typeSource #' + k, function () { return P.typeSource(raw); }, function () { return P.typeSource(raw); }, canonData, raw);
    const data = d[0].v;
    if (!data || data.error) continue;
    cmp('suggest #' + k, function () { return P.suggest(data); }, function () { return P.suggest(data); }, stable, raw);
    for (let c = 0; c < 3; c++) {
      const cfg = genConfig(data);
      const input = { raw: raw, cfg: cfg };
      const r = cmp('compute #' + k + '.' + c, function () { return P.compute(data, cfg); }, function () { return P.compute(data, cfg); }, canonRes, input);
      if (r[0].threw) { thrown++; continue; }
      computed++;
      const rres = r[0].v, jres = r[1].v;
      if (!rres || rres.error || !jres || jres.error) continue;
      // drill-down: a sample of cells, the grand total row and column
      const cells = [];
      for (let i = 0; i < 12; i++) cells.push([int(rres.height), int(rres.width)]);
      for (let cc = 0; cc < rres.width; cc++) cells.push([rres.height - 1, cc]);
      for (let rr = 0; rr < rres.height; rr++) cells.push([rr, rres.width - 1]);
      const sample = cells.filter(function () { return chance(0.35); }).slice(0, 25);
      sample.forEach(function (x) {
        cmp('drill #' + k + '.' + c + ' ' + x, function () { return P.drillRows(data, rres, x[0], x[1]); }, function () { return P.drillRows(data, jres, x[0], x[1]); }, stable, input);
      });
      data.fields.forEach(function (f) {
        if (chance(0.3)) cmp('fieldItems #' + k + ' ' + f.name, function () { return P.fieldItems(data, cfg, f.name); }, function () { return P.fieldItems(data, cfg, f.name); }, stable, input);
      });
    }
  }
  console.log('random PivotTables: ' + n + ' sources, ' + computed + ' layouts computed, ' + thrown + ' configurations that throw (in both)');
}

// A source read again with equal rows isn't sent again; changed rows (a value, -0, an error's code) are.
function reuseChecks(n) {
  let reused = 0, sent = 0;
  for (let k = 0; k < n; k++) {
    const raw = genRaw();
    if (!raw.rows.length) continue;
    const first = P.typeSource(raw);
    if (!first || first.error) continue;
    const again = Object.assign({}, raw, { rows: raw.rows.map(function (r) { return r.slice(); }) });
    const changed = Object.assign({}, raw, { rows: again.rows.map(function (r) { return r.slice(); }) });
    const i = int(changed.rows.length), j = int(changed.rows[i].length), old = changed.rows[i][j];
    changed.rows[i][j] = old === 0 ? -0 : old instanceof OX.FormulaError ? OX.err(old.code === '#N/A' ? '#REF!' : '#N/A') : typeof old === 'number' ? old + 1 : 'changed ' + k;
    const r0 = RD.stats.reused;
    [again, changed].forEach(function (rw, x) {
      const cfg = genConfig(first);
      const d = P.typeSource(rw);
      if (x === 0 && RD.stats.reused !== r0 + 1) diffs.push('reuse: equal rows were sent again');
      if (x === 1 && RD.stats.reused !== r0 + 1) diffs.push('reuse: changed rows were not sent');
      cmp('reuse #' + k + '.' + x, function () { return P.compute(d, cfg); }, function () { return P.compute(P.typeSource(rw), cfg); }, canonRes, { raw: rw, cfg: cfg });
    });
    reused++; sent++;
  }
  console.log('sources read again: ' + reused + ' with equal rows (held), ' + sent + ' with a changed value (sent)');
}

// ---------- 3. Flash Fill and data tools ----------
const FIRST = ['John', 'Mary', 'li', 'Ada', 'José', 'Zoë', "O'Neil", 'ÉMILE', 'anne-marie', 'Bob'];
const LAST = ['Smith', 'Jones', 'Wei', 'Lovelace', 'García', 'Ångström', 'de la Cruz', 'MÜLLER', 'o\'brien', 'Lee'];
function genInput() {
  switch (int(9)) {
    case 0: return pick(FIRST) + ' ' + pick(LAST);
    case 1: return pick(LAST) + ', ' + pick(FIRST);
    case 2: return pick(FIRST).toLowerCase() + '.' + pick(LAST).toLowerCase().replace(/ /g, '') + '@' + pick(['acme.com', 'x.io', 'mail.example.org']);
    case 3: return 'SKU-' + (2000 + int(30)) + '-' + pick(['RED', 'blue', 'Green']);
    case 4: return (1990 + int(40)) + '-' + String(1 + int(12)).padStart(2, '0') + '-' + String(1 + int(28)).padStart(2, '0');
    case 5: return '(' + (200 + int(800)) + ') ' + (100 + int(900)) + '-' + (1000 + int(9000));
    case 6: return 'Order #' + int(10000) + ' ' + pick(['shipped', 'pending', 'Lost']);
    case 7: return pick(FIRST) + ' ' + pick(['Q.', 'R.', '']) + ' ' + pick(LAST) + '  ';
    default: return pick(['  spaced  out ', 'a/b/c', 'x|y|z', 'k:v;w', 'tab\there', '1,234.50 USD', 'ab', '', '3.14 and 2,71']);
  }
}
const KINDS = ['col', 'field', 'tok', 'init', 'digits', 'head', 'tail', 'after', 'before', 'afterLast', 'beforeLast'];
const DELIMS = [' ', ',', '-', '/', '.', '@', '_', '|', ';', ':', '\t'];
function genExpr(cols) {
  const k = pick(KINDS), e = { c: pick(['id', 'id', 'upper', 'lower', 'proper']), k: k, col: int(cols) };
  if (k === 'field') { e.d = pick(DELIMS); e.i = int(3) - (chance(0.4) ? 3 : 0); }
  if (k === 'tok') { e.cls = pick(['word', 'num', 'alnum']); e.i = int(3) - (chance(0.4) ? 3 : 0); }
  if (k === 'init') e.i = int(3) - (chance(0.3) ? 3 : 0);
  if (k === 'head' || k === 'tail') e.n = 1 + int(5);
  if (/after|before/i.test(k)) e.d = pick(DELIMS);
  if (k === 'digits') e.c = 'id';
  return e;
}
function randomFlashFill(n) {
  let learned = 0;
  for (let k = 0; k < n; k++) {
    const cols = 1 + int(3);
    const rows = [];
    const N = 4 + int(30);
    for (let i = 0; i < N; i++) { const inp = []; for (let c = 0; c < cols; c++) inp.push(chance(0.06) ? null : genInput()); rows.push(inp); }
    // outputs from a random program (learnable), or arbitrary text
    const prog = [];
    const parts = 1 + int(3);
    for (let i = 0; i < parts; i++) { if (i) prog.push({ k: 'const', s: pick([' ', ', ', '-', '/', '.', ' & ', '']) || ' ' }); prog.push(genExpr(cols)); }
    const ne = 1 + int(3);
    const examples = [], others = [];
    rows.forEach(function (inp, i) {
      if (i < ne) {
        let out = FF.run(prog, inp);
        if (out === null || chance(0.08)) out = pick(['x', 'Hello World', 'J.S.', '42', '', inp[0] || 'z']);
        examples.push({ inputs: inp, output: out, num: /^\d+$/.test(out) });
      } else others.push(inp);
    });
    const input = { examples: examples, others: others };
    const r = cmp('learn #' + k, function () { return FF.learn(examples, others); }, function () { return FF.learn(examples, others); }, stable, input);
    if (r[0].v) learned++;
    if (chance(0.3)) cmp('learn (no others) #' + k, function () { return FF.learn(examples); }, function () { return FF.learn(examples); }, stable, input);
    const g = { examples: examples.map(function (x, i) { return { r: i, inputs: x.inputs, output: x.output, num: x.num }; }).filter(function (x) { return x.output !== ''; }),
      blanks: others.map(function (inp, i) { return { r: ne + i, inputs: inp }; }), inputCols: [0, 1, 2].slice(0, cols), col: cols, names: chance(0.5) ? ['Full Name', '', 'Code'] : ['A', 'B', 'C'] };
    if (g.examples.length && g.blanks.length) cmp('plan #' + k, function () { return FF.planFrom(g); }, function () { return FF.planFrom(g); }, canonPlan, g);
  }
  console.log('random Flash Fill: ' + n + ' example sets, ' + learned + ' learned');
}
function randomText() {
  const pieces = ['  ', ' ', 'hello', 'WORLD', '.', '!', '?', ' ', 'é', 'ÿ', 'ß', "o'neil", '-', 'x\u0007y', '\t', '\n', 'Ünter', '42', 'mc', 'İ', 'ǅ', 'ŉ', ' ', '﻿', 'Σ', 'ΑΣ'];
  let s = ''; const n = int(8); for (let i = 0; i < n; i++) s += pick(pieces); return s;
}
function randomTools(n) {
  for (let k = 0; k < n; k++) {
    const texts = []; for (let i = 0; i < 6; i++) texts.push(randomText());
    ['trim', 'clean', 'upper', 'lower', 'proper', 'sentence'].forEach(function (kind) {
      cmp('transform ' + kind, function () { return DT.transformTexts(kind, texts); }, function () { return DT.transformTexts(kind, texts); }, stable, texts);
    });
    const nums = []; for (let i = 0; i < 8; i++) nums.push(pick(['1,234.5', '$10', '50%', '3/4', '3/4/2024', '10:30', "'42", ' 7 ', '1e3', 'abc', 'TRUE', '-0', '(5)', '1.5E+3', '12/31/1999 10:00 PM', '€5', '0042', '', ' ', "''5", '#N/A', '1 1/2', '-$1,000.00']));
    cmp('numbers', function () { return DT.parseNumbers(nums); }, function () { return DT.parseNumbers(nums); }, stable, nums);
    const so = chance(0.3) ? { mode: 'fixed', widths: [int(6), int(9), 2.5, -1].filter(function () { return chance(0.7); }) }
      : { delims: pick([',', ';', ' ', ',;', '\t', '']), consecutive: chance(0.5), qualifier: pick(['"', "'", null, '""']) };
    const st = []; for (let i = 0; i < 6; i++) st.push(pick(['a,"b,c",,d', 'x;1;2024-01-02', 'a  b', '"q""uoted",x', randomText(), "it's, 'here'", 'ABC12345']));
    cmp('split', function () { return DT.splitTexts(st, so); }, function () { return DT.splitTexts(st, so); }, stable, { st: st, so: so });
  }
  // Advanced Filter criteria on sheets
  for (let k = 0; k < n; k++) {
    const wb = OX.Workbook.create(1), sh = wb.sheets[0];
    const W = 2 + int(3), H = 3 + int(25);
    const heads = ['Region', 'Sales', 'Date', 'Flag', 'Note'];
    wb.tx('t', function () {
      for (let c = 0; c < W; c++) wb.setInput(sh, 0, c, chance(0.1) ? heads[c].toLowerCase() : heads[c]);
      for (let r = 1; r <= H; r++) for (let c = 0; c < W; c++) {
        if (chance(0.08)) continue;
        const inp = [pick(['East', 'east', 'West', 'Éast', 'North', 'E*', 'e?st']), String(int(300) - 50), (1 + int(12)) + '/' + (1 + int(28)) + '/2024', pick(['TRUE', 'FALSE', '#N/A']), pick(['a b', 'x', '10%', '=1/0'])][c];
        wb.setInput(sh, r, c, inp);
        if (c === 1 && chance(0.3)) wb.putCell(sh, r, c, { v: sh.getValue(r, c), s: OX.Style.intern({ nf: pick(['0.00', '$#,##0', '0%']) }) });
      }
      const CR = ['East', '<>East', '=', '<>', 'E*', '?ast', '=e~*', '>100', '<=50', '>=10%', '<b', '>East', '=east', '1/5/2024', '>1/5/2024', '100', 'TRUE', '=#N/A', '*', '~?', '=a b', '<>*a*'];
      const cw = 1 + int(3), ch = 1 + int(3);
      for (let c = 0; c < cw; c++) {
        wb.setInput(sh, 0, 10 + c, chance(0.05) ? 'Nope' : (chance(0.1) ? '' : heads[int(W)]));
        for (let r = 1; r <= ch; r++) if (chance(0.7)) wb.setInput(sh, r, 10 + c, chance(0.15) ? String(int(200)) : pick(CR));
      }
    });
    const list = { r1: 0, c1: 0, r2: H, c2: W - 1 };
    const crit = chance(0.9) ? { r1: 0, c1: 10, r2: 3, c2: 12 } : null;
    const unique = chance(0.3);
    cmp('matchRows #' + k, function () { return DT.matchRows(sh, list, sh, crit, unique); }, function () { return DT.matchRows(sh, list, sh, crit, unique); }, stable, { k: k });
  }
  console.log('random data tools: ' + n + ' rounds');
}

// ---------- perf ----------
function time(fn) { const t0 = process.hrtime.bigint(); const v = fn(); return [v, Number(process.hrtime.bigint() - t0) / 1e6]; }
function perf() {
  rng = mulberry32(7);
  const N = 200000;
  const regions = ['East', 'West', 'North', 'South', 'Central', 'Overseas'], reps = []; for (let i = 0; i < 400; i++) reps.push('Rep ' + i);
  const raw = { headers: ['Region', 'Rep', 'Product', 'Date', 'Sales', 'Units'], hnfs: [null, null, null, null, null, null], cols: [0, 1, 2, 3, 4, 5], nfs: [null, null, null, 'm/d/yyyy', '#,##0.00', null], rows: [], srcRows: [] };
  for (let i = 0; i < N; i++) {
    raw.rows.push([pick(regions), pick(reps), 'P' + int(50), 40000 + int(2000), Math.round(R() * 100000) / 100, int(100)]);
    raw.srcRows.push(i + 1);
  }
  console.log('perf: a ' + N + '-row source (6 fields), best of 3, times in ms: JavaScript | Rust through the bridge (of which inside the engine)');
  // each timing after a collection, the best of `n` runs
  const gc = (function () { try { require('v8').setFlagsFromString('--expose-gc'); return vm.runInNewContext('gc'); } catch (e) { return function () { /* none */ }; } })();
  const best = function (fn, n, k) {
    let v, ms = Infinity, inner = Infinity;
    for (let i = 0; i < n; i++) { gc(); const ms0 = rustMs; const t = time(function () { return fn(i); }); v = t[0]; ms = Math.min(ms, t[1]); inner = Math.min(inner, rustMs - ms0); }
    return [v, ms, inner];
  };
  const line = function (what, rustFn, jsFn, n) {
    const a = best(rustFn, n || 3);
    const b = best(function (i) { return oracle(function () { return jsFn(i); }); }, n || 3);
    console.log('  ' + what + ': ' + b[1].toFixed(0) + ' | ' + a[1].toFixed(0) + ' (' + a[2].toFixed(0) + ')  ' + (b[1] / a[1]).toFixed(1) + 'x');
    return [a[0], b[0]];
  };
  // the first read sends the rows; reading them again (the UI reads its source for every change) finds them held
  const variant = [0, 1, 2].map(function (k) { const rows = raw.rows.slice(); rows[0] = rows[0].slice(); rows[0][5] = 1000 + k; return Object.assign({}, raw, { rows: rows }); });
  const d = line('read the source, the first time (sent to the engine)', function (i) { return P.typeSource(variant[i]); }, function (i) { return P.typeSource(variant[i]); });
  line('read it again, as each change of the PivotTable does', function () { return P.typeSource(raw); }, function () { return P.typeSource(raw); });
  const data = d[0], jdata = d[1];
  const cfgs = [
    ['Region x sum', { rows: ['Region'], values: [{ field: 'Sales' }] }],
    ['Region > Rep x Product, sum+count', { rows: ['Region', 'Rep'], cols: ['Product'], values: [{ field: 'Sales' }, { field: 'Units', agg: 'count' }] }],
    ['Date by years/quarters/months, avg, % of column', { rows: ['Date'], cols: ['Region'], values: [{ field: 'Sales', agg: 'average', showAs: { type: 'pctCol' } }], fields: { Date: { group: { type: 'date', by: ['years', 'quarters', 'months'] } } } }],
    ['Rep top 10 by sum, sorted by value, difference from previous', { rows: ['Rep'], values: [{ field: 'Sales' }, { field: 'Sales', showAs: { type: 'diff', field: 'Rep', item: '(previous)' } }], fields: { Rep: { top: { n: 10, by: 'items', vi: 0 }, sort: { by: 'value', dir: 'desc' } } } }],
    ['Units grouped by 5, tabular, stdDev, report filter', { rows: ['Units', 'Region'], filters: ['Product'], values: [{ field: 'Sales', agg: 'stdDev' }], layout: 'tabular', fields: { Units: { group: { type: 'number', by: 5 } }, Product: { hidden: ['s:p1', 's:p2'] } } }]
  ];
  cfgs.forEach(function (c) {
    const r = line('compute ' + c[0], function () { return P.compute(data, c[1]); }, function () { return P.compute(jdata, c[1]); });
    check('perf compute ' + c[0], canonRes(r[0]), canonRes(r[1]), c[0]);
  });
  // Flash Fill over 100k rows
  const blanks = [];
  for (let i = 0; i < 100000; i++) blanks.push({ r: i + 2, inputs: [pick(FIRST) + ' ' + pick(LAST), 'SKU-' + (2000 + int(30)) + '-' + pick(['RED', 'BLUE'])] });
  const g = { examples: [{ r: 0, inputs: ['John Smith', 'SKU-2024-RED'], output: 'smith, j (RED)', num: false }, { r: 1, inputs: ['Mary Ann Jones', 'SKU-2023-BLUE'], output: 'jones, m (BLUE)', num: false }], blanks: blanks, inputCols: [0, 1], col: 2, names: ['Name', 'Code'] };
  console.log('perf: Flash Fill over ' + blanks.length + ' rows');
  const f = line('plan (one run)', function () { return FF.planFrom(g); }, function () { return FF.planFrom(g); }, 1);
  console.log('  pattern: ' + f[0].describe);
  check('perf flash fill', canonPlan(f[0]), canonPlan(f[1]), 'flash fill 100k');
}

// ---------- run ----------
try {
  if (!ONLY_PERF) {
  unitTests();
  randomPivots(CASES);
  reuseChecks(Math.max(30, Math.round(CASES / 10)));
  randomFlashFill(Math.max(50, Math.round(CASES / 3)));
  randomTools(Math.max(50, Math.round(CASES / 10)));
  }
  if (PERF) perf();
} finally { close(); }
const st = RD.stats;
console.log('calls answered (rust/js): ' + Object.keys(st.calls).map(function (k) { return k + ' ' + st.calls[k].rust + '/' + st.calls[k].js; }).join(', ') + '; failed ' + st.failed);
if (st.failed) { console.log('Rust requests failed: ' + st.log.join(' | ')); diffs.push('failed requests'); }
console.log(compared + ' comparisons, ' + diffs.length + ' differences');
process.exit(diffs.length ? 1 : 0);
