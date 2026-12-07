// Spelling (legacy/ts/ui/spelling.ts + apps/desktop/src-tauri/src/spell.rs): F7 on a sheet with mistakes opens the
// Spelling dialog with suggestions from the Mac's checker; Change fixes the cell (one undo step); Ignore All skips
// a word everywhere; formulas, capitals and numbers are left alone. Fresh workbook.
await table();
const app = OX.app;
app.setWorkbook(OX.Workbook.create(1));
const wb = app.wb, sh = app.sheet;
const expect = (what, ok) => { log((ok ? 'ok   ' : 'FAIL ') + what); if (!ok) throw new Error(what); };
const put = (r, c, t) => wb.tx('Typing', () => wb.setInput(sh, r, c, t));
put(0, 0, 'I recieve the parcel');
put(1, 0, 'NASA and qwzxv');
put(2, 0, '=UPPER("teh")');
put(3, 0, 'all good here');
put(4, 0, 'recieve again');
app.sel.ranges = [{ r1: 0, c1: 0, r2: 0, c2: 0 }]; app.sel.active = { r: 0, c: 0 };
app.keysink.dispatchEvent(new KeyboardEvent('keydown', { key: 'F7', code: 'F7', bubbles: true, cancelable: true }));
let d = null;
for (let i = 0; i < 50 && !d; i++) { await sleep(100); d = Array.from(document.querySelectorAll('.dialog')).find(x => /Spelling/.test(x.textContent)); }
expect('F7 opens the Spelling dialog', !!d);
expect('the first word is recieve (' + d.querySelector('.spell-word').textContent + ')', d.querySelector('.spell-word').textContent === 'recieve');
const opts = Array.from(d.querySelectorAll('.spell-list option')).map(o => o.textContent);
expect('suggestions include receive (' + opts.join(', ') + ')', opts.includes('receive'));
const btn = (t) => Array.from(d.querySelectorAll('button')).find(b => b.textContent.trim() === t);
btn('Change').click();
await sleep(100);
expect('Change fixes A1 (' + sh.getValue(0, 0) + ')', sh.getValue(0, 0) === 'I receive the parcel');
expect('next comes qwzxv, not NASA (' + d.querySelector('.spell-word').textContent + ')', d.querySelector('.spell-word').textContent === 'qwzxv');
btn('Ignore All').click();
await sleep(100);
expect('then the second recieve in A5', d.querySelector('.spell-word').textContent === 'recieve' && /A5/.test(d.querySelector('.spell-context').textContent));
btn('Change All').click();
await sleep(200);
expect('Change All fixes A5 (' + sh.getValue(4, 0) + ')', sh.getValue(4, 0) === 'receive again');
expect('the dialog closes when done', !document.body.contains(d));
expect('the formula is untouched', /teh/.test(sh.getInput(2, 0)));
app.undo();
expect('undo brings back A5', sh.getValue(4, 0) === 'recieve again');
log('DONE');
