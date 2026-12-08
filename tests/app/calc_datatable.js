// A workbook with a data table (a large file imported): formulas on a normal sheet read the data table's cells.
// With KANAKKU_RUST_CALC=1 the Rust engine reads them from the table itself (the on-disk store), and again
// after the table is sorted; v0, checking, reads them from its page cache, loaded first. Without
// KANAKKU_RUST_CALC v0 calculates, reading only the rows it has loaded.
// The test file (tests/app t.csv) is: id,num,word,date,amt,qty with ids 0..39 in order.
const t = await table();
for (const until = performance.now() + 10000; performance.now() < until && !(window.__kanakkuShadow && window.__kanakkuShadow.decided);) await sleep(50);
const S = window.__kanakkuShadow;
const calc = !!(S && S.mode === 'calc');
const app = OX.app, wb = app.wb;
if (wb.sheets.indexOf(t) < 0) throw new Error('the data table is not in the open workbook');
if (calc && !(await S.ready(20000))) throw new Error('the workbook was not handed over to Rust');
// v0 reads a data table through its page cache: every row loaded, so the check can compare
const loadAll = async () => { t.cache.clear(); t.prefetch(0, t.info.rows + 1); for (let i = 0; i < 100 && !t.isLoaded(t.info.rows); i++) await sleep(20); };
await loadAll();
const rows = t.info.rows;
wb.tx('Add', () => wb.addSheet('Calc'));
const sh = wb.getSheet('Calc');
const q = "'" + t.name.replace(/'/g, "''") + "'";
const put = (cells) => wb.tx('Typing', () => cells.forEach(([a, x]) => { const p = OX.parseAddr(a); wb.setInput(sh, p.r, p.c, x); }));
put([['A1', '4'], ['A2', '=A1*2'], ['A3', '=SEQUENCE(2,2)'], ['C1', '=SUM(A3#)'],
  ['D1', '=' + q + '!A2'], ['D2', '=COUNTA(' + q + '!A:A)'], ['D3', '=ISBLANK(' + q + '!A1)'], ['D4', '=ROWS(' + q + '!A1:A5)'],
  ['D5', '=SUM(' + q + '!A:A)'], ['D6', '=' + q + '!C1'], ['D7', '=D5*2'], ['D8', '=INDEX(' + q + '!A:A,' + (rows + 1) + ')']]);
put([['A1', '6']]);
const val = (a) => { const p = OX.parseAddr(a), v = sh.getValue(p.r, p.c); return v instanceof OX.FormulaError ? v.code : v; };
const expect = (a, want, what) => { const v = val(a); if (v !== want) throw new Error(what + ': ' + a + ' is ' + JSON.stringify(v) + ', not ' + JSON.stringify(want)); };
log('values: A2 ' + val('A2') + ', C1 ' + val('C1') + ', D1 ' + JSON.stringify(val('D1')) + ', D2 ' + val('D2') + ', D3 ' + val('D3') + ', D4 ' + val('D4') + ', D5 ' + val('D5') + ', D6 ' + JSON.stringify(val('D6')) + ', D8 ' + val('D8'));
expect('A2', 12, 'a normal formula'); expect('C1', 10, 'a spill reader');
const total = rows * (rows - 1) / 2;
// v0 reads a data table as an empty sheet: the values below are the Rust engine's
if (calc) {
  expect('D1', 0, 'the first row of the table'); expect('D2', rows + 1, 'COUNTA over the table'); expect('D3', false, 'ISBLANK of the header');
  expect('D4', 5, 'ROWS'); expect('D5', total, 'SUM over the table'); expect('D6', 'word', 'a header'); expect('D7', total * 2, 'a reader of a reader');
  expect('D8', rows - 1, 'the last row');
}
const verify = (what) => {
  if (!calc) return;
  const d = S.verify();
  if (S.v0calc || S.failed || !S.applied) throw new Error(what + ': ' + S.log.slice(-5).join(' || '));
  if (d.length) throw new Error(what + ': the values shown are not v0\'s: ' + d.join('; '));
  log(what + ': agrees with v0');
};
verify('formulas reading the table');
// the table sorted (largest id first): formulas reading it follow
OX.app.activateSheet(wb.sheets.indexOf(t));
await OX.BigUI.sort(app, [{ col: 0, asc: false }]);
for (let i = 0; calc && i < 100 && val('D1') !== rows - 1; i++) await sleep(20);
if (calc) {
  expect('D1', rows - 1, 'after sorting the table'); expect('D8', 0, 'the last row after sorting'); expect('D5', total, 'SUM after sorting');
  log('after sorting: D1 ' + val('D1') + ', D8 ' + val('D8') + ' (tables changed ' + S.tablesChanged + ')');
  await loadAll();
  verify('after sorting the table');
}
// the data table itself still reads from its store
if (t.getValue(0, 0) === null) throw new Error('the data table lost its header');
log('DONE');
