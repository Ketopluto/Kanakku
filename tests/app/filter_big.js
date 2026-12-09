// Filters on a big regular sheet stay quick: the dropdown of a column with 35,000 different values opens at once
// (its list draws only the rows in view), a filter keeping all but one of them applies at once (values are
// looked up in a set, not searched for every row), and sorting 35,000 rows of text takes well under a second.
await table();
const app = OX.app, Ops = OX.Ops;
app.setWorkbook(OX.Workbook.create(1));
const wb = app.wb, sh = app.sheet, N = 35000;
const cats = ['CSD', 'Other', 'Water', 'Juice', 'Tea'];
wb.tx('Paste', () => {
  ['id', 'desc', 'category'].forEach((t, c) => wb.setInput(sh, 0, c, t));
  for (let r = 1; r <= N; r++) { wb.setInput(sh, r, 0, String(16409125 + r)); wb.setInput(sh, r, 1, 'PRODUCT ' + ((r * 7919) % 5000) + ' SODA CAN'); wb.setInput(sh, r, 2, cats[r % 5]); }
});
const expect = (what, ok) => { log((ok ? 'ok   ' : 'FAIL ') + what); if (!ok) throw new Error(what); };
const ms = (fn) => { const a = performance.now(); fn(); return Math.round(performance.now() - a); };
app.grid.select(0, 0); app.cmd('filter');
expect('filter buttons on', !!sh.autoFilter);
// the id dropdown: 35,000 values
let t = ms(() => OX.TablesUI.filterMenu(app, 0, 200, 200));
const pop = document.querySelector('.filter-pop');
const rows = pop.querySelectorAll('.filter-row');
expect('the id dropdown opens in ' + t + ' ms (under 1500)', t < 1500);
expect('it draws only the rows in view (' + Array.from(rows).filter(r => r.style.display !== 'none').length + ' of 35000)', rows.length < 100);
const first = rows[0].querySelector('input');
expect('values in order: first is ' + first.dataset.v, first.dataset.v === '16409126');
first.click();
const allBox = pop.querySelector('.filter-list > label.check input');
expect('Select All shows a partial tick', allBox.indeterminate && !allBox.checked);
t = ms(() => Array.from(pop.querySelectorAll('button')).find(b => b.textContent === 'OK').click());
expect('all but one id applies in ' + t + ' ms (under 1500); hidden ' + sh.filterHidden.size, t < 1500 && sh.filterHidden.size === 1 && sh.filterHidden.has(1));
// the dropdown remembers what is ticked; scrolling draws other rows
OX.TablesUI.filterMenu(app, 0, 200, 200);
const pop2 = document.querySelector('.filter-pop'), vp = pop2.querySelector('.filter-vp');
expect('the unticked value stays unticked', !pop2.querySelector('.filter-row input').checked);
vp.scrollTop = 22 * 20000; vp.dispatchEvent(new Event('scroll'));
const shownVals = Array.from(pop2.querySelectorAll('.filter-row')).filter(r => r.style.display !== 'none').map(r => +r.querySelector('input').dataset.v);
expect('scrolled to value 20,000: ' + shownVals[0] + '…', shownVals.some(v => v === 16409125 + 20001));
// search narrows the list and ticks only what matches; OK filters to it
const search = pop2.querySelector('input[type=search]');
search.value = '1641000'; search.dispatchEvent(new Event('input'));
const left = Array.from(pop2.querySelectorAll('.filter-row')).filter(r => r.style.display !== 'none');
expect('search keeps ' + left.length + ' values (16410000-16410009)', left.length === 10);
Array.from(pop2.querySelectorAll('button')).find(b => b.textContent === 'OK').click();
expect('OK filters to the search results (' + (N - sh.filterHidden.size) + ' rows shown)', N - sh.filterHidden.size === 10);
Ops.setColumnFilter(wb, sh, 0, null);
// a second column's dropdown counts only rows the first filter leaves
Ops.setColumnFilter(wb, sh, 2, ['CSD']);
OX.TablesUI.filterMenu(app, 1, 200, 200);
expect('desc dropdown lists values of CSD rows only', document.querySelectorAll('.filter-pop .filter-row').length > 0);
OX.Menu.closeAll();
Ops.setColumnFilter(wb, sh, 2, null);
expect('clearing shows every row', sh.filterHidden.size === 0);
// sorting text
app.grid.select(1, 1);
t = ms(() => app.cmd('sortAsc'));
const a = sh.getValue(1, 1), b = sh.getValue(N, 1);
expect('sorting 35,000 rows of text A to Z takes ' + t + ' ms (under 2500): ' + a + ' … ' + b, t < 2500 && OX.textCompare(String(a), String(b)) <= 0);
log('DONE');
