// Layout glitches in the app's chrome, found by measuring what is on screen (not by looking at pictures): the title
// bar, the ribbon's tabs and every tab's panel at window widths from wide to narrow, the formula bar, the sheet
// tabs and the status bar. For each it checks that
//   - controls don't overlap one another and stay inside their group, above the group's name;
//   - labels aren't cut off;
//   - every icon a button names exists and draws at its size (28 px on big buttons, 16 px on small ones);
//   - a row's controls share a centre line; the ribbon is one height on every tab;
//   - the title bar's and formula bar's parts sit on one centre line and don't overlap.
// Prints "ok" or "FAIL" per item and DONE at the end. Works on a fresh workbook. Also runs in headless Chrome on the
// page alone (legacy/tests, see ui-glitches.sh), where `log`, `sleep` and `table` are stand-ins.
await table();
const app = OX.app, R = OX.Ribbon;
app.setWorkbook(OX.Workbook.create(1));
const wb = app.wb, sh = app.sheet;
await sleep(150);
// two frames (layout settled); a timer too, as headless Chrome under virtual time may not paint frames
const raf = () => new Promise(r => { let done = false; const go = () => { if (!done) { done = true; r(); } }; requestAnimationFrame(() => requestAnimationFrame(go)); setTimeout(go, 40); });
let fails = 0;
const ok = (cond, label, detail) => { if (cond) log('ok   ' + label); else { fails++; log('FAIL ' + label + (detail ? ' (' + detail + ')' : '')); } };
const shown = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'; };
const rect = el => el.getBoundingClientRect();
const name = el => (el.getAttribute('aria-label') || el.title || el.textContent || el.className || el.tagName).trim().replace(/\s+/g, ' ').slice(0, 40);
const overlap = (a, b) => Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
const clipped = el => el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 2;

/** Controls of a panel: what a user clicks (a split button's two halves count apart). */
const controls = root => Array.from(root.querySelectorAll('.rbtn, .rdrop, .rselect, .rcheck, .rgroup-fold')).filter(e => shown(e) && !e.closest('.rselect .rselect-drop, .menu'));

