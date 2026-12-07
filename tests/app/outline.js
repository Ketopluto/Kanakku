// Outlines (legacy/ts/ui/outline.ts): Group rows and columns, Hide/Show Detail, level buttons, the +/− bars beside
// the headers, Ungroup, undo, and the levels surviving an inserted row and an xlsx round trip. Fresh workbook.
await table();
const app = OX.app;
app.setWorkbook(OX.Workbook.create(1));
const wb = app.wb, sh = app.sheet;
const expect = (what, ok) => { log((ok ? 'ok   ' : 'FAIL ') + what); if (!ok) throw new Error(what); };
const selRows = (a, b) => { app.sel.ranges = [{ r1: a, c1: 0, r2: b, c2: OX.MAX_COLS - 1 }]; app.sel.active = { r: a, c: 0 }; app.onSelectionChange(); };
const selCols = (a, b) => { app.sel.ranges = [{ r1: 0, c1: a, r2: OX.ROWS() - 1, c2: b }]; app.sel.active = { r: 0, c: a }; app.onSelectionChange(); };
for (let r = 0; r < 12; r++) wb.tx('Typing', () => wb.setInput(sh, r, 0, String(r + 1)));

selRows(1, 4); app.cmd('outline.group');
expect('rows 2-5 are level 1', [1, 2, 3, 4].every(r => sh.rowLevels.get(r) === 1) && !sh.rowLevels.has(0) && !sh.rowLevels.has(5));
selRows(2, 3); app.cmd('outline.group');
expect('rows 3-4 are level 2', sh.rowLevels.get(2) === 2 && sh.rowLevels.get(3) === 2);
await sleep(200); app.grid.render && app.grid.render();
await sleep(100);
const bar = document.querySelector('.outline-bar.rows');
expect('the row outline bar shows (' + (bar && bar.style.display) + ')', bar && bar.style.display !== 'none');
const btns = Array.from(bar.querySelectorAll('.outline-btn')).map(b => b.textContent);
expect('it has level buttons 1-3 and − buttons (' + btns.join(' ') + ')', btns.includes('1') && btns.includes('3') && btns.filter(b => b === '−').length === 2);
expect('the grid moved over for the bar', parseInt(app.gridHost.style.marginLeft) > 0);

// level 1 button: only level-0 rows show
Array.from(bar.querySelectorAll('.outline-btn')).find(b => b.textContent === '1').click();
expect('level 1 hides rows 2-5', [1, 2, 3, 4].every(r => sh.hiddenRows.has(r)) && !sh.hiddenRows.has(5));
app.undo();
expect('undo shows them again', sh.hiddenRows.size === 0);

// Hide Detail at the summary row (row 6) collapses the outer group; Show Detail opens it
app.sel.ranges = [{ r1: 5, c1: 0, r2: 5, c2: 0 }]; app.sel.active = { r: 5, c: 0 };
app.cmd('outline.hideDetail');
expect('Hide Detail at the summary row hides rows 2-5', [1, 2, 3, 4].every(r => sh.hiddenRows.has(r)));
await sleep(100); app.grid.render && app.grid.render();
const plus = Array.from(document.querySelectorAll('.outline-bar.rows .outline-btn')).filter(b => b.textContent === '+');
expect('the bar shows a + for the collapsed group', plus.length >= 1);
plus[0].click();
expect('clicking + shows the detail again', ![1, 2, 3, 4].some(r => sh.hiddenRows.has(r)));

// columns
selCols(1, 2); app.cmd('outline.group');
expect('columns B:C are level 1', sh.colLevels.get(1) === 1 && sh.colLevels.get(2) === 1);
// inserting a row above moves the levels down
wb.tx('Insert', () => OX.Ops.insertRows(wb, sh, 0, 1));
expect('an inserted row moves the levels (rows 3-6 now)', sh.rowLevels.get(2) === 1 && !sh.rowLevels.has(1) && sh.rowLevels.get(3) === 2);
app.undo();
expect('undo moves them back', sh.rowLevels.get(1) === 1);

// xlsx round trip
const bytes = OX.XLSX.write(wb);
const back = OX.XLSX.read(bytes).sheets[0];
expect('xlsx keeps row levels', back.rowLevels.get(1) === 1 && back.rowLevels.get(2) === 2 && back.rowLevels.get(4) === 1);
expect('xlsx keeps column levels', back.colLevels.get(1) === 1 && back.colLevels.get(2) === 1 && !back.colLevels.has(3));

// Ungroup the inner rows, then Clear Outline
selRows(2, 3); app.cmd('outline.ungroup');
expect('Ungroup lowers rows 3-4 to level 1', sh.rowLevels.get(2) === 1);
app.cmd('outline.clear');
expect('Clear Outline removes every level', sh.rowLevels.size === 0 && sh.colLevels.size === 0);
await sleep(100); app.grid.render && app.grid.render(); await sleep(50);
expect('the bars go away', document.querySelector('.outline-bar.rows').style.display === 'none' && !app.gridHost.style.marginLeft);
// shortcut binding
const km = OX.Keymap && OX.Keymap.find ? OX.Keymap.find('group') : null;
log('keymap group: ' + JSON.stringify(km && (km.mac || km.keys)));
log('DONE');
