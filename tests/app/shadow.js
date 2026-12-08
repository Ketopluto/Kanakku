// Shadow mode (ADR-0011 step 4; run with KANAKKU_SHADOW=1): the Rust workbook follows the edits made in the
// app and matches its values after each, Excel tables and filters included. Works on a fresh workbook of the
// test profile (shadow mode skips workbooks with data tables). Then makes v0 diverge on purpose, to show a
// difference is caught.
// With KANAKKU_RUST_CALC=1 the Rust engine calculates and v0 doesn't: at each checkpoint v0 recalculates the
// workbook from scratch and every value shown must be what Rust had calculated.
await table(); // the test file's import is done: it won't add a data table to the workbook below
for (let i = 0; i < 100 && !(window.__kanakkuShadow && window.__kanakkuShadow.on); i++) await sleep(50);
const S = window.__kanakkuShadow;
if (!S || !S.on) throw new Error('shadow mode is not on (KANAKKU_SHADOW=1 and the test profile are needed)');
const app = OX.app, Ops = OX.Ops;
app.setWorkbook(OX.Workbook.create(2));
const wb = app.wb, s1 = wb.sheets[0], s2 = wb.sheets[1];
const R = (a) => { const r = OX.parseRange(a); return { r1: r.r1, c1: r.c1, r2: r.r2, c2: r.c2 }; };
const put = (sh, cells) => wb.tx('Typing', () => cells.forEach(([a, t]) => { const p = OX.parseAddr(a); wb.setInput(sh, p.r, p.c, t); }));
const calc = S.mode === 'calc';
if (calc && !(await S.ready(20000))) throw new Error('the workbook was not handed over to Rust');
let verified = 0;
const settle = async (what) => {
  await S.idle();
  if (calc) {
    if (S.v0calc) throw new Error('v0 calculated ' + S.v0calc + ' cells of a workbook Rust calculates');
    if (S.failed) throw new Error('the Rust engine failed: ' + S.log.filter(m => /error/.test(m)).join(' || ').slice(0, 2000));
    const d = S.verify();
    verified++;
    if (d.length) throw new Error('after ' + what + ', the values shown are not v0\'s: ' + d.join('; '));
    log(what + ': exchanged ' + S.checked + ', values written ' + S.written + ', cells asked for afresh ' + S.fresh + '; all agree with v0');
  } else log(what + ': checked ' + S.checked + ', mismatches ' + S.mismatches);
};

// typing: constants, formulas, arrays, another sheet, a name
put(s1, [['A1', '10'], ['A2', '20'], ['A3', '30'], ['A4', 'x'], ['B1', '=A1*2'], ['B2', '=SUM(A1:A3)'], ['B3', '=COUNTA(A:A)']]);
put(s1, [['D1', '=SEQUENCE(3,2,5)'], ['C5', '=D2+F1'], ['F1', '1/2/2024'], ['F2', '12%']]);
put(s2, [['A1', '=Sheet1!B2*3'], ['A2', '=SUM(Sheet1!A:A)'], ['A3', '=TEXT(Sheet1!F1,"yyyy-mm-dd")']]);
wb.tx('Name', () => wb.defineName('Rate', '=Sheet1!$A$2'));
put(s1, [['G1', '=Rate*2'], ['G2', '=INDIRECT("A"&3)'], ['G3', '=SUBTOTAL(9,A1:A3)']]);
put(s1, [['G4', '=TODAY()'], ['G5', '=WEEKDAY(TODAY())'], ['G6', '3 Mar']]); // the user's local day and year, not UTC's
for (let i = 0; i < 20; i++) put(s1, [['A' + (1 + i % 3), String(i * 7 - 40)]]);
await settle('typing');
// structure: rows and columns inserted and deleted, cells shifted, merges
Ops.insertRows(wb, s1, 1, 2);
Ops.deleteCols(wb, s1, 4, 1);
Ops.shiftCells(wb, s1, R('A2:B3'), 'down');
Ops.insertCols(wb, s2, 0, 1);
Ops.merge(wb, s1, R('H5:I6'));
put(s1, [['H4', '=SEQUENCE(4)']]);
Ops.unmerge(wb, s1, R('H5:I6'));
await settle('structure');
// copy and paste (all modes), cut, fill, clear, sort, replace, text to columns, hide, styles
let clip = Ops.copy(wb, s1, R('A1:C4'), false);
put(s1, [['A1', '99']]);   // the clipboard keeps what was copied
Ops.paste(wb, s2, R('D1'), clip, 'all');
Ops.paste(wb, s2, R('H1'), clip, 'values');
Ops.paste(wb, s2, R('L1'), clip, 'transpose');
clip = Ops.copy(wb, s1, R('B1:B3'), true);
Ops.paste(wb, s1, R('K1'), clip, 'all');
Ops.fill(wb, s1, R('A1:A2'), R('A1:A8'), false);
Ops.fillInput(wb, s1, R('M1:M5'), '=ROW()*2', 0, 12);
Ops.clear(wb, s1, R('A6:A7'), 'contents');
put(s1, [['P1', 'b'], ['P2', 'a'], ['P3', 'c'], ['Q1', '3'], ['Q2', '1'], ['Q3', '2'], ['R1', '=SUM(Q1:Q2)']]);
Ops.sort(wb, s1, R('P1:Q3'), [{ col: 15, asc: true }], false);
Ops.replaceAll(wb, s1, 'b', 'z', {});
put(s1, [['S1', 'a,1,2'], ['S2', 'b,3,4']]);
Ops.textToColumns(wb, s1, R('S1:S2'), ',');
put(s1, [['V1', '=SUBTOTAL(109,A1:A8)'], ['V2', '=AGGREGATE(9,5,A1:A8)']]);
Ops.hide(wb, s1, 'row', 2, 3, true);
Ops.applyStyle(wb, s1, R('A1:B2'), { nf: '0.00' });
put(s1, [['W1', '=CELL("format",A1)']]);
Ops.pasteText(wb, s1, R('X1'), [['1', '=X1+1'], ['3', 'hello']]);
await settle('commands');
// sheets: renamed (references follow), added, moved, deleted
wb.tx('Rename', () => wb.renameSheet(s2, 'Data'));
put(s1, [['Z1', '=Data!A1+1']]);
wb.tx('Add', () => wb.addSheet('Extra', 0));
wb.tx('Move', () => wb.moveSheet(wb.sheets[0], 2));
put(wb.sheets[2], [['A1', '=Sheet1!B2']]);
wb.tx('Delete', () => wb.removeSheet(wb.sheets[2]));
wb.tx('Name', () => wb.deleteName('Rate'));
await settle('sheets');
// Excel tables and filters (sent as table steps; a header typed into goes as a snapshot)
const T = OX.Tables, s3 = wb.sheets[0];
put(s3, [['AA1', 'Item'], ['AB1', 'Qty'], ['AC1', 'Price'], ['AA2', 'pen'], ['AB2', '3'], ['AC2', '2'], ['AA3', 'ink'], ['AB3', '5'], ['AC3', '7'],
  ['AA4', 'pad'], ['AB4', '1'], ['AC4', '4']]);