function checkPanel(where, panel, bad) {
  const groups = Array.from(panel.children).filter(g => g.classList.contains('rgroup') && shown(g));
  for (const g of groups) {
    const gr = rect(g), lab = g.querySelector(':scope > .rgroup-label');
    const labTop = lab && shown(lab) ? rect(lab).top : gr.bottom;
    const cs = controls(g);
    for (const c of cs) {
      const r = rect(c);
      if (r.left < gr.left - 1 || r.right > gr.right + 1) bad.push(where + ': "' + name(c) + '" sticks out of its group ' + (lab ? lab.textContent : ''));
      if (r.bottom > labTop + 1) bad.push(where + ': "' + name(c) + '" runs into the group name ' + (lab ? lab.textContent : '') + ' by ' + Math.round(r.bottom - labTop) + ' px');
    }
    // controls of a group don't cover one another (a split button's halves touch, never overlap)
    for (let i = 0; i < cs.length; i++) for (let j = i + 1; j < cs.length; j++) {
      if (cs[i].contains(cs[j]) || cs[j].contains(cs[i])) continue;
      const o = overlap(rect(cs[i]), rect(cs[j]));
      if (o > 4) bad.push(where + ': "' + name(cs[i]) + '" and "' + name(cs[j]) + '" overlap (' + Math.round(o) + ' px²)');
    }
    for (const l of g.querySelectorAll('.rlabel, .rgroup-label')) if (shown(l) && clipped(l)) bad.push(where + ': the label "' + l.textContent + '" is cut off');
    // icons: present, and drawn at the size of their button
    for (const ic of g.querySelectorAll('.ricon')) {
      if (!shown(ic.closest('.rbtn') || ic)) continue;
      const btn = ic.closest('.rbtn');
      if (!ic.firstElementChild && !ic.textContent.trim()) { bad.push(where + ': "' + name(btn) + '" names an icon that doesn\'t exist'); continue; }
      const svg = ic.querySelector('svg');
      if (!svg || ic.closest('.rgroup-fold')) continue;
      const big = btn.classList.contains('big') && !g.classList.contains('compact');
      const want = big ? 28 : 16, s = rect(svg);
      if (Math.abs(s.width - want) > 1 || Math.abs(s.height - want) > 1) bad.push(where + ': the icon of "' + name(btn) + '" is ' + Math.round(s.width) + '×' + Math.round(s.height) + ', not ' + want);
    }
    // buttons with a label laid loose in one row (not big, not stacked) make a long strip: Excel stacks them
    if (!g.classList.contains('compact')) {
      const loose = Array.from(g.querySelectorAll(':scope > .rgroup-items > .rbtn-wrap:not(.big)')).filter(w => shown(w) && w.querySelector('.rlabel'));
      if (loose.length >= 3) bad.push(where + ': ' + loose.length + ' labelled buttons in one loose row in ' + (lab ? lab.textContent : '') + ' (stack them)');
    }
    // every button can be named (a drawn arrow or icon has no text of its own)
    for (const b of g.querySelectorAll('button')) if (shown(b) && !(b.title || b.getAttribute('aria-label') || b.textContent.trim())) bad.push(where + ': a button in ' + (lab ? lab.textContent : '') + ' has no name');
    // a row's controls share a centre line
    for (const row of g.querySelectorAll('.rrow')) {
      const mids = controls(row).filter(c => !c.classList.contains('rdrop')).map(c => { const r = rect(c); return (r.top + r.bottom) / 2; });
      if (mids.length > 1 && Math.max(...mids) - Math.min(...mids) > 3) bad.push(where + ': a row in ' + (lab ? lab.textContent : '') + ' is off its centre line by ' + Math.round(Math.max(...mids) - Math.min(...mids)) + ' px');
    }
  }
  // groups don't overlap one another
  for (let i = 0; i + 1 < groups.length; i++) if (rect(groups[i]).right > rect(groups[i + 1]).left + 1) bad.push(where + ': groups ' + i + ' and ' + (i + 1) + ' overlap');
}

// ----- the ribbon: every tab at every width -----
const body = document.getElementById('ribbon');
// every tab: File, the usual ones, and the contextual ones (Table Design, PivotTable, Chart, Shape) shown for
// the check as if their object were selected
const ctxTabs = Array.from(document.querySelectorAll('#ribbon-tabs .rtab.contextual'));
ctxTabs.forEach(b => { b.hidden = false; });
const tabs = Array.from(document.querySelectorAll('#ribbon-tabs .rtab')).filter(b => shown(b));
const heights = new Set();
const widths = [1700, 1290, 1000, 760];
for (const tb of tabs) {
  tb.click(); await raf();
  const bad = [];
  for (const w of widths) {
    body.style.width = w + 'px'; body.style.maxWidth = w + 'px';
    R.fit(); await raf();
    const panel = body.querySelector('.rpanel.active');
    if (!panel) continue;
    heights.add(Math.round(rect(panel).height));
    checkPanel(tb.textContent.trim() + ' @' + w, panel, bad);
  }
  body.style.width = ''; body.style.maxWidth = ''; R.fit(); await raf();
  ok(!bad.length, tb.textContent.trim() + ': no overlaps, cut labels, missing or mis-sized icons, rows off line', [...new Set(bad)].slice(0, 8).join('; '));
}
ctxTabs.forEach(b => { b.hidden = true; });
ok(heights.size === 1, 'the ribbon is one height on every tab and width', [...heights].join(', '));
{
  const vis = tabs.filter(shown), ts = vis.map(rect), bad = [];
  for (let i = 0; i + 1 < ts.length; i++) if (ts[i].right > ts[i + 1].left + 1) bad.push(name(vis[i]) + ' ' + Math.round(ts[i].left) + '-' + Math.round(ts[i].right) + ' / ' + name(vis[i + 1]) + ' ' + Math.round(ts[i + 1].left));
  const mids = ts.map(r => (r.top + r.bottom) / 2);
  ok(!bad.length && Math.max(...mids) - Math.min(...mids) <= 1, 'the ribbon\'s tabs sit in one line without overlapping', bad.join(', '));
}

