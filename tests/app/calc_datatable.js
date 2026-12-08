// A workbook with a data table (a large file imported): its normal sheets calculate in the Rust engine with
// KANAKKU_RUST_CALC=1, the data table's sheet read as formulas read it in v0 (an empty sheet: its cells are in
// the data table's own store). Formulas on a normal sheet, some referring to the data table's sheet, must show
// what v0 calculates. Without KANAKKU_RUST_CALC the same edits run on v0.
const t = await table();
for (const until = performance.now() + 10000; performance.now() < until && !(window.__kanakkuShadow && window.__kanakkuShadow.decided);) await sleep(50);
const S = window.__kanakkuShadow;
const calc = !!(S && S.mode === 'calc');
const app = OX.app, wb = app.wb;
if (wb.sheets.indexOf(t) < 0) throw new Error('the data table is not in the open workbook');
if (calc && !(await S.ready(20000))) throw new Error('the workbook was not handed over to Rust');
wb.tx('Add', () => wb.addSheet('Calc'));
const sh = wb.getSheet('Calc');
const q = "'" + t.name.replace(/'/g, "''") + "'";
const put = (cells) => wb.tx('Typing', () => cells.forEach(([a, x]) => { const p = OX.parseAddr(a); wb.setInput(sh, p.r, p.c, x); }));
put([['A1', '4'], ['A2', '=A1*2'], ['A3', '=SEQUENCE(2,2)'], ['C1', '=SUM(A3#)'],
  ['D1', '=' + q + '!B2'], ['D2', '=COUNTA(' + q + '!A:A)'], ['D3', '=ISBLANK(' + q + '!A1)'], ['D4', '=ROWS(' + q + '!A1:A5)']]);
put([['A1', '6']]);
const val = (a) => { const p = OX.parseAddr(a), v = sh.getValue(p.r, p.c); return v instanceof OX.FormulaError ? v.code : v; };
if (val('A2') !== 12 || val('C1') !== 10) throw new Error('A2 ' + val('A2') + ', C1 ' + val('C1'));
log('values: A2 ' + val('A2') + ', C1 ' + val('C1') + ', D1 ' + JSON.stringify(val('D1')) + ', D2 ' + val('D2') + ', D3 ' + val('D3') + ', D4 ' + val('D4'));
// the data table itself still reads from its store
if (t.getValue(0, 0) === null) throw new Error('the data table lost its header');
if (calc) {
  const d = S.verify();
  log('calc: change sets applied ' + S.applied + ', values written ' + S.written + ', v0 cells calculated ' + S.v0calc + ', failures ' + S.failed + ', snapshots ' + JSON.stringify(S.resyncs));
  if (S.v0calc || S.failed || !S.applied) throw new Error('calc: ' + S.log.slice(-5).join(' || '));
  if (d.length) throw new Error('the values shown are not v0\'s: ' + d.join('; '));
}
log('DONE');
