// Calculated columns through the UI: type a formula in a data-table cell, confirm, check values, edits.
const sh = await table();
log('table: ' + sh.info.rows + ' rows, ' + sh.info.cols.length + ' columns');
const nc = sh.info.cols.length;
await sh.t.addColumn('calc', nc); await sh.refreshInfo();
const t0 = performance.now();
OX.BigUI.commitEdit(OX.app, sh, 6, nc, '=B7*E7+LEN(C7)');
let btn = null;
for (let i = 0; i < 100 && !btn; i++) { await sleep(50); btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent === 'Apply'); }
if (!btn) throw new Error('no confirmation dialog');
btn.click();
for (let i = 0; i < 6000 && !(sh.info.cols[nc] && sh.info.cols[nc].formula); i++) await sleep(50);
log('formula ' + sh.info.cols[nc].formula + ' computed in ' + ((performance.now() - t0) / 1000).toFixed(2) + ' s');
log('formula bar, row 10: ' + sh.getInput(10, nc));
const g = await sh.t.getRows(0, 2, 0, nc);
log('rows 1-2: ' + JSON.stringify(g.values));
const want = g.values.map(r => typeof r[1] === 'number' && typeof r[4] === 'number' ? r[1] * r[4] + String(r[2]).length : null);
if (want[0] !== null && g.values[0][nc] !== want[0]) throw new Error('row 1 is ' + g.values[0][nc] + ', expected ' + want[0]);
await OX.BigUI.commitEdit(OX.app, sh, 1, 1, '100');
const g2 = await sh.t.getRows(0, 1, 0, nc);
log('after B2 = 100: ' + JSON.stringify(g2.values[0]));
if (g2.values[0][nc] !== 100 * g2.values[0][4] + String(g2.values[0][2]).length) throw new Error('row 1 did not follow the edit');
try { await sh.t.setCells([{ row: 0, col: nc, value: 5 }]); throw new Error('a calculated cell could be edited'); }
catch (e) { if (/calculated column/.test(e.message)) log('editing a calculated cell is refused: ' + e.message); else throw e; }
log('DONE');
