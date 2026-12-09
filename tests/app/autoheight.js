// Rows grow to fit wrapped text (legacy/ts/ui/autoheight.ts): a paragraph makes its row taller, a word doesn't;
// Option+Enter in the cell editor breaks a line and wraps; the row shrinks back when the text goes or the column
// widens; undo takes the height back with the edit; a height set by hand stays. Works on a fresh workbook of
// the test profile.
await table(); // the test file's import is done
const app = OX.app, Ops = OX.Ops;
app.setWorkbook(OX.Workbook.create(1));
const wb = app.wb, sh = app.sheet;
const R = (a) => { const r = OX.parseRange(a); return { r1: r.r1, c1: r.c1, r2: r.r2, c2: r.c2 }; };
const put = (a, t) => { const p = OX.parseAddr(a); wb.tx('Typing', () => wb.setInput(sh, p.r, p.c, t)); };
const h = (row) => sh.rowHeight(row - 1);
const expect = (what, ok) => { log((ok ? 'ok   ' : 'FAIL ') + what); if (!ok) throw new Error(what); };
const para = 'This is a whole paragraph of text that cannot possibly fit on one line of a normal width column, so it wraps.';

put('A1', 'word');
Ops.applyStyle(wb, sh, R('A1'), { wrap: true });
expect('a wrapped word keeps the default height (' + h(1) + ')', h(1) === 20);
put('A2', para);
Ops.applyStyle(wb, sh, R('A2'), { wrap: true });
const tall = h(2);
expect('a wrapped paragraph makes its row taller (' + tall + ' px)', tall > 60);
expect('row 2 follows its content', sh.autoRows.has(1));
put('A3', para);
expect('unwrapped text leaves its row alone (' + h(3) + ')', h(3) === 20);

// a wider column needs fewer lines: the row shrinks; narrower: it grows again
wb.tx('Column width', () => wb.setMapValue(sh.colWidths, 0, 400));
const wide = h(2);
expect('widening the column shrinks the row (' + tall + ' -> ' + wide + ')', wide < tall && wide >= 20);
wb.tx('Column width', () => wb.setMapValue(sh.colWidths, 0, null));
expect('narrowing it grows the row again (' + h(2) + ')', h(2) === tall);

// undo takes the height back with the edit
put('A2', 'short');
expect('short text shrinks the row back (' + h(2) + ')', h(2) === 20 && !sh.autoRows.has(1));
app.undo();
expect('undo brings back the paragraph and its height (' + h(2) + ')', h(2) === tall && sh.getValue(1, 0) === para);
app.redo();
expect('redo shrinks it again (' + h(2) + ')', h(2) === 20);

// a height set by hand stays
put('A2', para);
expect('the paragraph is back (' + h(2) + ')', h(2) === tall);
Ops.setRowHeight(wb, sh, [1], 30);
expect('a height set by hand is kept (' + h(2) + ')', h(2) === 30 && !sh.autoRows.has(1));
put('A2', para + ' ' + para);
expect('and editing the row doesn\'t change it (' + h(2) + ')', h(2) === 30);
app.cmd('autofitRows'); // the active cell is A1: row 1 only
app.grid.select(1, 0);
app.cmd('autofitRows');
expect('AutoFit Row Height hands it back to its content (' + h(2) + ')', h(2) > tall && sh.autoRows.has(1));

// Option+Enter in the cell editor: a line break in the cell, which then wraps, and the row fits two lines
app.grid.select(4, 0);
app.editor.start('first', 'enter');
await sleep(50);
const ta = app.editor.focusTarget;
ta.selectionStart = ta.selectionEnd = ta.value.length;
ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', altKey: true, bubbles: true, cancelable: true }));
app.editor.replaceRange(ta.value.length, ta.value.length, 'second');
ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
await sleep(50);
const st = sh.styleAt(4, 0);
expect('Option+Enter typed a line break (' + JSON.stringify(sh.getValue(4, 0)) + ')', sh.getValue(4, 0) === 'first\nsecond');
expect('the cell wraps', !!(st && st.wrap));
expect('its row fits two lines (' + h(5) + ' px)', h(5) >= 40 && h(5) < 50);

// saved and opened again: heights that follow content still do, a height set by hand stays set
Ops.setRowHeight(wb, sh, [6], 33);
let back = OX.XLSX.read(OX.XLSX.write(wb), { recalc: false });
if (back && typeof back.then === 'function') back = await back;
const s2 = back.sheets[0];
expect('after saving, row 5 still follows its content', s2.autoRows.has(4) && s2.rowHeights.get(4) === h(5));
expect('and row 7 keeps the height set by hand', s2.rowHeights.get(6) === 33 && !s2.autoRows.has(6));

// Columns widen for a typed date or formatted number that would show as ####, as in Excel; text and General
// numbers don't widen, a width set by hand stays, undo takes the width back with the entry
const w = (col) => sh.colWidth(OX.parseAddr(col + '1').c);
const std = w('M');
put('L1', '2026-01-03');
expect('a date that fits leaves its column as it is (' + JSON.stringify(sh.getValue(0, 11)) + ')', w('L') === std);
put('M1', '2026-09-30 13:45');
expect('a typed date that would show #### widens its column (' + std + ' -> ' + w('M') + ' px)', w('M') > std);
app.cmd('undo');
expect('undo takes the width back', w('M') === std);
put('N1', 'a long text that runs over into the next cells');
put('N2', '1234567.891234');
expect('text and General numbers leave the column as it is', w('N') === std);
Ops.setColWidth ? Ops.setColWidth(wb, sh, [OX.parseAddr('O1').c], 30) : wb.tx('Width', () => wb.setMapValue(sh.colWidths, OX.parseAddr('O1').c, 30));
put('O1', '2026-09-30 13:45');
expect('a width set by hand stays', w('O') === 30);

// the cell editor is one row tall on a one-line cell (a textarea's two default rows made every edit two lines)
app.grid.select(20, 0);
app.editor.start('=SU', 'edit'); app.editor.autosize();
const eh = app.editor.ta.offsetHeight;
app.editor.cancel ? app.editor.cancel() : document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
expect('the cell editor covers one row (' + eh + ' px for a ' + h(21) + ' px row)', eh <= h(21) + 2);

// Wrap Text over a big sheet fits every row, not only the first few thousand (it gave up past 5000 rows, so a
// 35,000-row sheet showed only the last line of each cell); rows past the screen fit in the background
app.setWorkbook(OX.Workbook.create(1));
const wb3 = app.wb, sh3 = app.sheet, N = 12000;
wb3.tx('Paste', () => { for (let r = 0; r < N; r++) { wb3.setInput(sh3, r, 0, 'ID-' + r + '-' + 'X'.repeat(40)); wb3.setInput(sh3, r, 1, para); } });
app.grid.selectRect({ r1: 0, c1: 0, r2: OX.ROWS() - 1, c2: OX.MAX_COLS - 1 }, { r: 0, c: 0 }); app.onSelectionChange();
app.cmd('wrap');
expect('the rows on screen fit at once (' + sh3.rowHeight(0) + ' px)', sh3.rowHeight(0) > 60);
for (let i = 0; i < 400 && OX.autoHeightBusy(); i++) await sleep(25);
expect('every row fits, down to row ' + N + ' (' + sh3.rowHeight(N - 1) + ' px)', !OX.autoHeightBusy() && sh3.rowHeight(N - 1) === sh3.rowHeight(0) && sh3.rowHeight(7000) === sh3.rowHeight(0));
app.cmd('undo');
expect('undo takes every height back', sh3.rowHeight(0) === 20 && sh3.rowHeight(N - 1) === 20);
log('DONE');