// ----- a bar's parts: on one centre line, not overlapping, text not cut -----
function checkBar(label, bar, parts, tol) {
  const bad = [], els = parts.map(s => typeof s === 'string' ? bar.querySelector(s) : s).filter(e => e && shown(e));
  const br = rect(bar), mid = (br.top + br.bottom) / 2;
  for (const e of els) {
    const r = rect(e), m = (r.top + r.bottom) / 2;
    if (Math.abs(m - mid) > tol) bad.push('"' + name(e) + '" is ' + Math.round(m - mid) + ' px off the centre line');
    if (r.top < br.top - 1 || r.bottom > br.bottom + 1) bad.push('"' + name(e) + '" sticks out of the bar');
    if (e.matches('span, div') && clipped(e) && getComputedStyle(e).textOverflow !== 'ellipsis') bad.push('"' + name(e) + '" is cut off');
    // an icon inside is centred in its button
    const svg = e.matches('button') && e.querySelector(':scope > svg');
    if (svg) { const s = rect(svg); if (Math.abs((s.top + s.bottom) / 2 - m) > 1.5 || Math.abs((s.left + s.right) / 2 - (r.left + r.right) / 2) > 1.5) bad.push('the icon of "' + name(e) + '" is off centre'); }
  }
  for (let i = 0; i < els.length; i++) for (let j = i + 1; j < els.length; j++) {
    if (els[i].contains(els[j]) || els[j].contains(els[i])) continue;
    if (overlap(rect(els[i]), rect(els[j])) > 4) bad.push('"' + name(els[i]) + '" and "' + name(els[j]) + '" overlap');
  }
  ok(!bad.length, label, bad.slice(0, 8).join('; '));
}
const tb = document.getElementById('titlebar');
checkBar('the title bar: logo, quick access, title, search and status in line', tb,
  ['.brand svg', '.brand span', ...Array.from(tb.querySelectorAll('#quick-access > *')), '#doc-title', '#cmd-search', '#save-status'], 2);
const fb = document.getElementById('formula-bar');
checkBar('the formula bar: Name Box, its arrow, ✕ ✓ fx and the expand button in line', fb,
  ['#namebox', '#namebox-drop', '#fx-cancel', '#fx-enter', '#fx-insert', '#formula-expand'], 3);
checkBar('the sheet tabs and the new-sheet button in line', document.querySelector('.sheet-bar'),
  [...document.querySelectorAll('.sheet-tab'), '#add-sheet'], 2);
checkBar('the status bar in line', document.getElementById('statusbar'),
  Array.from(document.getElementById('statusbar').children), 3);


