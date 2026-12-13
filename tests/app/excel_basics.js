// Excel basics, driven in the app with the mouse and keyboard handlers the user's input reaches: selection
// (click, drag, Shift, Ctrl, headers), editing (typing replaces, F2, double-click), fill handle, drag to move,
// context menus on cells, headers and sheet tabs, sheet tabs (rename, add, reorder), the Name Box and fx
// button, the status bar (Sum, Average, Count and its menu), zoom, freeze panes, resizing and autofit, undo and
// redo, and how menus and the ribbon answer the keyboard. Prints "ok" or "FAIL" per item and DONE at the end.
// Works on a fresh workbook (the test file's data table is left alone).
// Usage: KANAKKU_APP=$PWD/target/release/desktop bash tests/app/run_app_check.sh <csv> tests/app/excel_basics.js 240
await table();
const app = OX.app, g = app.grid;
app.setWorkbook(OX.Workbook.create(2));
await sleep(150);
// a frame, or 40 ms when none comes (macOS sends no frames while the display sleeps)
const raf = () => new Promise(r => { let done = false; const go = () => { if (!done) { done = true; r(); } }; requestAnimationFrame(go); setTimeout(go, 40); });
let fails = 0;
function ok(cond, label, detail) { if (cond) log('ok   ' + label); else { fails++; log('FAIL ' + label + (detail !== undefined ? ' (' + detail + ')' : '')); } }
async function probe(label, fn) { try { await fn(); } catch (e) { fails++; log('FAIL ' + label + ': ' + (e && e.message || e)); } }
const A = (r, c) => OX.colToName(c) + (r + 1);
const rangeStr = () => app.sel.ranges.map(r => A(r.r1, r.c1) + ':' + A(r.r2, r.c2)).join(',');
const sh = () => app.sheet;
const point = (r, c) => { const b = g.scroller.getBoundingClientRect(); const rc = g.cellRectScreen(r, c, r, c); return { x: b.left + rc.x + rc.w / 2, y: b.top + rc.y + rc.h / 2 }; };
const colHdr = (c) => { const b = g.scroller.getBoundingClientRect(); return { x: b.left + g.screenX(c) + g.colAxis.sizeOf(c) / 2, y: b.top + g.headerH / 2 }; };
const rowHdr = (r) => { const b = g.scroller.getBoundingClientRect(); return { x: b.left + g.rowHeaderW / 2, y: b.top + g.screenY(r) + g.rowAxis.sizeOf(r) / 2 }; };
function mouse(target, type, p, opts) {
  const o = Object.assign({ clientX: p.x, clientY: p.y, button: 0, buttons: type === 'mouseup' || type === 'click' ? 0 : 1, bubbles: true, cancelable: true }, opts || {});
  if (type === 'contextmenu') { o.button = 2; o.buttons = 0; }
  return target.dispatchEvent(new MouseEvent(type, o));
}
const click = (p, opts) => { mouse(g.scroller, 'mousedown', p, opts); mouse(window, 'mouseup', p, opts); };
const key = (k, opts, target) => (target || app.keysink).dispatchEvent(new KeyboardEvent('keydown', Object.assign({ key: k, code: k.length === 1 ? 'Key' + k.toUpperCase() : k, bubbles: true, cancelable: true }, opts || {})));
const typeChars = (s) => { app.keysink.value = ' ' + s; app.keysink.dispatchEvent(new InputEvent('input', { bubbles: true, data: s })); };
const menuLabels = () => Array.from(document.querySelectorAll('.menu .menu-item .mi-label')).map(x => x.textContent);
const closeMenus = () => OX.Menu.closeAll();
function put(r, c, v) { app.wb.tx('t', () => app.wb.setInput(sh(), r, c, String(v))); }

