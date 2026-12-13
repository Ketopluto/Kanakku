// Keyboard shortcuts in the installed app (WKWebView): every shortcut the keymap runs on this platform is
// pressed on a data table opened from the test file. Commands go through app.cmd, so data tables substitute
// their own versions or say what isn't available; none may throw. Then a normal sheet: a few shortcuts with
// visible results. Key events are synthetic (dispatched on the grid's key target).
const sh = await table();
log('table: ' + sh.info.rows + ' rows; platform ' + (OX.isMac ? 'mac' : 'windows'));
const app = OX.app;
const errors = [];
const err0 = console.error;
console.error = function () { errors.push(Array.from(arguments).map(String).join(' ')); return err0.apply(console, arguments); };
window.addEventListener('error', e => errors.push('uncaught: ' + e.message));
const toasts = [];
const toast0 = app.toast.bind(app);
app.toast = m => { toasts.push(String(m)); };
const refused = [];
const alerts = [];
const alert0 = app.alert.bind(app);
app.alert = m => { alerts.push(String(m)); };

const CODE = { ';': 'Semicolon', "'": 'Quote', '`': 'Backquote', '-': 'Minus', '=': 'Equal', '[': 'BracketLeft', ']': 'BracketRight', '\\': 'Backslash', '/': 'Slash', '.': 'Period', ',': 'Comma' };
function press(spec, target) {
  const parts = spec.split('+'); const k = parts.pop();
  let key = k, code = k;
  if (/^[A-Z]$/.test(k)) { key = parts.includes('Shift') ? k : k.toLowerCase(); code = 'Key' + k; }
  else if (/^[0-9]$/.test(k)) code = 'Digit' + k;
  else if (CODE[k]) code = CODE[k];
  else if (['Up', 'Down', 'Left', 'Right'].includes(k)) { key = code = 'Arrow' + k; }
  else if (k === 'Space') { key = ' '; code = 'Space'; }
  else if (k === 'NumAdd') { key = '+'; code = 'NumpadAdd'; }
  else if (k === 'NumSub') { key = '-'; code = 'NumpadSubtract'; }
  const ev = new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true,
    ctrlKey: parts.includes('Ctrl'), altKey: parts.includes('Alt'), shiftKey: parts.includes('Shift'), metaKey: parts.includes('Cmd') });
  (target || app.keysink).dispatchEvent(ev);
  return ev.defaultPrevented;
}
function closeAll() {
  document.querySelectorAll('.dialog-backdrop, .dialog, .menu, .cmd-palette').forEach(e => e.remove());
  if (app.editor.active) app.editor.cancel();
  OX.Keymap.resetModes(app);
  document.body.classList.remove('hide-objects');
  app.focusGrid();
}

// commands that would leave the test (replace the workbook, open pickers, change the window)
const SKIP = new Set(['new', 'close', 'open', 'save', 'saveAs', 'print', 'fullScreen', 'minimize', 'maximize']);
let pressed = 0, wrong = [];
for (const b of OX.Keymap.table) {
  if (b.status !== 'run' || SKIP.has(b.id) || b.when === 'edit') continue;
  for (const spec of OX.isMac ? b.mac : b.win) {
    closeAll();
    if (app.sheet !== sh) { app.activateSheet(app.wb.sheets.indexOf(sh)); }
    app.grid.select(1, 1);
    OX.Keymap.last.id = '';
    press(spec);
    await sleep(30);
    pressed++;
    if (toasts.some(t => /isn't available in data tables/.test(t))) refused.push(spec + ' ' + b.id);
    toasts.length = 0;
    if (OX.Keymap.last.id !== b.id) wrong.push(spec + ' ran ' + (OX.Keymap.last.id || 'nothing') + ', not ' + b.id);
  }
}
await sleep(300);
closeAll();
log('refused on a data table (a notice says so): ' + refused.join(', '));
log('data table: pressed ' + pressed + ' shortcuts; ' + alerts.length + ' notices (e.g. ' + JSON.stringify(alerts.slice(0, 3)) + ')');
if (wrong.length) throw new Error('wrong bindings: ' + wrong.join('; '));
if (errors.length) throw new Error('errors: ' + errors.slice(0, 5).join(' | '));
if (app.sheet !== sh || !(OX.BigUI.isNativeSheet && OX.BigUI.isNativeSheet(app.sheet))) throw new Error('the data table is no longer the active sheet');

// Ctrl+- on whole rows of a data table deletes rows (after a confirmation, cancelled here)
app.grid.selectRect({ r1: 5, c1: 0, r2: 6, c2: OX.MAX_COLS - 1 }, { r: 5, c: 0 });
press(OX.isMac ? 'Cmd+-' : 'Ctrl+-');
await sleep(100);
const conf = Array.from(document.querySelectorAll('.dialog')).pop();
if (!conf || !/Delete 2 row/.test(conf.textContent)) throw new Error('Ctrl+- on two whole rows: ' + (conf ? conf.textContent.slice(0, 120) : 'no dialog'));
closeAll();
const rowsBefore = sh.info.rows;
await sleep(200);
if (sh.info.rows !== rowsBefore) throw new Error('rows changed without confirmation');
// Ctrl+' copies the cell above into the editor
app.grid.select(3, 0);
press("Ctrl+'");
await sleep(50);
if (!app.editor.active || app.editor.text !== sh.getInput(2, 0)) throw new Error("Ctrl+' on a data table gave " + app.editor.text);
closeAll();

// Find and Replace on a data table is its own dialog
press(OX.isMac ? 'Ctrl+H' : 'Ctrl+H');
await sleep(100);
const box = Array.from(document.querySelectorAll('.dialog')).pop();
if (!box || !/Replace with/.test(box.textContent)) throw new Error('Ctrl+H on a data table did not open its Find and Replace');
closeAll();

// a normal sheet
app.cmd('insertSheet');
await sleep(100);
if (app.sheet === sh) throw new Error('no new sheet');
app.wb.tx('data', () => { [['1', '2'], ['3', '=A2*2']].forEach((row, r) => row.forEach((v, c) => app.wb.setInput(app.sheet, r, c, v))); });
app.grid.select(1, 1);
press('Ctrl+[');
if (OX.addr(app.sel.ranges[0].r1, app.sel.ranges[0].c1) !== 'A2') throw new Error('Ctrl+[ selected ' + JSON.stringify(app.sel.ranges));
app.grid.select(0, 0);
press(OX.isMac ? 'Cmd+B' : 'Ctrl+B');
app.grid.select(0, 1);
press(OX.isMac ? 'Cmd+Y' : 'Ctrl+Y');   // nothing to redo: repeats bold
if (!(app.sheet.styleAt(0, 1) || {}).b) throw new Error('Cmd+Y did not repeat bold');
app.grid.select(2, 0);
press("Ctrl+'");
await sleep(50);
if (!app.editor.active || app.editor.text !== '3') throw new Error("Ctrl+' gave " + app.editor.text);
press('Escape', app.editor.focusTarget);
OX.Panels.close(); // pressing every shortcut above opened the shortcuts pane too (F1 toggles it)
press('F1');
await sleep(100);
if (document.querySelectorAll('#side-panel table.shortcuts tr').length < 100) throw new Error('F1 did not list the shortcuts');
OX.Panels.close();
closeAll();
app.alert = alert0; app.toast = toast0;
log('normal sheet: precedents, repeat, copy from above, shortcut list ok');
log('DONE');
