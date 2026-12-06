// Replace All in a data table through the Find and Replace dialog.
const sh = await table();
log('table: ' + sh.info.rows + ' rows');
const before = (await sh.t.getRows(0, 3, 0, 5)).values;
log('rows 1-3 before: ' + JSON.stringify(before));
OX.BigUI.find(OX.app, true);
await sleep(100);
const box = Array.from(document.querySelectorAll('.dialog')).pop();
if (!/Find and Replace/.test(box.textContent)) throw new Error('no Find and Replace dialog');
const inputs = box.querySelectorAll('input[type=text]');
inputs[0].value = 'alpha'; inputs[1].value = 'ALPHA-1';
const btn = Array.from(box.querySelectorAll('button')).find(b => b.textContent === 'Replace All');
if (!btn || btn.style.display === 'none') throw new Error('Replace All button not shown');
const t0 = performance.now();
btn.click();
const st = box.querySelector('.status-line');
for (let i = 0; i < 6000 && !/All done|cancel|failed/i.test(st.textContent); i++) await sleep(50);
log('status: ' + st.textContent + ' (' + ((performance.now() - t0) / 1000).toFixed(2) + ' s)');
const after = (await sh.t.getRows(0, 3, 0, 5)).values;
log('rows 1-3 after: ' + JSON.stringify(after));
for (let r = 0; r < 3; r++) {
  const want = String(before[r][2]).toLowerCase() === 'alpha' ? 'ALPHA-1' : before[r][2];
  if (after[r][2] !== want) throw new Error('row ' + (r + 1) + ' column C is ' + after[r][2] + ', expected ' + want);
}
// a whole-cell replacement to a number is read back as typed
inputs[0].value = 'ALPHA-1'; inputs[1].value = '1,234';
box.querySelectorAll('input[type=checkbox]')[1].checked = true;
st.textContent = '';
btn.click();
for (let i = 0; i < 6000 && !/All done|cancel|failed/i.test(st.textContent); i++) await sleep(50);
log('status: ' + st.textContent);
const g = (await sh.t.getRows(0, 3, 0, 5)).values;
log('rows 1-3 now: ' + JSON.stringify(g));
const fresh = await sh.t.find('ALPHA-1', {});
if (fresh) throw new Error('ALPHA-1 still found at ' + JSON.stringify(fresh));
log('DONE');