// ---------------- selection ----------------
await probe('selection', async () => {
  for (let r = 0; r < 6; r++) for (let c = 0; c < 4; c++) put(r, c, r * 10 + c);
  await raf();
  click(point(2, 2));
  ok(rangeStr() === 'C3:C3' && app.sel.active.r === 2 && app.sel.active.c === 2, 'click selects the cell', rangeStr());
  mouse(g.scroller, 'mousedown', point(2, 2)); mouse(window, 'mousemove', point(5, 4)); mouse(window, 'mouseup', point(5, 4));
  ok(rangeStr() === 'C3:E6' && app.sel.active.r === 2 && app.sel.active.c === 2, 'drag selects a range, the active cell stays where it started', rangeStr());
  click(point(7, 6), { shiftKey: true });
  ok(rangeStr() === 'C3:G8', 'Shift+click extends from the anchor', rangeStr());
  click(point(9, 1), { ctrlKey: true, metaKey: OX.isMac });
  ok(app.sel.ranges.length === 2 && rangeStr().endsWith('B10:B10') && app.sel.active.r === 9, 'Ctrl+click adds an area and makes it active', rangeStr());
  mouse(g.scroller, 'mousedown', colHdr(3)); mouse(window, 'mouseup', colHdr(3));
  ok(app.sel.ranges.length === 1 && app.sel.ranges[0].c1 === 3 && app.sel.ranges[0].c2 === 3 && app.sel.ranges[0].r1 === 0 && app.sel.ranges[0].r2 === OX.ROWS() - 1, 'column header click selects the column', rangeStr());
  mouse(g.scroller, 'mousedown', colHdr(5), { shiftKey: true }); mouse(window, 'mouseup', colHdr(5));
  ok(app.sel.ranges.length === 1 && app.sel.ranges[0].c1 === 3 && app.sel.ranges[0].c2 === 5, 'Shift+click on a column header extends the columns', rangeStr());
  mouse(g.scroller, 'mousedown', colHdr(1)); mouse(window, 'mousemove', colHdr(2)); mouse(window, 'mouseup', colHdr(2));
  ok(app.sel.ranges.length === 1 && app.sel.ranges[0].c1 === 1 && app.sel.ranges[0].c2 === 2, 'dragging across column headers selects the columns', rangeStr());
  mouse(g.scroller, 'mousedown', rowHdr(4)); mouse(window, 'mouseup', rowHdr(4));
  ok(app.sel.ranges.length === 1 && app.sel.ranges[0].r1 === 4 && app.sel.ranges[0].r2 === 4 && app.sel.ranges[0].c1 === 0, 'row header click selects the row', rangeStr());
  mouse(g.scroller, 'mousedown', rowHdr(7), { ctrlKey: true, metaKey: OX.isMac }); mouse(window, 'mouseup', rowHdr(7));
  ok(app.sel.ranges.length === 2, 'Ctrl+click on a row header adds the row', rangeStr());
  click(point(0, 0));
  key('ArrowRight', { shiftKey: true }); key('ArrowDown', { shiftKey: true });
  ok(rangeStr() === 'A1:B2', 'Shift+arrows extend the selection', rangeStr());
  key('a', { ctrlKey: !OX.isMac, metaKey: OX.isMac });
  ok(app.sel.ranges[0].r2 >= 5 && app.sel.ranges[0].c2 >= 3, 'Ctrl+A selects the data region (or the sheet)', rangeStr());
  click(point(0, 0));
});

// ---------------- editing ----------------
await probe('editing', async () => {
  click(point(1, 1));
  typeChars('7');
  ok(app.editor.active, 'typing starts editing');
  key('Enter', {}, document.activeElement);
  await raf();
  ok(sh().getInput(1, 1) === '7' || sh().getValue(1, 1) === 7, 'typing replaces the cell and Enter commits', sh().getInput(1, 1));
  ok(app.sel.active.r === 2 && app.sel.active.c === 1, 'Enter moves down', A(app.sel.active.r, app.sel.active.c));
  click(point(1, 1));
  key('F2');
  ok(app.editor.active, 'F2 edits the cell');
  const ed = document.activeElement;
  ok(ed && (ed.value === '7' || ed.textContent === '7'), 'F2 keeps the content', ed && (ed.value || ed.textContent));
  key('Escape', {}, document.activeElement);
  ok(!app.editor.active && (sh().getInput(1, 1) === '7'), 'Escape cancels');
  mouse(g.scroller, 'dblclick', point(1, 1));
  ok(app.editor.active, 'double-click edits the cell');
  key('Escape', {}, document.activeElement);
  click(point(3, 3));
  key('Delete');
  ok(sh().getValue(3, 3) === null, 'Delete clears the cell');
  key('z', { ctrlKey: !OX.isMac, metaKey: OX.isMac });
  ok(sh().getValue(3, 3) === 33, 'Ctrl+Z undoes', sh().getValue(3, 3));
  key('y', { ctrlKey: !OX.isMac, metaKey: OX.isMac });
  ok(sh().getValue(3, 3) === null, 'Ctrl+Y redoes', sh().getValue(3, 3));
  key('z', { ctrlKey: !OX.isMac, metaKey: OX.isMac });
  ok(OX.Ribbon.undoBtn && !OX.Ribbon.undoBtn.disabled, 'the Undo button is enabled after an edit');
  key('Tab'); key('Tab'); key('Enter');
  ok(app.sel.active.r === 4 && app.sel.active.c === 3, 'Tab, Tab, Enter returns to the column where Tab started (as Excel does)', A(app.sel.active.r, app.sel.active.c));
});

