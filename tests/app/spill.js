// Normal-sheet recalculation in the installed app: an array blocked by a cell spills again once the cell is
// cleared, and a formula reading a recalculated array's area sees the new values (two v0 fixes found by the
// workbook differential). Works on a new sheet of the test profile's workbook.
await table();
const app = OX.app;
app.cmd('insertSheet');
await sleep(100);
const sh = app.sheet;
if (OX.BigUI.isBig && OX.BigUI.isBig(sh)) throw new Error('no normal sheet');
const put = (cells) => app.wb.tx('Typing', () => cells.forEach(([a, t]) => { const p = OX.parseAddr(a); app.wb.setInput(sh, p.r, p.c, t); }));
const val = (a) => { const p = OX.parseAddr(a), v = sh.getValue(p.r, p.c); return v instanceof OX.FormulaError ? v.code : v; };
put([['A1', '=SEQUENCE(3)']]);
put([['A2', 'x']]);
if (val('A1') !== '#SPILL!') throw new Error('A1 not blocked: ' + val('A1'));
app.grid.select(1, 0);
app.cmd('clearContents');
await sleep(50);
if (val('A1') !== 1 || val('A3') !== 3) throw new Error('A1 did not spill again: ' + val('A1') + ', A3 ' + val('A3'));
log('blocked array spills again after its blocker is cleared');
put([['C1', '=SEQUENCE(2)+F1'], ['E5', '=SUM(C2,F5)']]);
put([['F5', '1'], ['F1', '10']]);
if (val('C2') !== 12 || val('E5') !== 13) throw new Error('E5 read a stale C2: C2 ' + val('C2') + ', E5 ' + val('E5'));
log('a reader of a recalculated array sees its new values');
app.grid.select(0, 0);
log('DONE');
