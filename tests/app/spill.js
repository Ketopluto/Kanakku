// Normal-sheet recalculation in the installed app: an array blocked by a cell spills again once the cell is
// cleared, and a formula reading a recalculated array's area sees the new values (two v0 fixes found by the
// workbook differential). Works on a fresh workbook of the test profile (one without data tables, so that shadow
// mode and calculation authority, KANAKKU_RUST_CALC=1, take part).
await table();
const app = OX.app;
app.setWorkbook(OX.Workbook.create(1));
await sleep(100);
if (window.__kanakkuShadow && window.__kanakkuShadow.mode === 'calc' && !(await window.__kanakkuShadow.ready(20000))) throw new Error('the workbook was not handed over to Rust');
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
const S = window.__kanakkuShadow;
if (S && S.on) {
  await S.idle();
  if (S.mode === 'calc') {
    // the Rust engine calculated: v0 had calculated nothing, and recalculating now agrees with what was shown
    const d = S.verify();
    log('calc: change sets applied ' + S.applied + ', values written ' + S.written + ', v0 cells calculated ' + S.v0calc + ', differences ' + d.length);
    if (S.v0calc || S.failed || d.length || !S.applied) throw new Error('calc: ' + d.join('; ') + ' ' + S.log.slice(-5).join(' || '));
  } else {
    log('shadow: checked ' + S.checked + ', mismatches ' + S.mismatches);
    if (S.mismatches) throw new Error('Rust and v0 differ: ' + S.log.filter(m => /MISMATCH/.test(m)).join(' || ').slice(0, 2000));
  }
  if (val('A3') !== 3 || val('C2') !== 12 || val('E5') !== 13) throw new Error('after the check: A3 ' + val('A3') + ', C2 ' + val('C2') + ', E5 ' + val('E5'));
}
log('DONE');