// ---------------- fill handle and moving ----------------
await probe('fill and move', async () => {
  put(10, 0, '1'); put(11, 0, '2');
  app.grid.selectRect({ r1: 10, c1: 0, r2: 11, c2: 0 }); await raf(); g.render();
  const fh = g.fillHandleRect;
  ok(!!fh, 'the fill handle is drawn');
  if (fh) {
    const b = g.scroller.getBoundingClientRect();
    const p = { x: b.left + fh.x + fh.w / 2, y: b.top + fh.y + fh.h / 2 };
    mouse(g.scroller, 'mousedown', p);
    const q = point(15, 0);
    mouse(window, 'mousemove', q); mouse(window, 'mouseup', q);
    ok(sh().getValue(15, 0) === 6, 'dragging the fill handle continues the series', sh().getValue(15, 0));
  }
  app.grid.selectRect({ r1: 0, c1: 0, r2: 1, c2: 1 }); await raf();
  const rc = g.cellRectScreen(0, 0, 1, 1), b = g.scroller.getBoundingClientRect();
  const edge = { x: b.left + rc.x + rc.w / 2, y: b.top + rc.y + rc.h - 1 };
  ok(g.onSelectionEdge(edge.x - b.left, edge.y - b.top), 'the selection border is a drag handle');
  const before = sh().getValue(0, 0);
  const grab = g.hit(edge.x - b.left, edge.y - b.top);   // the block moves by as many cells as the pointer does
  mouse(g.scroller, 'mousedown', edge);
  const dst = point(20, 5);
  mouse(window, 'mousemove', { x: dst.x, y: dst.y }); mouse(window, 'mouseup', dst);
  const tr = 20 - grab.r, tc = 5 - grab.c;
  ok(sh().getValue(0, 0) === null && sh().getValue(tr, tc) === before, 'dragging the border moves the cells', A(tr, tc) + '=' + sh().getValue(tr, tc));
  key('z', { ctrlKey: !OX.isMac, metaKey: OX.isMac });
  ok(sh().getValue(0, 0) === before, 'the move undoes in one step');
  // moving onto cells that hold data asks first; Cancel leaves both where they were
  put(tr, tc, 'keep');
  app.grid.selectRect({ r1: 0, c1: 0, r2: 1, c2: 1 }); await raf();
  mouse(g.scroller, 'mousedown', edge);
  mouse(window, 'mousemove', { x: dst.x, y: dst.y }); mouse(window, 'mouseup', dst);
  await sleep(20);
  const ask = document.querySelector('.dialog');
  ok(ask && /already data here/.test(ask.textContent), 'moving onto data asks "There\'s already data here…"', ask && ask.textContent.slice(0, 80));
  if (ask) { const cancel = Array.from(ask.querySelectorAll('.btn')).find(x => !x.classList.contains('primary')); if (cancel) cancel.click(); }
  await sleep(20);
  ok(sh().getValue(0, 0) === before && sh().getValue(tr, tc) === 'keep', 'Cancel leaves the cells where they were', A(tr, tc) + '=' + sh().getValue(tr, tc));
  put(tr, tc, '');
});

// ---------------- context menus ----------------
await probe('context menus', async () => {
  click(point(2, 2));
  mouse(g.scroller, 'contextmenu', point(2, 2)); await sleep(30);
  let L = menuLabels();
  for (const want of ['Cut', 'Copy', 'Paste', 'Insert…', 'Delete…', 'Clear Contents', 'Format Cells…'])
    ok(L.some(l => l === want || l.startsWith(want.replace('…', ''))), 'cell menu has ' + want, L.join('|'));
  closeMenus();
  mouse(g.scroller, 'mousedown', colHdr(2), { button: 2 }); mouse(g.scroller, 'contextmenu', colHdr(2)); await sleep(30);
  L = menuLabels();
  ok(app.sel.ranges[0].r2 === OX.ROWS() - 1 && app.sel.ranges[0].c1 === 2, 'right-click on a column header selects the column', rangeStr());
  for (const want of ['Insert', 'Delete', 'Column Width…', 'Hide', 'Unhide'])
    ok(L.some(l => l.startsWith(want.replace('…', ''))), 'column header menu has ' + want, L.join('|'));
  closeMenus();
  mouse(g.scroller, 'mousedown', rowHdr(3), { button: 2 }); mouse(g.scroller, 'contextmenu', rowHdr(3)); await sleep(30);
  L = menuLabels();
  for (const want of ['Insert', 'Delete', 'Row Height…', 'Hide', 'Unhide'])
    ok(L.some(l => l.startsWith(want.replace('…', ''))), 'row header menu has ' + want, L.join('|'));
  closeMenus();
  const tab = document.querySelector('.sheet-tab.active');
  tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 500, button: 2 })); await sleep(30);
  L = menuLabels();
  for (const want of ['Insert', 'Delete', 'Rename', 'Move or Copy…', 'Tab Color', 'Hide', 'Unhide', 'Select All Sheets'])
    ok(L.some(l => l.startsWith(want.replace('…', ''))), 'sheet tab menu has ' + want, L.join('|'));
  closeMenus();
});