// ----- menus: inside the window, labels whole and lined up, shortcuts in one column -----
const inWindow = (r) => r.left >= -1 && r.top >= -1 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1;
const closeMenus = async () => { if (OX.Menu && OX.Menu.closeFrom) OX.Menu.closeFrom(0); document.querySelectorAll('.menu').forEach(m => m.remove()); await raf(); };
function checkMenu(where, menu, bad) {
  const mr = rect(menu);
  if (!inWindow(mr)) bad.push(where + ': the menu leaves the window');
  const items = Array.from(menu.querySelectorAll(':scope > .menu-item, :scope .menu-item')).filter(shown);
  const lefts = [], rights = [];
  for (const it of items) {
    const l = it.querySelector('.mi-label'), sc = it.querySelector('.mi-shortcut');
    if (l && shown(l)) { if (clipped(l)) bad.push(where + ': "' + l.textContent + '" is cut off'); lefts.push(Math.round(rect(l).left)); }
    if (sc && sc.textContent.trim() && shown(sc)) rights.push(Math.round(rect(sc).right));
    const ir = rect(it);
    if (ir.right > mr.right + 1 || ir.left < mr.left - 1) bad.push(where + ': "' + name(it) + '" sticks out of the menu');
  }
  if (lefts.length > 1 && Math.max(...lefts) - Math.min(...lefts) > 1) bad.push(where + ': its labels start at ' + Math.min(...lefts) + '..' + Math.max(...lefts));
  if (rights.length > 1 && Math.max(...rights) - Math.min(...rights) > 1) bad.push(where + ': its shortcuts end at ' + Math.min(...rights) + '..' + Math.max(...rights));
  for (const el of menu.querySelectorAll(':scope > *')) if (shown(el) && (rect(el).right > mr.right + 1)) bad.push(where + ': "' + name(el) + '" is wider than the menu');
}
{
  const bad = []; let n = 0;
  for (const tb of Array.from(document.querySelectorAll('#ribbon-tabs .rtab')).filter(b => shown(b) && !b.classList.contains('file'))) {
    tb.click(); await raf(); R.fit(); await raf();
    const panel = body.querySelector('.rpanel.active');
    const openers = Array.from(panel.querySelectorAll('.rbtn.has-menu, .rdrop')).filter(shown);
    for (const b of openers) {
      await closeMenus();
      b.click(); await raf();
      const menu = Array.from(document.querySelectorAll('.menu')).filter(shown).pop();
      if (!menu) continue;
      n++;
      checkMenu(tb.textContent.trim() + ' › ' + name(b), menu, bad);
    }
    await closeMenus();
  }
  ok(!bad.length && n > 20, 'ribbon menus (' + n + '): inside the window, labels whole, shortcuts lined up', [...new Set(bad)].slice(0, 8).join('; '));
}
// the right-click menus: a cell, a sheet tab
{
  document.querySelector('#ribbon-tabs .rtab:not(.file)').click(); await raf();
  const bad = [];
  wb.tx('Typing', () => [['Name', 'Qty'], ['a', '1']].forEach((row, r) => row.forEach((t, c) => wb.setInput(sh, r, c, t))));
  app.grid.select(0, 0); app.grid.select(1, 1, true);
  const sc = app.grid.scroller, gr = rect(sc);
  for (const [where, el, x, y] of [['the cell menu', sc, gr.left + 120, gr.top + 60], ['the cell menu near the window\'s corner', sc, gr.right - 20, gr.bottom - 20], ['the sheet tab menu', document.querySelector('.sheet-tab'), 0, 0]]) {
    await closeMenus();
    const r = rect(el);
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x || r.left + 10, clientY: y || r.top + 5 }));
    await raf();
    const menu = Array.from(document.querySelectorAll('.menu')).filter(shown).pop();
    if (!menu) { bad.push(where + ' didn\'t open'); continue; }
    checkMenu(where, menu, bad);
  }
  await closeMenus();
  ok(!bad.length, 'right-click menus: inside the window, labels whole, shortcuts lined up', bad.slice(0, 8).join('; '));
}

