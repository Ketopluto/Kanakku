// PivotTables, Flash Fill and the data tools computed by the Rust engine (crates/datatools, through
// legacy/ts/ui/rustdata.ts and the backend's datatools command): each step goes through the app (OX.PivotUI,
// OX.DataToolsUI), the stats show Rust answered, and what was shown is compared with the JavaScript engine's
// answer for the same input. Fresh workbook; any CSV opens the app (run_app_check.sh).
await table();
const RD = OX.RustData, S = window.__kanakkuRustData;
for (const until = performance.now() + 10000; performance.now() < until && S.mode !== 'rust';) await sleep(50);
if (S.mode !== 'rust') throw new Error('the Rust data tools engine is not reachable: ' + S.log.join(' | '));
const app = OX.app;
app.setWorkbook(OX.Workbook.create(1));
const wb = app.wb, sh = app.sheet, UI = OX.PivotUI, P = OX.Pivot;
const fail = (m) => { throw new Error(m); };
const ok = (what) => log('ok   ' + what);
const selectCell = (r, c) => { app.sel.ranges = [{ r1: r, c1: c, r2: r, c2: c }]; app.sel.active = { r: r, c: c }; app.onSelectionChange(); };
const rust = (name) => (S.calls[name] || { rust: 0 }).rust;
const ran = (name, before, what) => {
  if (S.failed) fail(what + ': a Rust request failed: ' + S.log.join(' | '));
  if (rust(name) <= before) fail(what + ': the Rust engine did not answer ' + name + ' (' + JSON.stringify(S.calls) + ')');
};
function stable(x) {
  if (x === undefined) return 'undefined';
  if (x instanceof OX.FormulaError) return '"#E:' + x.code + '"';
  if (typeof x === 'number') return Object.is(x, -0) ? '0' : String(x);
  if (x === null || typeof x !== 'object') return JSON.stringify(x);
  if (Array.isArray(x)) return '[' + x.map(stable).join(',') + ']';
  return '{' + Object.keys(x).filter(k => x[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + stable(x[k])).join(',') + '}';
}
const chain = (n) => { const out = []; while (n && n.depth > 0) { out.unshift([n.key, n.label, n.level.field, n.level.nf || null]); n = n.parent; } return out; };
const canon = (res) => stable({
  cells: res.cells.map(row => row.map(c => c ? [c.v, c.k, c.l, c.nf || null, c.b === undefined ? null : c.b, c.d || 0, c.t || 0] : null)),
  geo: [res.width, res.height, res.bodyTop, res.hdrRows, res.labelCols, res.dataTop, res.valueCount], fc: res.filterCells, hc: res.headerCells, cfg: res.cfg,
  rr: res.rowRefs.map(ri => ri ? [ri.type, !!ri.parent, chain(ri.node)] : null), cr: res.colRefs.map(dc => dc ? [dc.vi, dc.item.type, chain(dc.item.node)] : null)
});
const same = (what, a, b) => { if (a !== b) { let i = 0; while (a[i] === b[i]) i++; fail(what + ': Rust and JavaScript differ at …' + a.slice(Math.max(0, i - 80), i + 160) + ' vs …' + b.slice(Math.max(0, i - 80), i + 160)); } };

// ----- the source: dates, case variants, a blank, an error -----
const regions = ['East', 'West', 'east', 'North', 'Éast', ''], reps = ['Ann Lee', 'Bob Stone', 'Cy Park', 'Di Moss', 'Ed Fox'];
const cells = [['A1', 'Region'], ['B1', 'Rep'], ['C1', 'Product'], ['D1', 'Date'], ['E1', 'Sales'], ['F1', 'Units']];
for (let i = 0; i < 60; i++) {
  const r = i + 2;
  cells.push(['A' + r, regions[i % regions.length]], ['B' + r, reps[(i * 7) % 5]], ['C' + r, 'P' + (i % 4)], ['D' + r, (1 + i % 12) + '/' + (1 + (i * 3) % 27) + '/' + (2022 + i % 3)],
    ['E' + r, i === 17 ? '=NA()' : String((i * 37) % 500 + 0.5)], ['F' + r, String(i % 9)]);
}
wb.tx('Typing', () => cells.forEach(([a, x]) => { const p = OX.parseAddr(a); if (x !== '') wb.setInput(sh, p.r, p.c, x); }));
const SRC = 'A1:F61';
// what the JavaScript engine computes for the pivot's current configuration
const jsResult = (p) => RD.withJs(() => { const d = P.readSource(wb, p.source, sh); return { data: d, res: P.compute(d, p.config) }; });
const shown = (p) => { const o = p.out, g = []; for (let r = o.r1; r <= o.r2; r++) { const row = []; for (let c = o.c1; c <= o.c2; c++) row.push(sh.getValue(r, c)); g.push(row); } return stable(g); };
const jsShown = (res) => stable(res.cells.map(row => row.map(c => (c && c.v !== null ? c.v : null))));
function verify(what) {
  const p = UI.pivotsOf(sh)[0];
  const e = UI.resultOf(wb, sh, p);
  if (!e.res || !e.res.rust) fail(what + ': the shown result is not the Rust engine\'s');
  const j = jsResult(p);
  same(what + ' (result)', canon(e.res), canon(j.res));
  same(what + ' (cells on the sheet)', shown(p), jsShown(j.res));
  ok(what + ': ' + e.res.height + 'x' + e.res.width + ' as JavaScript computes it');
  return { p, e, j };
}

// ----- create, change, refresh -----
let n0 = rust('pivot.compute'), s0 = rust('pivot.source');
const made = UI.create(app, SRC, { sheet: sh, r: 0, c: 8 }, { rows: ['Region'], values: [{ field: 'Sales', agg: 'sum' }] }, { openPanel: false });
if (!made) fail('no PivotTable made');
ran('pivot.compute', n0, 'create'); ran('pivot.source', s0, 'create');
verify('create');
const configs = [
  ['rows and columns, two values', { rows: ['Region', 'Rep'], cols: ['Product'], values: [{ field: 'Sales', agg: 'sum' }, { field: 'Units', agg: 'average' }] }],
  ['dates grouped, % of column, tabular', { rows: ['Date'], cols: ['Region'], values: [{ field: 'Sales', showAs: { type: 'pctCol' } }], layout: 'tabular', fields: { Date: { group: { type: 'date', by: ['years', 'quarters'] } } } }],
  ['difference from previous, top 3, value sort', { rows: ['Rep'], values: [{ field: 'Sales', showAs: { type: 'diff', field: 'Rep', item: '(previous)' } }, { field: 'Units', agg: 'count' }],
    fields: { Rep: { top: { n: 3, vi: 1, by: 'items' }, sort: { by: 'value', dir: 'desc', vi: 1 } } } }],
  ['report filter, label filter, number groups, outline, bottom subtotals', { filters: ['Product'], rows: ['Units', 'Region'], values: [{ field: 'Sales', agg: 'max' }], layout: 'outline', subtotals: 'bottom', repeatLabels: true, banded: true, emptyText: '-',
    fields: { Product: { hidden: ['s:p0'] }, Units: { group: { type: 'number', by: 3 } }, Region: { labelFilter: { op: 'contains', v: 'a' } } } }]
];
for (const [what, cfg] of configs) {
  n0 = rust('pivot.compute');
  UI.setConfig(app, sh, UI.pivotsOf(sh)[0], cfg, 'Change PivotTable');
  ran('pivot.compute', n0, what);
  verify(what);
}
wb.tx('Typing', () => wb.setInput(sh, 5, 4, '1000'));
n0 = rust('pivot.compute');
UI.refresh(app, sh, UI.pivotsOf(sh)[0]);
ran('pivot.compute', n0, 'refresh');
verify('refresh after the source changed');
app.cmd('undo'); app.cmd('redo');

// ----- drill-down -----
UI.setConfig(app, sh, UI.pivotsOf(sh)[0], configs[0][1], 'Change PivotTable');
let v = verify('before drill-down');
const res = v.e.res, out = v.p.out;
const cellsToDrill = [[res.dataTop, res.labelCols], [res.height - 1, res.width - 1], [res.dataTop + 1, res.width - 2]];
for (const [rr, cc] of cellsToDrill) {
  const d0 = rust('pivot.drill');
  const rows = P.drillRows(v.e.data, res, rr, cc);
  ran('pivot.drill', d0, 'drill-down');
  const jrows = RD.withJs(() => P.drillRows(v.j.data, v.j.res, rr, cc));
  same('drill-down at ' + rr + ',' + cc, stable(rows), stable(jrows));
}
const nSheets = wb.sheets.length, d1 = rust('pivot.drill');
UI.drill(app, sh, out.r1 + res.dataTop, out.c1 + res.labelCols);
ran('pivot.drill', d1, 'Show Details');
if (wb.sheets.length !== nSheets + 1) fail('Show Details made no sheet');
const det = app.sheet, want = RD.withJs(() => P.drillRows(v.j.data, v.j.res, res.dataTop, res.labelCols)).length;
let got = 0; while (det.getValue(got + 1, 1) !== null) got++;
if (got !== want) fail('Show Details listed ' + got + ' rows, JavaScript finds ' + want);
ok('drill-down: ' + got + ' source rows on ' + det.name + ', as JavaScript finds');
app.activateSheet(wb.sheets.indexOf(sh));

// ----- value and field settings (their lists of items) -----
const i0 = rust('pivot.items');
selectCell(out.r1 + res.dataTop, out.c1 + res.labelCols);
UI.valueSettings(app, 0, { sheet: sh, pivot: UI.pivotsOf(sh)[0] });
await sleep(100);
let dlg = document.querySelector('.dialog');
if (!dlg) fail('Value Field Settings did not open');
const showSel = [...dlg.querySelectorAll('select')].find(s => [...s.options].some(o => o.value === 'pctOf'));
showSel.value = 'pctOf'; showSel.dispatchEvent(new Event('change'));
const baseI = dlg.querySelector('select[aria-label="Base item"]');
ran('pivot.items', i0, 'Value Field Settings');
const baseField = dlg.querySelector('select[aria-label="Base field"]').value;
const items = RD.withJs(() => P.fieldItems(v.j.data, UI.pivotsOf(sh)[0].config, baseField));
const opts = [...baseI.options].map(o => o.value).slice(2);
same('base items', stable(opts), stable(items.map(x => x.key)));
baseI.value = items[0].key;
[...dlg.querySelectorAll('button')].find(b => b.textContent === 'OK').click();
await sleep(100);
verify('Value Field Settings: % of ' + items[0].text);
UI.fieldSettings(app, 'Rep', { sheet: sh, pivot: UI.pivotsOf(sh)[0] });
await sleep(100);
dlg = document.querySelector('.dialog');
if (!dlg) fail('Field Settings did not open');
const sortSel = [...dlg.querySelectorAll('select')].find(s => [...s.options].some(o => o.value === 'label:desc'));
sortSel.value = 'label:desc';
[...dlg.querySelectorAll('button')].find(b => b.textContent === 'OK').click();
await sleep(100);
verify('Field Settings: Rep sorted Z to A');

// ----- pivot chart data -----
const pv = UI.pivotsOf(sh)[0];
const chart = UI.chartData(wb, pv.id);
const twin = Object.assign({}, pv);
const list0 = sh.pivots;
sh.pivots = [twin];
let jchart;
try { jchart = RD.withJs(() => UI.chartData(wb, pv.id)); } finally { sh.pivots = list0; }
same('pivot chart data', stable(chart), stable(jchart));
if (!chart.series.length || !chart.cats.length) fail('no pivot chart data');
ok('pivot chart data: ' + chart.cats.length + ' categories x ' + chart.series.length + ' series, as JavaScript');

// ----- recommendations -----
const g0 = rust('pivot.suggest');
const data = P.readSource(wb, SRC, sh);
const sug = P.suggest(data);
ran('pivot.suggest', g0, 'Recommended PivotTables');
same('recommendations', stable(sug), stable(RD.withJs(() => P.suggest(P.readSource(wb, SRC, sh)))));
ok('recommendations: ' + sug.map(s => s.title).join('; '));

// ----- Flash Fill through the app -----
wb.tx('Typing', () => { wb.setInput(sh, 0, 6, 'Short'); wb.setInput(sh, 1, 6, 'lee, a'); });
const f0 = rust('flashfill.plan');
selectCell(1, 6);
OX.DataToolsUI.flashFill(app);
await sleep(100);
ran('flashfill.plan', f0, 'Flash Fill');
dlg = document.querySelector('.dialog');
if (!dlg) fail('Flash Fill did not open: ' + (document.querySelector('.dialog-backdrop') || {}).textContent);
const pattern = dlg.querySelector('.msg').textContent;
const jplan = RD.withJs(() => OX.FlashFill.plan(sh, 1, 6));
if (pattern !== 'Pattern: ' + jplan.describe) fail('Flash Fill pattern "' + pattern + '", JavaScript: ' + jplan.describe);
[...dlg.querySelectorAll('button')].find(b => /^Fill /.test(b.textContent)).click();
await sleep(100);
for (const x of jplan.rows) if (sh.getValue(x.r, 6) !== x.value) fail('Flash Fill wrote ' + sh.getValue(x.r, 6) + ' in row ' + (x.r + 1) + ', JavaScript: ' + x.value);
ok('Flash Fill: ' + jplan.rows.length + ' cells, ' + pattern + ' (as JavaScript), e.g. ' + sh.getValue(3, 6));

// ----- data tools -----
const DT = OX.DataTools;
wb.tx('Typing', () => [['N1', 'Region'], ['O1', 'Sales'], ['N2', 'E*'], ['O2', '>200'], ['N3', 'North']].forEach(([a, x]) => { const p = OX.parseAddr(a); wb.setInput(sh, p.r, p.c, x); }));
const list = { r1: 0, c1: 0, r2: 60, c2: 5 }, crit = { r1: 0, c1: 13, r2: 2, c2: 14 };
const m0 = rust('datatools.match');
const matched = DT.matchRows(sh, list, sh, crit, true);
ran('datatools.match', m0, 'Advanced Filter');
same('Advanced Filter rows', stable(matched), stable(RD.withJs(() => DT.matchRows(sh, list, sh, crit, true))));
ok('Advanced Filter: ' + matched.length + ' rows match, as JavaScript');
const texts = ['  a   b ', 'x\u0007y', 'hello WORLD. again', "o'neil-smith"];
for (const k of ['trim', 'clean', 'proper', 'sentence', 'upper']) same('transform ' + k, stable(DT.transformTexts(k, texts)), stable(RD.withJs(() => DT.transformTexts(k, texts))));
const nums = ["'42", '1,234.5', '3/4/2024', 'abc', '50%'];
same('numbers stored as text', stable(DT.parseNumbers(nums)), stable(RD.withJs(() => DT.parseNumbers(nums))));
const splitOpts = { delims: ',', qualifier: '"' };
same('split', stable(DT.splitTexts(['a,"b,c",,d', 'x'], splitOpts)), stable(RD.withJs(() => DT.splitTexts(['a,"b,c",,d', 'x'], splitOpts))));
if (!rust('datatools.transform') || !rust('datatools.numbers') || !rust('datatools.split')) fail('the Rust engine did not answer the cleanup tools: ' + JSON.stringify(S.calls));
ok('cleanup, numbers stored as text, split: as JavaScript');
if (S.failed) fail('Rust requests failed: ' + S.log.join(' | '));
log('Rust answered: ' + Object.keys(S.calls).map(k => k + ' ' + S.calls[k].rust + '/' + S.calls[k].js).join(', ') + ' (rust/js); ' + S.ms.toFixed(0) + ' ms in requests');
log('DONE');