// ---------------- menus and keyboard ----------------
await probe('menus', async () => {
  const m = OX.Menu.open([{ label: 'One', action: () => {} }, { label: 'Two', action: () => {} }, { label: 'Three', disabled: true }, { label: 'Four', action: () => {} }], 100, 100);
  await sleep(10);
  m.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  ok(m.querySelector('.menu-item.hover .mi-label') && m.querySelector('.menu-item.hover .mi-label').textContent === 'One', 'ArrowDown in a fresh menu highlights the first item');
  m.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
  ok(m.querySelector('.menu-item.hover .mi-label') && m.querySelector('.menu-item.hover .mi-label').textContent === 'Four', 'End highlights the last item');
  m.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
  ok(m.querySelector('.menu-item.hover .mi-label') && m.querySelector('.menu-item.hover .mi-label').textContent === 'One', 'Home highlights the first item');
  m.dispatchEvent(new KeyboardEvent('keydown', { key: 't', bubbles: true }));
  ok(m.querySelector('.menu-item.hover .mi-label') && m.querySelector('.menu-item.hover .mi-label').textContent === 'Two', 'typing a letter jumps to the item starting with it (skipping disabled ones)');
  closeMenus();
  // a dropdown button clicked again while its menu is open closes the menu (as Excel's do)
  const dd = Array.from(document.querySelectorAll('.rpanel.active .rbtn.has-menu')).find(b => b.offsetParent);
  if (dd) {
    dd.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); dd.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); await sleep(20);
    ok(!!document.querySelector('.menu'), 'a ribbon dropdown opens its menu');
    dd.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); dd.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); await sleep(20);
    ok(!document.querySelector('.menu'), 'clicking the dropdown again closes it');
    closeMenus();
  } else ok(false, 'a ribbon dropdown button is visible on the active tab');
  // the same for the Font Size box's arrow (a different kind of control: Ribbon.select)
  const sz = OX.Ribbon.selects && OX.Ribbon.selects.size;
  const arrow = sz && sz.parentElement.querySelector('.rselect-drop');
  if (arrow) {
    const press = () => { arrow.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); arrow.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })); };
    press(); await sleep(20);
    ok(!!document.querySelector('.menu'), 'the Font Size arrow opens its list');
    press(); await sleep(20);
    ok(!document.querySelector('.menu'), 'clicking the Font Size arrow again closes the list');
    press(); await sleep(20);
    ok(!!document.querySelector('.menu'), 'and a third click opens it again');
    closeMenus();
  } else ok(false, 'the Font Size box is on the Home tab', Object.keys(OX.Ribbon.selects || {}).join(','));
});

// ---------------- ribbon ----------------
await probe('ribbon', async () => {
  const home = Array.from(document.querySelectorAll('.rtab')).find(b => b.dataset.tab === 'home'); home.click(); await raf();
  const groups = Array.from(document.querySelectorAll('.rpanel.active .rgroup-label')).map(x => x.textContent);
  const want = ['Clipboard', 'Font', 'Alignment', 'Number', 'Styles', 'Cells', 'Editing'];
  ok(want.every((w, i) => groups.indexOf(w) >= 0 && (i === 0 || groups.indexOf(w) > groups.indexOf(want[i - 1]))), 'Home has Excel\'s groups in Excel\'s order', groups.join('|'));
  click(point(0, 0));
  app.cmd('bold'); OX.Ribbon.refresh(app);
  const boldBtn = Array.from(document.querySelectorAll('.rpanel.active .rbtn')).find(b => /^Bold/.test(b.title));
  ok(boldBtn && boldBtn.classList.contains('on'), 'the Bold button shows the active cell is bold');
  ok(boldBtn && boldBtn.getAttribute('aria-pressed') === 'true', 'toggle buttons say pressed to assistive tech (aria-pressed)');
  app.cmd('bold');
  const titles = Array.from(document.querySelectorAll('.rpanel.active .rbtn')).map(b => b.title);
  for (const t of ['Bold', 'Italic', 'Underline', 'Cut', 'Copy', 'Increase Font Size', 'Decrease Font Size'])
    ok(titles.some(x => x.startsWith(t) && /\(.+\)/.test(x)), 'tooltip of ' + t + ' shows its shortcut', titles.filter(x => x.startsWith(t)).join('|'));
  // collapse and expand
  const was = document.body.classList.contains('ribbon-collapsed');
  key('F1', { ctrlKey: true });
  ok(document.body.classList.contains('ribbon-collapsed') !== was, 'Ctrl+F1 collapses the ribbon');
  key('F1', { ctrlKey: true });
  ok(document.body.classList.contains('ribbon-collapsed') === was, 'Ctrl+F1 again expands it');
  home.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  const dbl = document.body.classList.contains('ribbon-collapsed');
  ok(dbl !== was, 'double-clicking a tab collapses the ribbon');
  if (dbl !== was) {
    const ins = Array.from(document.querySelectorAll('.rtab')).find(b => b.dataset.tab === 'insert'); ins.click(); await raf();
    const panel = document.querySelector('.rpanel.active');
    ok(panel && panel.offsetHeight > 0, 'clicking a tab while collapsed shows its commands');
    home.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  }
  if (document.body.classList.contains('ribbon-collapsed') !== was) app.cmd('toggleRibbon');
  home.click();
  // disabled states: Paste with nothing to paste, Unmerge with no merge, Undo with no history
  app.setWorkbook(OX.Workbook.create(2)); await sleep(50); OX.Ribbon.refresh(app);
  ok(OX.Ribbon.undoBtn && OX.Ribbon.undoBtn.disabled, 'Undo is disabled with nothing to undo');
  ok(document.querySelectorAll('.rpanel.active .rbtn:disabled, .rpanel.active .rbtn[aria-disabled="true"]').length > 0 || false, 'some Home commands are disabled when they can\'t run (e.g. Format Painter with no copy)');
});