let tb = T.create(wb, s3, R('AA1:AC4'), { hasHeaders: true });
put(s3, [['AD2', '=[@Qty]*[@Price]']]);
T.autoExpand(wb, s3, 1, 29);
T.applyCalculatedColumn(wb, s3, 1, 29);
put(s3, [['AF1', '=SUM(Table1[Column1])'], ['AF2', '=SUBTOTAL(109,Table1[Qty])'], ['AF3', '=COUNTA(Table1[#All])'], ['AF4', '=Table1[[#Headers],[Price]]']]);
put(s3, [['AA5', 'cap']]);
T.autoExpand(wb, s3, 4, 26);
T.applyCalculatedColumn(wb, s3, 4, 26);
tb = T.byId(s3, tb.id);
T.setTotalsRow(wb, s3, tb, true);
T.setTotalsFn(wb, s3, T.byId(s3, tb.id), 1, 'average');
T.setFilter(wb, s3, T.byId(s3, tb.id), 1, { cond: { op: 'gt', v: '2' } });
T.sort(wb, s3, T.byId(s3, tb.id), [{ col: 28, asc: false }]);
T.insertRows(wb, s3, T.byId(s3, tb.id), 2, 1);
T.rename(wb, s3, T.byId(s3, tb.id), 'Sales');
put(s3, [['AF5', '=SUM(Sales[Price])']]);
T.setOption(wb, s3, T.byId(s3, tb.id), 'showBandedColumns', true);
T.clearFilters(wb, s3, T.byId(s3, tb.id));
T.resize(wb, s3, T.byId(s3, tb.id), R('AA1:AE8'));
put(s3, [['AB1', 'Units']]);
Ops.setAutoFilter(wb, s3, R('P1:Q3'));
Ops.setColumnFilter(wb, s3, 1, null, { op: 'lt', v: '3' });
T.convertToRange(wb, s3, T.byId(s3, tb.id));
await settle('tables and filters');
// undo and redo (sent as snapshots)
for (let i = 0; i < 5; i++) app.undo();
for (let i = 0; i < 3; i++) app.redo();
put(s1, [['A1', '5']]);
await settle('undo and redo');
const ok = S.mismatches;
if (ok) throw new Error('mismatches: ' + S.log.filter(m => /MISMATCH/.test(m)).join(' || ').slice(0, 3000));
log('edits sent as steps: ' + S.mirrored + '; snapshots: ' + S.loads + ' ' + JSON.stringify(S.resyncs));
log('incrementally recalculated in Rust: ' + S.incremental + ' of ' + S.checked);
if (calc) {
  // the Rust engine calculated (KANAKKU_RUST_CALC=1): its values were shown, and v0 agreed at every checkpoint
  log('calc: change sets applied ' + S.applied + ', values written ' + S.written + ', checkpoints verified ' + verified + ', v0 cells calculated ' + S.v0calc);
  if (!S.applied || !S.written) throw new Error('no change set was applied');
} else {
  // a divergence is caught: change a v0 cell behind the shadow's back, then edit something it reads
  const k = 0 * 16384 + 60; // BI1, away from the table (undo and redo brought it back)
  s1.cells.set(k, { v: 1000 });
  put(s1, [['BJ1', '=BI1+1']]);
  await S.idle();
  if (S.mismatches !== 1) throw new Error('a divergence was not caught: ' + S.mismatches);
  log('a divergence is caught: ' + S.log.filter(m => /MISMATCH/.test(m))[0].slice(0, 300));
  // and reported once: the next edit sends a snapshot and they agree again
  put(s1, [['BJ2', '=BJ1*2']]);
  await S.idle();
  if (S.mismatches !== 1) throw new Error('mismatches after the snapshot: ' + S.mismatches);
}
log('DONE');
