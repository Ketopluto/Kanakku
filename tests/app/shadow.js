// Shadow mode (ADR-0011 step 4; run with KANAKKU_SHADOW=1): the Rust workbook follows the edits made in the
// app and matches its values after each. Works on a fresh workbook of the test profile (shadow mode skips
// workbooks with data tables). Then makes v0 diverge on purpose, to show a difference is caught.
await table(); // the test file's import is done: it won't add a data table to the workbook below
for (let i = 0; i < 100 && !(window.__kanakkuShadow && window.__kanakkuShadow.on); i++) await sleep(50);
const S = window.__kanakkuShadow;
if (!S || !S.on) throw new Error('shadow mode is not on (KANAKKU_SHADOW=1 and the test profile are needed)');
const app = OX.app, Ops = OX.Ops;
app.setWorkbook(OX.Workbook.create(2));
const wb = app.wb, s1 = wb.sheets[0], s2 = wb.sheets[1];
const R = (a) => { const r = OX.parseRange(a); return { r1: r.r1, c1: r.c1, r2: r.r2, c2: r.c2 }; };
const put = (sh, cells) => wb.tx('Typing', () => cells.forEach(([a, t]) => { const p = OX.parseAddr(a); wb.setInput(sh, p.r, p.c, t); }));
const settle = async (what) => { await S.idle(); log(what + ': checked ' + S.checked + ', mismatches ' + S.mismatches); };

// typing: constants, formulas, arrays, another sheet, a name
put(s1, [['A1', '10'], ['A2', '20'], ['A3', '30'], ['A4', 'x'], ['B1', '=A1*2'], ['B2', '=SUM(A1:A3)'], ['B3', '=COUNTA(A:A)']]);
put(s1, [['D1', '=SEQUENCE(3,2,5)'], ['C5', '=D2+F1'], ['F1', '1/2/2024'], ['F2', '12%']]);
put(s2, [['A1', '=Sheet1!B2*3'], ['A2', '=SUM(Sheet1!A:A)'], ['A3', '=TEXT(Sheet1!F1,"yyyy-mm-dd")']]);
wb.tx('Name', () => wb.defineName('Rate', '=Sheet1!$A$2'));
put(s1, [['G1', '=Rate*2'], ['G2', '=INDIRECT("A"&3)'], ['G3', '=SUBTOTAL(9,A1:A3)']]);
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
// undo and redo (sent as snapshots)
for (let i = 0; i < 5; i++) app.undo();
for (let i = 0; i < 3; i++) app.redo();
put(s1, [['A1', '5']]);
await settle('undo and redo');
const ok = S.mismatches;
if (ok) throw new Error('mismatches: ' + S.log.filter(m => /MISMATCH/.test(m)).join(' || ').slice(0, 3000));
log('edits sent as steps: ' + S.mirrored + '; snapshots: ' + S.loads + ' ' + JSON.stringify(S.resyncs));
log('incrementally recalculated in Rust: ' + S.incremental + ' of ' + S.checked);
// a divergence is caught: change a v0 cell behind the shadow's back, then edit something it reads
const k = 0 * 16384 + 30;
s1.cells.set(k, { v: 1000 });
put(s1, [['AF1', '=AE1+1']]);
await S.idle();
if (S.mismatches !== 1) throw new Error('a divergence was not caught: ' + S.mismatches);
log('a divergence is caught: ' + S.log.filter(m => /MISMATCH/.test(m))[0].slice(0, 300));
// and reported once: the next edit sends a snapshot and they agree again
put(s1, [['AF2', '=AF1*2']]);
await S.idle();
if (S.mismatches !== 1) throw new Error('mismatches after the snapshot: ' + S.mismatches);
log('DONE');