// ---------------- sheet tabs ----------------
await probe('sheet tabs', async () => {
  const tabs0 = document.querySelectorAll('.sheet-tab').length;
  document.getElementById('add-sheet').click(); await raf();
  ok(document.querySelectorAll('.sheet-tab').length === tabs0 + 1 && app.sheet.name === 'Sheet' + (tabs0 + 1), 'the + button adds a sheet and shows it', app.sheet.name);
  const t = document.querySelector('.sheet-tab.active');
  t.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  const inp = t.querySelector('input');
  ok(!!inp && document.activeElement === inp, 'double-clicking a tab edits its name');
  if (inp) { inp.value = 'Budget'; inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); }
  await raf();
  ok(app.sheet.name === 'Budget', 'Enter renames the sheet', app.sheet.name);
  // reorder: drag the active tab to the front with the mouse
  const tabs = document.querySelectorAll('.sheet-tab');
  const el = document.querySelector('.sheet-tab.active');
  const a = el.getBoundingClientRect(), f = tabs[0].getBoundingClientRect();
  el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: a.left + 5, clientY: a.top + 5, button: 0, buttons: 1, pointerId: 1, isPrimary: true }));
  el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: a.left + 5, clientY: a.top + 5, button: 0, buttons: 1 }));
  for (const x of [a.left - 20, f.left + 20, f.left + 2]) {
    window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: x, clientY: f.top + 5, buttons: 1, pointerId: 1, isPrimary: true }));
    window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: x, clientY: f.top + 5, buttons: 1 }));
  }
  ok(!!document.querySelector('.sheet-drop-caret'), 'a caret shows where the dragged tab will go');
  window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: f.left + 2, clientY: f.top + 5, pointerId: 1, isPrimary: true }));
  window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: f.left + 2, clientY: f.top + 5 }));
  await raf();
  ok(app.wb.sheets[0].name === 'Budget', 'dragging a tab with the mouse reorders the sheets', app.wb.sheets.map(s => s.name).join(','));
  ok(!document.querySelector('.sheet-drop-caret') && !document.querySelector('.sheet-tab.dragging'), 'the caret and the dimmed tab go away on the drop');
  app.cmd('undo'); await raf();
  ok(app.wb.sheets[0].name !== 'Budget', 'Undo puts the moved sheet back', app.wb.sheets.map(s => s.name).join(','));
  // Move or Copy: copy Budget to the end
  const budget = app.wb.sheets.find(s => s.name === 'Budget');
  OX.SheetTabs.moveOrCopy(app, budget); await sleep(20);
  const dlg = document.querySelector('.dialog');
  ok(dlg && document.activeElement && document.activeElement.tagName === 'SELECT', 'Move or Copy opens with the sheet list focused');
  if (dlg) {
    const sel = dlg.querySelector('select'); sel.value = 'end';
    dlg.querySelector('input[type=checkbox]').checked = true;
    dlg.querySelector('.btn.primary').click(); await raf();
  }
  const names = app.wb.sheets.map(s => s.name);
  ok(names.length === 4 && /^Budget \(\d\)$/.test(names[3]) && app.sheet.name === names[3], 'Move or Copy with Create a copy puts a copy at the end and shows it', names.join(','));
  // one undo takes the copy back (copied and moved in one step), one redo puts it back at the end
  app.cmd('undo'); await raf();
  ok(app.wb.sheets.length === 3, 'one undo takes the copied sheet back', app.wb.sheets.map(s => s.name).join(','));
  app.cmd('redo'); await raf();
  ok(app.wb.sheets.length === 4 && app.wb.sheets[3].name === names[3], 'one redo puts the copy back at the end', app.wb.sheets.map(s => s.name).join(','));
  const menuItems = [];
  { const r = document.querySelector('.sheet-tab.active').getBoundingClientRect();
    document.querySelector('.sheet-tab.active').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 5, clientY: r.top + 5 }));
    document.querySelectorAll('.menu .mi-label').forEach(x => menuItems.push(x.textContent)); OX.Menu.closeAll(); }
  ok(menuItems.indexOf('Rename') >= 0, 'the tab menu has Rename');
  app.activateSheet(app.wb.sheets.findIndex(s => s.name === 'Sheet1'));
});

// ---------------- formula bar ----------------
await probe('formula bar', async () => {
  const nb = document.getElementById('namebox');
  nb.focus(); nb.value = 'D12';
  nb.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  ok(app.sel.active.r === 11 && app.sel.active.c === 3, 'the Name Box jumps to a cell', A(app.sel.active.r, app.sel.active.c));
  ok(document.activeElement === app.keysink, 'the grid has the keyboard after the jump');
  nb.focus(); nb.value = 'B2:C4';
  nb.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  ok(rangeStr() === 'B2:C4', 'the Name Box selects a range', rangeStr());
  ok(nb.value === 'B2', 'the Name Box shows the active cell after a jump', nb.value);
  click(point(0, 0));
  document.getElementById('fx-insert').click(); await sleep(50);
  const dlg = document.querySelector('.dialog');
  ok(!!dlg, 'the fx button opens Insert Function');
  if (dlg) {
    const first = dlg.querySelector('input, select, textarea, button');
    ok(document.activeElement && dlg.contains(document.activeElement) && document.activeElement.tagName === 'INPUT', 'Insert Function puts the keyboard in its search field', document.activeElement && document.activeElement.tagName);
    void first;
    dlg.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await sleep(20);
    ok(!document.querySelector('.dialog'), 'Escape closes the dialog');
    ok(document.activeElement === app.keysink, 'the grid gets the keyboard back after the dialog closes', document.activeElement && (document.activeElement.id || document.activeElement.tagName));
  }
  if (document.querySelector('.dialog')) OX.Dialogs && OX.Dialogs.closeAll && OX.Dialogs.closeAll();
});

