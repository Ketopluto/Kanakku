// The app's own commands on a normal sheet, reading values the moment each returns, as the UI does. With
// KANAKKU_RUST_CALC=1 the Rust engine calculates and v0 doesn't: each command's values must be in place when it
// returns (Paste Values, sort, AutoSum and the status bar read them at once), and at the end v0 recalculates
// the workbook from scratch and must agree with every value shown. Without it, the same checks run on v0.
await table(); // the test file's import is done: it won't add a data table to the workbook below
for (let i = 0; i < 100 && !(window.__kanakkuShadow && window.__kanakkuShadow.on !== undefined && window.__kanakkuShadow.mode !== 'off'); i++) await sleep(50);
const S = window.__kanakkuShadow;
const calc = !!(S && S.mode === 'calc');
const app = OX.app;
app.setWorkbook(OX.Workbook.create(1));
const wb = app.wb, sh = app.sheet;
const at = (a) => OX.parseAddr(a);
const val = (a) => { const p = at(a), v = sh.getValue(p.r, p.c); return v instanceof OX.FormulaError ? v.code : v; };
const expect = (a, want, what) => { const v = val(a); if (v !== want) throw new Error(what + ': ' + a + ' is ' + JSON.stringify(v) + ', not ' + JSON.stringify(want)); };
const sel = (a) => { const r = OX.parseRange(a); app.grid.selectRect({ r1: r.r1, c1: r.c1, r2: r.r2, c2: r.c2 }, { r: r.r1, c: r.c1 }); };
const type = (a, text) => { sel(a); app.editor.start(text, 'enter'); app.editor.commit('down'); };

