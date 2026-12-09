// Every ribbon tab, in the app: each button runs a command that exists (or opens a menu), every button has a
// name a screen reader can read, and at window widths from wide to narrow the active tab fits: groups fold
// into one button each, from the right, and nothing is cut off. Then a folded group opens its items.
// Prints "ok" or "FAIL" per item and DONE at the end. Works on a fresh workbook.
await table();
const app = OX.app, R = OX.Ribbon;
app.setWorkbook(OX.Workbook.create(1));
await sleep(150);
// a frame, or 40 ms when none comes (macOS sends no frames while the display sleeps)
const raf = () => new Promise(r => { let done = false; const go = () => { if (!done) { done = true; r(); } }; requestAnimationFrame(go); setTimeout(go, 40); });
let fails = 0;
function ok(cond, label, detail) { if (cond) log('ok   ' + label); else { fails++; log('FAIL ' + label + (detail !== undefined ? ' (' + detail + ')' : '')); } }

// ----- commands behind the buttons -----
const missing = [], seen = new Set();
const walk = (it, where) => {
  if (!it || typeof it !== 'object') return;
  if (Array.isArray(it)) { it.forEach(x => walk(x, where)); return; }
  if (typeof it.cmd === 'string' && !it.menu && !it.palette && !it.split) {
    seen.add(it.cmd);
    if (!(OX.CommandRegistry && OX.CommandRegistry.get(it.cmd)) && !OX.Commands.list[it.cmd] && !(OX.BigUI && OX.BigUI.commands && OX.BigUI.commands[it.cmd])) missing.push(where + ': ' + it.cmd);
  }
  for (const k of ['groups', 'items', 'row', 'stack']) if (it[k]) walk(it[k], where + (it.label ? '/' + it.label : ''));
};
const defs = R.defs(app);
defs.forEach(t => walk(t.groups || t.items || [], t.label));
ok(missing.length === 0, 'every ribbon button runs a command that exists (' + seen.size + ' commands)', missing.slice(0, 20).join('; '));

// ----- each tab: buttons named, fits at every width -----
const body = document.getElementById('ribbon');
const tabs = Array.from(document.querySelectorAll('#ribbon-tabs .rtab')).filter(b => !b.classList.contains('file') && b.offsetParent !== null);
ok(tabs.length >= 6, 'the ribbon shows its tabs', tabs.map(b => b.textContent).join(','));
const widths = [1400, 1000, 760, 560];
for (const tb of tabs) {
  tb.click(); await raf();
  const panel = body.querySelector('.rpanel.active');
  if (!panel) { ok(false, tb.textContent + ': the tab shows its panel'); continue; }
  const unnamed = Array.from(panel.querySelectorAll('button')).filter(b => !(b.title || b.getAttribute('aria-label') || b.textContent.trim()));
  ok(unnamed.length === 0, tb.textContent + ': every button has a name', unnamed.length + ' unnamed');
  const bad = [];
  for (const w of widths) {
    body.style.width = w + 'px'; body.style.maxWidth = w + 'px';
    R.fit(); await raf();
    const over = panel.scrollWidth - body.clientWidth;
    const folded = panel.querySelectorAll('.rgroup.collapsed').length;
    if (over > 1) bad.push(w + 'px: ' + over + 'px cut off (' + folded + ' folded)');
  }
  body.style.width = ''; body.style.maxWidth = '';
  R.fit(); await raf();
  ok(bad.length === 0, tb.textContent + ': fits from ' + widths[0] + ' to ' + widths[widths.length - 1] + ' px', bad.join('; '));
}

// ----- a folded group opens its items -----
{
  const home = tabs.find(b => /home/i.test(b.textContent)); home.click(); await raf();
  body.style.width = '560px'; body.style.maxWidth = '560px'; R.fit(); await raf();
  const fold = body.querySelector('.rpanel.active .rgroup.collapsed .rgroup-fold');
  ok(!!fold, 'at 560 px some Home groups fold');
  if (fold) {
    fold.click(); await raf();
    const pop = document.querySelector('.rgroup-pop, [role="dialog"].rfold, .rfold-pop');
    const anyPop = pop || Array.from(document.querySelectorAll('body > *')).find(e => e.getAttribute && e.getAttribute('aria-label') === fold.title);
    ok(!!anyPop && anyPop.querySelectorAll('button, select').length > 0, 'a folded group opens its items', fold.title);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await raf();
    if (R.closeFolded) R.closeFolded();
  }
  body.style.width = ''; body.style.maxWidth = ''; R.fit(); await raf();
}

log(fails ? fails + ' FAILED' : 'all ok');
log('DONE');