// ----- dialogs and panes: parts don't overlap or stick out, text whole, buttons in line -----
function checkBox(where, root, bad) {
  const rr = rect(root);
  if (!inWindow(rr)) bad.push(where + ': it leaves the window');
  const scroller = root.querySelector('.dialog-body, .panel-body') || root;
  if (scroller.scrollWidth > scroller.clientWidth + 1) bad.push(where + ': it scrolls sideways (' + (scroller.scrollWidth - scroller.clientWidth) + ' px)');
  const leaves = Array.from(root.querySelectorAll('input:not([type=hidden]), select, textarea, button, .field-label, label, .tab-btn, h3, h4'))
    .filter(e => shown(e) && !(e.matches('label') && e.querySelector('input, select, textarea')));
  for (const e of leaves) {
    const r = rect(e);
    if (r.left < rr.left - 1 || r.right > rr.right + 1) bad.push(where + ': "' + name(e) + '" sticks out');
    if (e.matches('button, .field-label, label, .tab-btn, h3, h4') && !e.querySelector('svg') && getComputedStyle(e).textOverflow !== 'ellipsis' && e.scrollWidth > e.clientWidth + 1) bad.push(where + ': "' + name(e) + '" is cut off');
  }
  for (let i = 0; i < leaves.length; i++) for (let j = i + 1; j < leaves.length; j++) {
    const a = leaves[i], b = leaves[j];
    if (a.contains(b) || b.contains(a)) continue;
    const ra = rect(a), rb = rect(b);
    // a field scrolled out of a list's view isn't on screen
    if (!inWindow(ra) || !inWindow(rb)) continue;
    if (overlap(ra, rb) > 6) bad.push(where + ': "' + name(a) + '" and "' + name(b) + '" overlap');
  }
  const foot = root.querySelector('.dialog-foot, .dialog-buttons');
  if (foot) {
    const mids = Array.from(foot.querySelectorAll('button')).filter(shown).map(b => { const r = rect(b); return (r.top + r.bottom) / 2; });
    if (mids.length > 1 && Math.max(...mids) - Math.min(...mids) > 2) bad.push(where + ': its buttons are off one line');
  }
}
const closeDialogs = async () => {
  document.querySelectorAll('.cmd-palette').forEach(p => p.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  for (const d of Array.from(document.querySelectorAll('.dialog'))) { const x = d.querySelector('.dialog-x'); if (x) x.click(); }
  await raf();
  document.querySelectorAll('.dialog-backdrop').forEach(b => b.remove());
};
{
  // every command whose name ends in "…" opens a dialog; those reaching the file system or the network are left out
  const skip = /open|save|import|export|print|recent|picture|image|load|install|browse|file|plugin|script|share|template|font size/i;
  const cmds = OX.CommandRegistry.all().filter(c => /…$/.test(c.label || '') && !skip.test(c.id + ' ' + c.label) && typeof c.run === 'function');
  const bad = [], seen = [];
  for (const c of cmds) {
    await closeDialogs(); await closeMenus();
    app.grid.select(0, 0); app.grid.select(1, 1, true);
    try { app.cmd(c.id); } catch (e) { continue; }
    await raf(); await sleep(30);
    const d = Array.from(document.querySelectorAll('.dialog')).filter(shown).pop();
    if (!d) continue;
    seen.push(c.label);
    const tabsIn = Array.from(d.querySelectorAll('.tab-btn')).filter(shown);
    if (tabsIn.length) for (const t of tabsIn) { t.click(); await raf(); checkBox(c.label + ' › ' + t.textContent.trim(), d, bad); }
    else checkBox(c.label, d, bad);
  }
  await closeDialogs();
  ok(!bad.length && seen.length >= 15, 'dialogs (' + seen.length + ' of ' + cmds.length + ' "…" commands opened one): nothing overlaps, sticks out, scrolls sideways or is cut off', [...new Set(bad)].slice(0, 10).join('; '));
}
{
  const bad = [], seen = [];
  const host = document.getElementById('side-panel');
  const panes = [['showComments'], ['compatNotes'], ['pluginManager'], ['watchWindow']];
  if (OX.PivotUI) panes.push([() => OX.PivotUI.create(app, 'A1:B2', { sheet: app.sheet, r: 0, c: 5 }, { rows: ['Name'], values: [{ field: 'Qty', agg: 'sum' }] }, { openPanel: true }), 'PivotTable Fields']);
  for (const [what, label] of panes) {
    if (OX.Panels.close) OX.Panels.close();
    await raf();
    try { if (typeof what === 'function') what(); else if (OX.CommandRegistry.get(what)) app.cmd(what); else continue; } catch (e) { bad.push((label || what) + ' failed: ' + e.message); continue; }
    await raf(); await sleep(30);
    if (!host || !shown(host)) continue;
    seen.push(label || what);
    checkBox('the ' + (label || what) + ' pane', host, bad);
  }
  if (OX.Panels.close) OX.Panels.close();
  ok(!bad.length && seen.length >= 3, 'side panes (' + seen.join(', ') + '): nothing overlaps, sticks out, scrolls sideways or is cut off', [...new Set(bad)].slice(0, 8).join('; '));
}

log(fails ? fails + ' FAILED' : 'all ok');
log('DONE');