// ---------------- status bar ----------------
await probe('status bar', async () => {
  for (let r = 2; r <= 4; r++) for (let c = 0; c <= 1; c++) put(r, c, r + c);
  app.grid.selectRect({ r1: 2, c1: 0, r2: 4, c2: 1 }); app.onSelectionChange(); await raf();
  const s = document.getElementById('status-stats').textContent;
  ok(/Average/.test(s) && /Count/.test(s) && /Sum/.test(s), 'the status bar shows Average, Count and Sum for numbers', s);
  const bar = document.getElementById('statusbar');
  bar.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 600, clientY: 600, button: 2 })); await sleep(30);
  const L = menuLabels();
  ok(['Average', 'Count', 'Numerical Count', 'Minimum', 'Maximum', 'Sum'].every(w => L.some(l => l.startsWith(w))), 'right-clicking the status bar lists the statistics to show', L.join('|'));
  const minItem = Array.from(document.querySelectorAll('.menu .menu-item')).find(x => /^Minimum/.test(x.textContent.replace(/^✓/, '')) || (x.querySelector('.mi-label') && /^Minimum/.test(x.querySelector('.mi-label').textContent)));
  if (minItem) { minItem.click(); await sleep(30); }
  app.onSelectionChange(); await raf();
  ok(/Min/.test(document.getElementById('status-stats').textContent) !== /Min/.test(s), 'picking a statistic in that menu shows or hides it', document.getElementById('status-stats').textContent);
  if (minItem) { bar.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 600, clientY: 600, button: 2 })); await sleep(30); const m2 = Array.from(document.querySelectorAll('.menu .menu-item')).find(x => x.querySelector('.mi-label') && /^Minimum/.test(x.querySelector('.mi-label').textContent)); if (m2) m2.click(); await sleep(30); }
  closeMenus();
  click(point(0, 0));
});

// ---------------- zoom, freeze, resize ----------------
await probe('view', async () => {
  const zs = document.getElementById('zoom-slider');
  zs.value = '150'; zs.dispatchEvent(new Event('input', { bubbles: true })); await raf();
  ok(Math.abs((app.sheet.zoom || 1) - 1.5) < 0.01, 'the zoom slider zooms', app.sheet.zoom);
  ok(document.getElementById('zoom-label').textContent === '150%', 'the zoom label follows', document.getElementById('zoom-label').textContent);
  document.getElementById('zoom-in').click(); await raf();
  ok(Math.abs((app.sheet.zoom || 1) - 1.6) < 0.01, 'the + button zooms in by 10%', app.sheet.zoom);
  app.setZoom(1); await raf();
  ok(zs.value === '100', 'the slider follows zoom changes made elsewhere', zs.value);
  click(point(2, 1));
  app.cmd('freezePanes'); await raf();
  ok(app.sheet.freezeRows === 2 && app.sheet.freezeCols === 1, 'Freeze Panes freezes above and left of the active cell', app.sheet.freezeRows + ',' + app.sheet.freezeCols);
  app.cmd('freezePanes'); await raf();
  ok(!app.sheet.freezeRows && !app.sheet.freezeCols, 'Freeze Panes again unfreezes');
  // resize column B by dragging its right border in the header
  const b = g.scroller.getBoundingClientRect();
  const x0 = b.left + g.screenX(1) + g.colAxis.sizeOf(1), y0 = b.top + g.headerH / 2;
  const w0 = app.sheet.colWidth(1);
  mouse(g.scroller, 'mousedown', { x: x0, y: y0 });
  mouse(window, 'mousemove', { x: x0 + 20, y: y0 });
  await raf();
  ok(Math.abs(g.colAxis.sizeOf(1) - (w0 + 20)) <= 1 || !!document.querySelector('.resize-guide'), 'dragging a column border shows the new width as you drag');
  ok(Math.abs(g.colAxis.sizeOf(1) - (w0 + 20)) <= 1, 'the column resizes live while dragging (as in Excel)', g.colAxis.sizeOf(1));
  mouse(window, 'mouseup', { x: x0 + 20, y: y0 }); await raf();
  ok(app.sheet.colWidth(1) === w0 + 20, 'releasing sets the width', app.sheet.colWidth(1));
  put(0, 1, 'a long piece of text in column B');
  const x1 = b.left + g.screenX(1) + g.colAxis.sizeOf(1);
  mouse(g.scroller, 'dblclick', { x: x1, y: y0 }); await raf();
  ok(app.sheet.colWidth(1) > w0 + 40, 'double-clicking the border autofits the column', app.sheet.colWidth(1));
  // autofit applies to every selected column
  put(0, 2, 'another long piece of text in C'); put(0, 3, 'and another long one in column D');
  mouse(g.scroller, 'mousedown', colHdr(2)); mouse(window, 'mousemove', colHdr(3)); mouse(window, 'mouseup', colHdr(3));
  const x3 = b.left + g.screenX(3) + g.colAxis.sizeOf(3);
  mouse(g.scroller, 'dblclick', { x: x3, y: y0 }); await raf();
  ok(app.sheet.colWidth(2) > 100 && app.sheet.colWidth(3) > 100, 'double-clicking a border autofits every selected column', app.sheet.colWidth(2) + ',' + app.sheet.colWidth(3));
  // resizing several selected columns at once
  const xr = b.left + g.screenX(3) + g.colAxis.sizeOf(3);
  mouse(g.scroller, 'mousedown', { x: xr, y: y0 }); mouse(window, 'mousemove', { x: xr - 30, y: y0 }); mouse(window, 'mouseup', { x: xr - 30, y: y0 }); await raf();
  ok(app.sheet.colWidth(2) === app.sheet.colWidth(3), 'resizing one of several selected columns sizes them all', app.sheet.colWidth(2) + ',' + app.sheet.colWidth(3));
});

