// PivotTables and Flash Fill while the Rust engine calculates (KANAKKU_RUST_CALC=1). Both still work in the page
// (they read the values Rust calculated and write ordinary cells): what they write must reach the Rust workbook,
// so formulas reading a pivot's output or the filled column show what v0 calculates, through refresh, undo
// and redo. Without KANAKKU_RUST_CALC the same steps run on v0.
await table();
for (const until = performance.now() + 10000; performance.now() < until && !(window.__kanakkuShadow && window.__kanakkuShadow.decided);) await sleep(50);
const S = window.__kanakkuShadow;
const calc = !!(S && S.mode === 'calc');
const app = OX.app;
app.setWorkbook(OX.Workbook.create(1));
if (calc && !(await S.ready(20000))) throw new Error('the workbook was not handed over to Rust');
const wb = app.wb, sh = app.sheet;
const at = (a) => OX.parseAddr(a);
const put = (cells) => wb.tx('Typing', () => cells.forEach(([a, x]) => { const p = at(a); wb.setInput(sh, p.r, p.c, x); }));
const val = (a) => { const p = at(a), v = sh.getValue(p.r, p.c); return v instanceof OX.FormulaError ? v.code : v; };
const expect = (a, want, what) => { const v = val(a); if (v !== want) throw new Error(what + ': ' + a + ' is ' + JSON.stringify(v) + ', not ' + JSON.stringify(want)); };
const check = (what) => {
  if (!calc) { log(what + ': ok'); return; }
  if (S.v0calc) throw new Error(what + ': v0 calculated ' + S.v0calc + ' cells');
  if (S.failed) throw new Error(what + ': the Rust engine failed: ' + S.log.filter(m => /error/.test(m)).join(' || ').slice(0, 2000));
  if (!S.owned()) throw new Error(what + ': Rust no longer calculates the workbook');
  const d = S.verify();
  if (d.length) throw new Error(what + ': the values shown are not v0\'s: ' + d.join('; '));
  log(what + ': agrees with v0 (change sets ' + S.applied + ', snapshots ' + JSON.stringify(S.resyncs) + ')');
};

// the source, and formulas reading the pivot's output (it goes at H1)
put([['A1', 'Region'], ['B1', 'Rep'], ['C1', 'Sales'],
  ['A2', 'East'], ['B2', 'Ann Lee'], ['C2', '10'],
  ['A3', 'West'], ['B3', 'Bob Stone'], ['C3', '20'],
  ['A4', 'East'], ['B4', 'Cy Park'], ['C4', '30'],
  ['A5', 'North'], ['B5', 'Di Moss'], ['C5', '5'],
  ['A6', 'West'], ['B6', 'Ed Fox'], ['C6', '7'],
  ['L1', '=SUM(I:I)'], ['L2', '=INDEX(I1:I10,MATCH("East",H1:H10,0))'], ['L3', '=COUNTA(H:H)']]);
const made = OX.PivotUI.create(app, 'A1:C6', { sheet: sh, r: 0, c: 7 }, { rows: ['Region'], values: [{ field: 'Sales', agg: 'sum' }] }, { openPanel: false });
if (!made) throw new Error('no PivotTable made');
log('pivot at ' + OX.rangeAddr(made.out.r1, made.out.c1, made.out.r2, made.out.c2));
expect('L2', 40, 'a formula reading the pivot'); expect('L1', 144, 'a formula over the pivot (totals counted twice)');
check('pivot made');
// the source changes, then the pivot is refreshed
put([['C2', '100']]);
OX.PivotUI.refresh(app, sh, OX.PivotUI.pivotsOf(sh)[0]);
expect('L2', 130, 'after refresh');
check('pivot refreshed');
// a field added: the pivot grows
OX.PivotUI.setConfig(app, sh, OX.PivotUI.pivotsOf(sh)[0], { rows: ['Region', 'Rep'], values: [{ field: 'Sales', agg: 'sum' }] });
check('pivot changed');
// undo and redo the change, then the refresh
app.cmd('undo'); check('undo of the change');
app.cmd('undo'); expect('L2', 40, 'undo of the refresh'); check('undo of the refresh');
app.cmd('redo'); expect('L2', 130, 'redo of the refresh'); check('redo of the refresh');
app.cmd('redo'); check('redo of the change');

// Flash Fill: first names from column B into column D, read by a formula
put([['D1', 'First'], ['D2', 'Ann'], ['M1', '=COUNTIF(D2:D6,"*o*")'], ['M2', '=D3&"/"&D6']]);
const plan = OX.FlashFill.plan(sh, 2, 3);
if (plan.error) throw new Error('Flash Fill: ' + plan.error);
app.run(() => OX.FlashFill.fill(wb, sh, plan));
expect('D5', 'Di', 'Flash Fill'); expect('M2', 'Bob/Ed', 'a formula reading the filled column'); expect('M1', 1, 'COUNTIF over the filled column');
check('Flash Fill');
app.cmd('undo'); expect('M2', '/', 'undo of Flash Fill'); check('undo of Flash Fill');
app.cmd('redo'); expect('M2', 'Bob/Ed', 'redo of Flash Fill'); check('redo of Flash Fill');
// a column's width set directly (as autofit and resizing do), then put back to the default
wb.tx('Width', () => wb.setMapValue(sh.colWidths, 11, 150));
wb.tx('Width', () => wb.setMapValue(sh.colWidths, 11, undefined));
check('column widths');
if (calc) {
  // pivots, rules, widths and Flash Fill go over as steps, not as snapshots of the workbook
  const snaps = Object.keys(S.resyncs).filter(k => /PivotTable|Flash|Width|setProp|setMapValue/.test(k));
  if (snaps.length) throw new Error('sent as snapshots: ' + snaps.join(', '));
}
log('DONE');
