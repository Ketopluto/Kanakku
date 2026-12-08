// PivotTables over a 200k-row source and Flash Fill over 100k rows in the app, the Rust engine (through the app's
// IPC: legacy/ts/ui/rustdata.ts, apps/desktop/src-tauri/src/datatools.rs) against the JavaScript engine, on the
// same input; the answers must be equal and no request may fail (a failure would fall back to JavaScript).
// The source is made in memory (as P.readRaw would read it), so no sheet of 200k rows is typed. Any CSV opens the
// app (run_app_check.sh); run it with a timeout of 600 s: JavaScript's Flash Fill takes about a minute.
await table();
const RD = OX.RustData, S = window.__kanakkuRustData, P = OX.Pivot, FF = OX.FlashFill;
for (const until = performance.now() + 10000; performance.now() < until && S.mode !== 'rust';) await sleep(50);
if (S.mode !== 'rust') throw new Error('the Rust data tools engine is not reachable: ' + S.log.join(' | '));
const fail = (m) => { throw new Error(m); };
function stable(x) {
  if (x === undefined) return 'undefined';
  if (x instanceof OX.FormulaError) return '"#E:' + x.code + '"';
  if (typeof x === 'number') return Object.is(x, -0) ? '0' : String(x);
  if (x === null || typeof x !== 'object') return JSON.stringify(x);
  if (Array.isArray(x)) return '[' + x.map(stable).join(',') + ']';
  return '{' + Object.keys(x).filter(k => x[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + stable(x[k])).join(',') + '}';
}
const canon = (res) => stable({ cells: res.cells.map(row => row.map(c => c ? [c.v, c.k, c.l, c.nf || null, c.b === undefined ? null : c.b, c.d || 0, c.t || 0] : null)),
  geo: [res.width, res.height, res.bodyTop, res.hdrRows, res.labelCols, res.dataTop, res.valueCount] });
let seed = 7;
const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
const N = 200000;
const regions = ['East', 'West', 'North', 'South', 'Central', 'Overseas'];
const raw = { headers: ['Region', 'Rep', 'Product', 'Date', 'Sales', 'Units'], hnfs: [null, null, null, null, null, null], cols: [0, 1, 2, 3, 4, 5],
  nfs: [null, null, null, 'm/d/yyyy', '#,##0.00', null], rows: [], srcRows: [], sheet: null, rect: null, table: null };
for (let i = 0; i < N; i++) {
  raw.rows.push([regions[rnd(6)], 'Rep ' + rnd(400), 'P' + rnd(50), 40000 + rnd(2000), rnd(10000000) / 100, rnd(100)]);
  raw.srcRows.push(i + 1);
}
const failed0 = S.failed;
const rustCount = () => Object.keys(S.calls).reduce((a, k) => a + S.calls[k].rust, 0);
const time = (fn) => { const t0 = performance.now(); const v = fn(); return [v, performance.now() - t0]; };
const best = (fn, n) => { let v, ms = Infinity; for (let i = 0; i < n; i++) { const t = time(() => fn(i)); v = t[0]; ms = Math.min(ms, t[1]); } return [v, ms]; };
const line = (what, rustFn, jsFn, n) => {
  const c0 = rustCount();
  const a = best(rustFn, n || 3);
  if (rustCount() <= c0) fail(what + ': the Rust engine did not answer');
  const b = best((i) => RD.withJs(() => jsFn(i)), n || 3);
  log(what + ': JavaScript ' + b[1].toFixed(0) + ' ms | Rust ' + a[1].toFixed(0) + ' ms  ' + (b[1] / a[1]).toFixed(1) + 'x');
  return [a[0], b[0]];
};
log('a ' + N + '-row source (6 fields), best of 3, in the app');
const variant = [0, 1, 2].map(k => { const rows = raw.rows.slice(); rows[0] = rows[0].slice(); rows[0][5] = 1000 + k; return Object.assign({}, raw, { rows: rows }); });
const d = line('read the source, the first time (sent to the engine)', (i) => P.typeSource(variant[i]), (i) => P.typeSource(variant[i]));
line('read it again, as each change of the PivotTable does', () => P.typeSource(variant[2]), () => P.typeSource(variant[2]));
const data = d[0], jdata = d[1];
if (stable(data.fields) !== stable(jdata.fields)) fail('field typing differs: ' + stable(data.fields) + ' vs ' + stable(jdata.fields));
const cfgs = [
  ['Region x sum', { rows: ['Region'], values: [{ field: 'Sales' }] }],
  ['Region > Rep x Product, sum+count', { rows: ['Region', 'Rep'], cols: ['Product'], values: [{ field: 'Sales' }, { field: 'Units', agg: 'count' }] }],
  ['Date by years/quarters/months, avg, % of column', { rows: ['Date'], cols: ['Region'], values: [{ field: 'Sales', agg: 'average', showAs: { type: 'pctCol' } }], fields: { Date: { group: { type: 'date', by: ['years', 'quarters', 'months'] } } } }],
  ['Rep top 10 by sum, value sort, difference from previous', { rows: ['Rep'], values: [{ field: 'Sales' }, { field: 'Sales', showAs: { type: 'diff', field: 'Rep', item: '(previous)' } }], fields: { Rep: { top: { n: 10, by: 'items', vi: 0 }, sort: { by: 'value', dir: 'desc' } } } }],
  ['Units grouped by 5, tabular, stdDev, report filter', { rows: ['Units', 'Region'], filters: ['Product'], values: [{ field: 'Sales', agg: 'stdDev' }], layout: 'tabular', fields: { Units: { group: { type: 'number', by: 5 } }, Product: { hidden: ['s:p1', 's:p2'] } } }]
];
for (const [what, cfg] of cfgs) {
  const r = line('compute ' + what, () => P.compute(data, cfg), () => P.compute(jdata, cfg));
  if (canon(r[0]) !== canon(r[1])) fail('compute ' + what + ': Rust and JavaScript differ');
  await sleep(0);
}
// Flash Fill over 100k rows
const FIRST = ['John', 'Mary', 'li', 'Ada', 'José', 'Zoë', "O'Neil", 'ÉMILE', 'anne-marie', 'Bob'];
const LAST = ['Smith', 'Jones', 'Wei', 'Lovelace', 'García', 'Ångström', 'de la Cruz', 'MÜLLER', "o'brien", 'Lee'];
const blanks = [];
for (let i = 0; i < 100000; i++) blanks.push({ r: i + 2, inputs: [FIRST[rnd(10)] + ' ' + LAST[rnd(10)], 'SKU-' + (2000 + rnd(30)) + '-' + (rnd(2) ? 'RED' : 'BLUE')] });
const g = { examples: [{ r: 0, inputs: ['John Smith', 'SKU-2024-RED'], output: 'smith, j (RED)', num: false }, { r: 1, inputs: ['Mary Ann Jones', 'SKU-2023-BLUE'], output: 'jones, m (BLUE)', num: false }],
  blanks: blanks, inputCols: [0, 1], col: 2, names: ['Name', 'Code'] };
const f = line('Flash Fill over ' + blanks.length + ' rows (one run)', () => FF.planFrom(g), () => FF.planFrom(g), 1);
if (stable(f[0].rows) !== stable(f[1].rows) || f[0].describe !== f[1].describe) fail('Flash Fill: Rust and JavaScript differ');
log('Flash Fill pattern: ' + f[0].describe);
if (S.failed !== failed0) fail('Rust requests failed: ' + S.log.join(' | '));
log('Rust answered: ' + Object.keys(S.calls).map(k => k + ' ' + S.calls[k].rust + '/' + S.calls[k].js).join(', ') + ' (rust/js); reused ' + S.reused + '; failed ' + S.failed);
log('DONE');
