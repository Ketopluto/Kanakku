// Key Tips (keytips.ts), cycling floating objects (floating.ts) and grouped sheets (sheetgroup.ts). Fresh workbook.
await table();
const app = OX.app;
app.setWorkbook(OX.Workbook.create(3));
const wb = app.wb;
const expect = (what, ok) => { log((ok ? 'ok   ' : 'FAIL ') + what); if (!ok) throw new Error(what); };
const key = (k, code, o) => { const ev = new KeyboardEvent('keydown', Object.assign({ key: k, code: code || k, bubbles: true, cancelable: true }, o || {})); app.keysink.dispatchEvent(ev); };
app.focusGrid();

// ---- Key Tips: Alt alone, then H (Home), then the Bold key
app.keysink.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt', code: 'AltLeft', altKey: true, bubbles: true }));
app.keysink.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt', code: 'AltLeft', bubbles: true }));
await sleep(50);
expect('Alt alone shows key tips on the tabs (' + OX.KeyTips.keys().slice(0, 6).join(' ') + ')', OX.KeyTips.active() === 1 && OX.KeyTips.keys().includes('H=HOME') && document.querySelectorAll('.keytip').length > 5);
key('h', 'KeyH');
await sleep(50);
const ks = OX.KeyTips.keys();
expect('H opens Home and shows command tips (' + ks.length + ')', OX.KeyTips.active() === 2 && document.querySelector('.rtab.active').dataset.tab === 'home' && ks.length > 10);
const bold = ks.find(k => /=B$|=BOLD/.test(k)) || ks.find(k => /BOLD/.test(k));
log('bold tip: ' + bold + '; some: ' + ks.slice(0, 12).join(' '));
wb.tx('Typing', () => wb.setInput(app.sheet, 0, 0, 'hello'));
if (bold) {
  for (const ch of bold.split('=')[0]) key(ch.toLowerCase(), 'Key' + ch);
  await sleep(50);
  const st = app.sheet.styleAt ? app.sheet.getCell(0, 0).s : null;
  expect('typing the Bold tip bolds A1 (' + JSON.stringify(st) + ')', st && st.b === true || st && st.bold === true);
  expect('key tips end after a command', OX.KeyTips.active() === 0 && !document.querySelector('.keytip'));
}
app.cmd('keyTips');
expect('F10 / the command shows them too', OX.KeyTips.active() === 1);
key('Escape', 'Escape');
expect('Esc leaves', OX.KeyTips.active() === 0);

// ---- floating objects: a shape and a chart, Ctrl+Alt+5 then Tab
const sh = app.sheet;
for (let r = 1; r < 5; r++) wb.tx('Typing', () => { wb.setInput(sh, r, 0, 'x' + r); wb.setInput(sh, r, 1, String(r)); });
wb.tx('Insert shape', () => wb.setProp(sh, 'objects', [{ id: 'oTest1', type: 'shape', shape: 'rect', x: 300, y: 40, w: 80, h: 40, name: 'Rectangle 1', fill: '#4472C4' }]));
app.objects.render && app.objects.render();
app.sel.ranges = [{ r1: 1, c1: 0, r2: 4, c2: 1 }]; app.sel.active = { r: 1, c: 0 };
app.cmd('chart', 'column');
await sleep(150);
expect('a shape and a chart are on the sheet', sh.objects.length === 1 && sh.charts.length === 1);
app.charts.deselect(); app.objects.deselect(); app.focusGrid();
key('5', 'Digit5', { ctrlKey: true, altKey: true });
await sleep(100);
expect('Ctrl+Alt+5 selects the shape', app.objects.selected === 'oTest1');
log('focus: ' + document.activeElement.className + ' / ' + (app.objects.nodes.get('oTest1') && app.objects.nodes.get('oTest1').el.className));
document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', code: 'Tab', bubbles: true, cancelable: true }));
await sleep(50);
log('after tab: obj=' + app.objects.selected + ' chart=' + app.charts.selected + ' focus=' + document.activeElement.className);
expect('Tab moves on to the chart', app.charts.selected === sh.charts[0].id && !app.objects.selected);
app.keysink.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', code: 'Tab', bubbles: true, cancelable: true }));
await sleep(50);
expect('Tab again goes back to the shape', app.objects.selected === 'oTest1' && !app.charts.selected);
app.objects.deselect(); app.focusGrid();

// ---- grouped sheets
app.activateSheet(0);
key('PageDown', 'PageDown', { ctrlKey: true, shiftKey: true });
await sleep(50);
expect('Ctrl+Shift+PageDown groups Sheet1 and Sheet2 (active ' + app.sheet.name + ')', OX.SheetGroup.active(app) && app.wb.activeSheet === 1);
expect('the title says [Group]', /\[Group\]/.test(document.getElementById('doc-title').textContent));
expect('the other tab looks grouped', document.querySelectorAll('.sheet-tab.grouped').length === 1);
const s1 = wb.sheets[0], s2 = wb.sheets[1], s3 = wb.sheets[2];
wb.tx('Typing', () => wb.setInput(s2, 9, 2, '=1+41'));
expect('typing in the group fills both sheets (' + s1.getValue(9, 2) + ', ' + s2.getValue(9, 2) + ')', s1.getValue(9, 2) === 42 && s2.getValue(9, 2) === 42 && s3.getValue(9, 2) === null);
app.sel.ranges = [{ r1: 9, c1: 2, r2: 9, c2: 2 }]; app.sel.active = { r: 9, c: 2 };
OX.Ops.applyStyle(wb, s2, { r1: 9, c1: 2, r2: 9, c2: 2 }, { i: true });
expect('formatting goes to both', !!(s1.getCell(9, 2).s && (s1.getCell(9, 2).s.italic || s1.getCell(9, 2).s.i)));
app.undo(); app.undo();
expect('undo takes it back from both', s1.getValue(9, 2) === null && s2.getValue(9, 2) === null);
// Shift-click the third tab: all three
const tabs = () => Array.from(document.querySelectorAll('.sheet-tab'));
tabs()[0].dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true }));
expect('a plain click on a sheet in the group keeps the group', OX.SheetGroup.active(app) && app.wb.activeSheet === 0);
tabs()[2].dispatchEvent(new MouseEvent('mousedown', { button: 0, shiftKey: true, bubbles: true }));
expect('Shift-click groups the sheets up to Sheet3', document.querySelectorAll('.sheet-tab.grouped').length === 2);
tabs()[0].dispatchEvent(new MouseEvent('mousedown', { button: 0, metaKey: true, ctrlKey: true, bubbles: true }));
expect('Cmd-click takes Sheet1 out; Sheet2 becomes active (' + app.sheet.name + ')', document.querySelectorAll('.sheet-tab.grouped').length === 1 && app.wb.activeSheet === 1);
// a plain click outside the group ends it
tabs()[0].dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true }));
await sleep(30);
expect('clicking Sheet1 ends the group', !OX.SheetGroup.active(app) && !/\[Group\]/.test(document.getElementById('doc-title').textContent));
wb.tx('Typing', () => wb.setInput(wb.sheets[0], 20, 0, 'solo'));
expect('then typing stays on one sheet', wb.sheets[1].getValue(20, 0) === null);
log('DONE');
