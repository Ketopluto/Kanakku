// Status bar on a data table: the selection's rows and columns before the figures.
const sh = await table();
const app = OX.app;
async function status(rect) {
  app.grid.selectRect(rect, { r: rect.r1, c: rect.c1 });
  app.onSelectionChange(); app.updateStatus();
  for (let i = 0; i < 200 && /Calculating/.test(app.statusStats.textContent); i++) await sleep(25);
  return app.statusStats.textContent;
}
let s = await status({ r1: 1, c1: 0, r2: 10, c2: 2 });
log('rows 1-10, A:C -> ' + s);
if (!s.startsWith('Rows: 10    Columns: 3    ')) throw new Error('range: ' + s);
s = await status({ r1: 0, c1: 1, r2: OX.ROWS() - 1, c2: 1 });
log('whole column B -> ' + s);
if (!s.startsWith('Rows: ' + sh.info.rows.toLocaleString() + '    Columns: 1')) throw new Error('column: ' + s);
s = await status({ r1: 5, c1: 0, r2: 9, c2: OX.MAX_COLS - 1 });
log('whole rows 5-9 -> ' + s);
if (!s.startsWith('Rows: 5    Columns: ' + sh.ncols)) throw new Error('rows: ' + s);
log('DONE');