// typing through the cell editor; the first edit while the workbook is still going over to Rust (v0
// calculates it): the handover starts again from a new snapshot
await sleep(1);
type('A1', '3');
if (calc) {
  if (!(await S.ready(20000))) throw new Error('the workbook was not handed over to Rust: ' + S.log.slice(-5).join(' || '));
  log('handed over to Rust: ' + S.handovers + ' workbooks, attempts started again after an edit ' + S.handoverRetries);
}
type('A2', '4'); type('A3', '5');
type('B1', '=A1*10'); type('B2', '=A2*10'); type('B3', '=A3*10');
type('C1', '=SUM(B1:B3)');
expect('C1', 120, 'typed');
type('A1', '7');
expect('B1', 70, 'after retyping A1'); expect('C1', 160, 'after retyping A1');
// copy, then Paste Values: the values copied are the ones calculated
sel('B1:B3'); app.cmd('copy');
sel('E1'); app.doPaste(null, 'values');
expect('E1', 70, 'Paste Values'); expect('E3', 50, 'Paste Values');
// fill down a formula: the filled cells have values at once
type('D1', '=A1+B1');
sel('D1:D3'); app.cmd('fillDown');
expect('D3', 55, 'Fill Down');
// AutoSum below a column
sel('A4'); app.cmd('autosum');
if (app.editor.active) app.editor.commit('down'); // a single cell: AutoSum proposes the formula in the editor
expect('A4', 16, 'AutoSum');
// sort the block by column A, descending: formulas move with their rows
sel('A1:A3'); app.cmd('sortDesc');
expect('A1', 7, 'sort'); expect('B1', 70, 'sort'); expect('D1', 77, 'sort');
// insert a row above: references follow, and the moved formulas keep the right values
sel('A1'); app.cmd('insertRows');
expect('B2', 70, 'insert row'); expect('C2', 160, 'insert row'); expect('A5', 16, 'insert row');
type('A1', '=SUM(A2:A4)');
expect('A1', 16, 'a formula over the moved rows');
// delete it again, then undo and redo
sel('A1'); app.cmd('deleteRows');
expect('C1', 160, 'delete row');
app.cmd('undo');
expect('A1', 16, 'undo'); expect('C2', 160, 'undo');
app.cmd('redo');
expect('C1', 160, 'redo');
// a dynamic array, then a reader of it
type('G1', '=SEQUENCE(3,1,10,5)'); type('H1', '=SUM(G1#)');
expect('G3', 20, 'spill'); expect('H1', 45, 'spill reader');
// manual calculation: nothing recalculates until Calculate Now
app.cmd('calcManual');
type('A2', '100');
expect('B2', 50, 'manual calculation');
app.cmd('calcNow');
expect('B2', 1000, 'Calculate Now');
app.cmd('calcAuto');
type('A2', '1');
expect('B2', 10, 'automatic again');
// the status bar's sum reads the values at once
sel('B1:B3');
const status = document.querySelector('#status, .statusbar, #statusbar');
log('status: ' + (status ? status.textContent.replace(/\s+/g, ' ').slice(0, 120) : '(none)'));
// conditional formats and validation (rules over the block), and formulas the UI evaluates itself
const g = (a) => { const r = OX.parseRange(a); return { r1: r.r1, c1: r.c1, r2: r.r2, c2: r.c2 }; };
const cf = [
  { type: 'cellIs', ranges: [g('A1:B5')], op: 'greaterThan', f1: '=$A$1*2', style: { fill: '#ff0' } },
  { type: 'expression', ranges: [g('A1:D5'), g('G1:H5')], f1: '=MOD(ROW(),2)=0', style: { b: true } },
  { type: 'dataBar', ranges: [g('B1:B5')], color: '#ABCDEF' },
  { type: 'colorScale', ranges: [g('C1:C5')], colors: ['#F8696B', '#FFEB84', '#63BE7B'] },
  { type: 'iconSet', ranges: [g('D1:D5')] },
  { type: 'top10', ranges: [g('A1:A5')], rank: 2, style: { fill: '#0f0' } },
  { type: 'aboveAverage', ranges: [g('E1:E5')], below: true, style: { i: true } },
  { type: 'duplicate', ranges: [g('A1:E5')], style: { color: '#f00' }, stopIfTrue: true },
  { type: 'containsText', ranges: [g('A1:H5')], text: '1', style: { u: true } }
];
const dv = [
  { type: 'whole', ranges: [g('J1:J5')], op: 'between', f1: '1', f2: '=B1', error: 'Nope' },
  { type: 'list', ranges: [g('K1:K5')], f1: '=$A$1:$A$4' },
  { type: 'custom', ranges: [g('L1:L5')], f1: '=COUNTIF($A$1:$A$9,L1)<2', allowBlank: false }
];
wb.tx('Rules', () => { wb.setProp(sh, 'condFormats', cf); wb.setProp(sh, 'validations', dv); });
type('J9', '1'); // an edit after the rules: in step again
if (calc) {
  const q = S.checkQueries(
    [['=SUM(A1:A5)', 0, 9], ['=A1:B2*2', 0, 9], ['=INDEX(G1#,2)', 0, 9], ['=Rate', 0, 9], ['=1/0', 0, 0], ['=TODAY()-TODAY()', 3, 3], ['=B1', 1, 1], ['=TEXT(A1,"0.00")', 0, 9]],
    [[0, 9, '3'], [0, 9, '0'], [0, 9, 'x'], [1, 9, '200'], [0, 10, '7'], [0, 10, 'q'], [2, 11, ''], [2, 11, '16'], [0, 9, '']]);
  log('rules and formulas the UI evaluates: Rust answered ' + S.queries + ' questions; differences from v0: ' + q.length);
  if (q.length) throw new Error('Rust and v0 answer differently: ' + q.join('; '));
}
if (calc) {
  const d = S.verify();
  log('calc: change sets applied ' + S.applied + ', values written ' + S.written + ', cells asked for afresh ' + S.fresh + ', v0 cells calculated ' + S.v0calc + ', failures ' + S.failed);
  if (S.v0calc) throw new Error('v0 calculated ' + S.v0calc + ' cells');
  if (S.failed) throw new Error('the Rust engine failed: ' + S.log.filter(m => /error/.test(m)).join(' || ').slice(0, 2000));
  if (d.length) throw new Error('the values shown are not v0\'s: ' + d.join('; '));
}
log('DONE');
