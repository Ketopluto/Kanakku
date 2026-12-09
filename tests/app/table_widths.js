// A CSV opened as a data table gets column widths from its data (like AutoFit), so values show whole:
// numbers not squeezed to 1.6E+07, text not cut to its first letters. AutoFit Column Width uses the same sizing.
const sh = await table();
const app = OX.app, g = app.grid;
for (let i = 0; i < 200 && !sh.info.cols.some(c => c.width); i++) await sleep(25);
log('widths ' + sh.info.cols.map(c => c.name + '=' + c.width).join(' '));
if (!sh.info.cols.every(c => c.width >= 64)) throw new Error('a column has no width from its data');
await sleep(300);
const rows = Math.min(sh.info.rows, 50);
let checked = 0;
for (let r = 1; r <= rows; r++) for (let c = 0; c < sh.ncols; c++) {
  const v = sh.getValue(r, c); if (v === null || v === undefined || v === '') continue;
  const st = sh.displayStyle(r, c), w = sh.info.cols[c].width;
  const full = String(g.displayFor(r, c, v, st).text), shown = String(g.displayFor(r, c, v, st, w).text);
  if (w < OX.BigUI.FIT_MAX && shown !== full) throw new Error('row ' + r + ' ' + sh.info.cols[c].name + ': shows "' + shown + '" for "' + full + '" at ' + w + ' px');
  if (w < OX.BigUI.FIT_MAX && g.measure(OX.fontCss(st, 1), full) + 6 > w) throw new Error('row ' + r + ' ' + sh.info.cols[c].name + ': "' + full + '" is cut at ' + w + ' px');
  checked++;
}
log('values shown whole: ' + checked);
if (!checked) throw new Error('no values read');
// AutoFit Column Width on a narrowed column brings it back
await sh.t.setColumnProps(0, { width: 20 }); await sh.refreshInfo();
app.grid.selectRect({ r1: 0, c1: 0, r2: 0, c2: 0 }, { r: 0, c: 0 }); app.onSelectionChange();
app.cmd('autofitCols');
for (let i = 0; i < 200 && sh.info.cols[0].width === 20; i++) await sleep(25);
log('autofit column A -> ' + sh.info.cols[0].width);
if (!(sh.info.cols[0].width > 20)) throw new Error('AutoFit left column A at ' + sh.info.cols[0].width);
log('DONE');