// ---------------- dialogs ----------------
await probe('dialogs', async () => {
  click(point(0, 0));
  for (const [cmd, name] of [['formatCells', 'Format Cells'], ['find', 'Find'], ['replace', 'Replace'], ['goto', 'Go To'], ['nameManager', 'Name Manager'], ['colWidth', 'Column Width']]) {
    app.cmd(cmd); await sleep(60);
    const d = document.querySelector('.dialog');
    if (!d) { ok(false, name + ' opens'); continue; }
    const ae = document.activeElement;
    // a dialog without fields (Name Manager: a list and buttons) starts on its first button, as Excel's does
    const fields = Array.from(d.querySelectorAll('input:not([type=hidden]), select, textarea')).filter(x => x.offsetParent);
    ok(d.contains(ae) && (fields.length ? fields[0] === ae || /INPUT|SELECT|TEXTAREA/.test(ae.tagName) : /BUTTON/.test(ae.tagName)), name + ': the keyboard starts in its first field', ae && (ae.tagName + '.' + ae.className));
    d.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); await sleep(30);
    ok(!document.querySelector('.dialog'), name + ': Escape closes it');
    ok(document.activeElement === app.keysink, name + ': the grid gets the keyboard back', document.activeElement && (document.activeElement.id || document.activeElement.tagName));
  }
  // Enter in a prompt-type dialog runs its default button
  app.cmd('colWidth'); await sleep(60);
  const d = document.querySelector('.dialog');
  if (d) {
    const inp = d.querySelector('input'); inp.value = '20';
    inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); await sleep(30);
    ok(!document.querySelector('.dialog') && Math.abs(app.sheet.colWidth(0) - Math.round(20 * 7 + 5)) <= 2, 'Enter in Column Width applies it', app.sheet.colWidth(0));
  }
  // Tab order follows the layout: no dialog puts a field ahead of it with a positive tabindex
  const pos = [];
  for (const cmd of ['formatCells', 'find', 'replace', 'goto', 'customSort']) {
    app.cmd(cmd); await sleep(60);
    const dd = document.querySelector('.dialog');
    if (dd) { dd.querySelectorAll('[tabindex]').forEach(x => { if (+x.getAttribute('tabindex') > 0) pos.push(cmd); }); dd.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); await sleep(30); }
  }
  ok(pos.length === 0, 'dialogs keep the Tab order of their layout (no positive tabindex)', pos.join(','));
  // the filter dropdown: the search box has the keyboard, Escape closes it
  app.setWorkbook(OX.Workbook.create(1)); await sleep(50);
  ['Name', 'a', 'b', 'c'].forEach((v, i) => put(i, 0, v));
  app.grid.selectRect({ r1: 0, c1: 0, r2: 3, c2: 0 }); app.cmd('filter'); await raf();
  if (app.sheet.autoFilter) {
    app.openFilterMenu(0, 200, 200); await sleep(60);
    const fm = document.querySelector('.menu');
    ok(fm && fm.contains(document.activeElement) && document.activeElement.tagName === 'INPUT', 'the filter dropdown opens with the keyboard in its search box', document.activeElement && document.activeElement.tagName);
    if (fm) document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await sleep(30);
    ok(!document.querySelector('.menu'), 'Escape closes the filter dropdown');
  } else ok(false, 'Filter turns on for a small list');
});

// ---------------- effects (CSS rules present) ----------------
await probe('effects', async () => {
  const rules = [];
  for (const ss of document.styleSheets) { try { for (const r of ss.cssRules) rules.push(r.cssText); } catch (e) { /* cross-origin */ } }
  const css = rules.join('\n');
  ok(/\.rbtn:hover/.test(css), 'ribbon buttons have a hover state');
  ok(/\.rbtn:active|\.rbtn\.pressed/.test(css), 'ribbon buttons have a pressed state');
  ok(/:focus-visible/.test(css), 'keyboard focus rings (:focus-visible)');
  ok(/\.menu-item\.hover|\.menu-item:hover/.test(css), 'menu items have a hover state');
  ok(/\.sheet-tab:hover/.test(css), 'sheet tabs have a hover state');
  ok(/prefers-reduced-motion/.test(css), 'motion is reduced when the system asks');
});

