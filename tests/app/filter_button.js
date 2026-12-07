// The Home tab's Filter button: its own group (not inside Editing), a toggle that turns filtering on for the
// data around the active cell and off again, shown pressed while on. Works on a fresh workbook.
await table();
const app = OX.app;
app.setWorkbook(OX.Workbook.create(1));
const wb = app.wb, sh = app.sheet;
wb.tx('Typing', () => [['Name', 'Qty'], ['a', '1'], ['b', '2'], ['c', '3']].forEach((row, r) => row.forEach((t, c) => wb.setInput(sh, r, c, t))));
app.grid.select(1, 0);
const expect = (what, ok) => { log((ok ? 'ok   ' : 'FAIL ') + what); if (!ok) throw new Error(what); };
const home = Array.from(document.querySelectorAll('.rgroup')).filter(g => g.closest('[class*=panel]') && g.querySelector('.rgroup-label'));
const group = name => home.find(g => g.querySelector('.rgroup-label').textContent === name);
const editing = group('Editing'), filter = group('Filter');
expect('the Home tab has a Filter group', !!filter);
expect('Editing no longer holds Filter', !!editing && !/Filter/.test(editing.querySelector('.rgroup-items').textContent));
const btn = Array.from(filter.querySelectorAll('button.rbtn')).find(b => /^\s*Filter\s*$/.test(b.textContent));
expect('it has a Filter button', !!btn);
btn.click();
await sleep(50);
OX.Ribbon.refresh(app);
expect('one click turns filtering on for the data (' + JSON.stringify(sh.autoFilter && [sh.autoFilter.r1, sh.autoFilter.c1, sh.autoFilter.r2, sh.autoFilter.c2]) + ')', !!sh.autoFilter && sh.autoFilter.r2 === 3 && sh.autoFilter.c2 === 1);
expect('the button shows it is on', btn.classList.contains('on'));
btn.click();
await sleep(50);
OX.Ribbon.refresh(app);
expect('the next click turns it off', !sh.autoFilter);
expect('and the button shows it is off', !btn.classList.contains('on'));
log('DONE');