// ---------------- side panes ----------------
await probe('side panes', async () => {
  OX.Settings.set('panelWidth.testpane', 0);
  const host = document.getElementById('side-panel');
  OX.Panels.open('testpane', { title: 'Test pane', width: 300, render: (body) => { const i = document.createElement('input'); i.id = 'pane-input'; body.appendChild(i); } });
  await raf(); await raf();
  const w0 = host.getBoundingClientRect().width, gw0 = g.cssW;
  const grip = host.querySelector('.panel-grip');
  ok(!!grip, 'a pane has a resize edge');
  const gr = grip.getBoundingClientRect(), p0 = { x: gr.left + 3, y: gr.top + 50 };
  grip.dispatchEvent(new MouseEvent('mousedown', { clientX: p0.x, clientY: p0.y, button: 0, bubbles: true, cancelable: true }));
  window.dispatchEvent(new MouseEvent('mousemove', { clientX: p0.x - 100, clientY: p0.y, bubbles: true }));
  await raf(); await raf();
  window.dispatchEvent(new MouseEvent('mouseup', { clientX: p0.x - 100, clientY: p0.y, bubbles: true }));
  await raf(); await raf();
  const w1 = host.getBoundingClientRect().width;
  ok(Math.abs(w1 - (w0 + 100)) <= 2, 'dragging the edge widens the pane', w0 + ' -> ' + w1);
  ok(g.cssW < gw0 - 50, 'the grid gives up the room', gw0 + ' -> ' + g.cssW);
  // Escape in the pane goes back to the sheet; the pane stays
  const inp = document.getElementById('pane-input'); inp.focus();
  inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await raf();
  ok(!host.hidden && !host.contains(document.activeElement), 'Escape in a pane goes back to the sheet, the pane stays open', document.activeElement && (document.activeElement.id || document.activeElement.tagName));
  // closing with focus inside goes back to the sheet
  inp.focus();
  host.querySelector('.dialog-x').click(); await raf(); await raf();
  ok(host.hidden && document.activeElement && document.activeElement !== document.body, 'closing a pane puts focus back on the sheet', document.activeElement && (document.activeElement.id || document.activeElement.tagName));
  ok(g.cssW >= gw0 - 1, 'the grid takes the room back', g.cssW + ' vs ' + gw0);
  // opened again: the width is remembered; double-clicking the edge puts it back
  OX.Panels.open('testpane', { title: 'Test pane', width: 300, render: () => {} }); await raf();
  ok(Math.abs(host.getBoundingClientRect().width - w1) <= 2, 'a pane opens at the width it was left at', host.getBoundingClientRect().width);
  host.querySelector('.panel-grip').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); await raf();
  ok(Math.abs(host.getBoundingClientRect().width - w0) <= 2, 'double-clicking the edge puts the width back', host.getBoundingClientRect().width);
  OX.Panels.close(); await raf();
  OX.Settings.set('panelWidth.testpane', 0);
});

// ---------------- copy border (marching ants) ----------------
await probe('copy border', async () => {
  app.activateSheet(0); await raf();
  g.selectRect({ r1: 1, c1: 1, r2: 3, c2: 2 }, { r: 1, c: 1 }); app.cmd('copy'); await raf(); await raf();
  const clip = document.querySelector('.copy-ants-clip'), ants = document.querySelector('.copy-ants');
  ok(clip && getComputedStyle(clip).display !== 'none', 'copying shows the marching ants');
  const rc = g.cellRectScreen(1, 1, 3, 2);
  const ar = ants && ants.getBoundingClientRect(), gr = g.scroller.getBoundingClientRect();
  ok(ar && Math.abs(ar.left - gr.left - rc.x) <= 1.5 && Math.abs(ar.top - gr.top - rc.y) <= 1.5 && Math.abs(ar.width - rc.w) <= 2, 'the ants sit on the copied range', ar && [ar.left - gr.left, ar.top - gr.top, ar.width, rc.x, rc.y, rc.w].map(Math.round).join(','));
  ok(ants && getComputedStyle(ants).animationName === 'copy-ants', 'the ants move (a CSS animation)');
  // the grid is not repainted to move them (once the selection has finished gliding onto the copied range)
  for (let i = 0; i < 120 && g.selGlide && JSON.stringify(g.selGlide.shown) !== JSON.stringify(g.selGlide.to); i++) await raf();
  await raf();
  let paints = 0; const render0 = g.render; g.render = function () { paints++; return render0.apply(this, arguments); };
  await sleep(600);
  g.render = render0;
  ok(paints === 0, 'the grid is not repainted while the ants move', paints);
  // they follow a scroll
  g.scroller.scrollTop = 40; g.scroller.dispatchEvent(new Event('scroll')); await raf(); await raf();
  const ar2 = ants.getBoundingClientRect(), rc2 = g.cellRectScreen(1, 1, 3, 2);
  ok(Math.abs(ar2.top - gr.top - rc2.y) <= 1.5, 'the ants follow a scroll', [ar2.top - gr.top, rc2.y].map(Math.round).join(','));
  g.scroller.scrollTop = 0; g.scroller.dispatchEvent(new Event('scroll')); await raf();
  key('Escape'); await raf(); await raf();
  ok(getComputedStyle(clip).display === 'none', 'Escape takes the ants away');
});

log(fails ? fails + ' FAILED' : 'all ok');
log('DONE');
