// Workbook files read and written in Rust (legacy/ts/ui/rustio.ts, apps/desktop/src-tauri/src/fileio.rs), checked
// in the app through its real paths: File › Open (JSON, .ods; delimited text through the Import Text wizard), Save to the
// file's handle (JSON, CSV, TSV, .ods), Data › Get Data › From JSON, the JavaScript fallback when Rust fails inside,
// errors in the file, and timings. Every result is compared with what the JavaScript path gives in the same page;
// the timings run the same app path twice, once with Rust and once falling back to JavaScript (OX.RustIO.failInside).
//   python3 -I tests/io/make_app_files.py DIR
//   KANAKKU_APP=$PWD/target/release/desktop tests/app/run_app_check.sh DIR/data.csv tests/app/io_rust.js 900 \
//     DIR/records.json DIR/big.json DIR/out.json DIR/out2.json DIR/sj.csv DIR/big.csv DIR/rt.ods DIR/big.ods
const app = OX.app;
const T = window.__TAURI_INTERNALS__;
const invoke = (cmd, args) => T.invoke(cmd, args || {});
const expect = (what, ok) => { log((ok ? 'ok   ' : 'FAIL ') + what); if (!ok) throw new Error(what); };
// every Rust path on, to compare each with JavaScript (the app turns on only those faster today)
if (OX.RustIO) { OX.RustIO.open = OX.RustIO.all.open; OX.RustIO.save = OX.RustIO.all.save; }
const S = OX.RustIO && OX.RustIO.stats;
expect('Rust file I/O is installed', !!S);
const alerts = [];
{ const a = app.alert; app.alert = function (m) { alerts.push(m); log('alert: ' + m); return a.apply(this, arguments); }; }
const byName = n => FILES.find(p => p.endsWith('/' + n));
const REC = byName('records.json'), BIG = byName('big.json'), OUT = byName('out.json'), OUT2 = byName('out2.json');
const SJ = byName('sj.csv'), BIGCSV = byName('big.csv'), RT = byName('rt.ods'), BIGODS = byName('big.ods');
const base = p => p.split('/').pop();
const bytesOf = async p => new Uint8Array(await invoke('native_read_file', { path: p }));
const textOf = async p => OX.Utf8.decode(await bytesOf(p));
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const writeRaw = async (p, text) => {
  const t = await invoke('native_write_open', { path: p });
  await T.invoke('native_write_chunk', typeof text === 'string' ? OX.Utf8.encode(text) : text, { headers: { 'x-token': String(t) } });
  await invoke('native_write_close', { token: t });
};
const until = async (what, fn, ms) => {
  const end = Date.now() + (ms || 60000);
  for (let i = 0; Date.now() < end; i++) {
    if (fn()) return;
    if (i % 100 === 99) log('waiting for ' + what + ': ' + JSON.stringify({ open: S.open, save: S.save, fallbacks: S.fallbacks.length, file: app.fileName }));
    await sleep(50);
  }
  throw new Error('timed out: ' + what);
};
const dialogs = () => Array.from(document.querySelectorAll('.dialog'));
const cancelDialogs = () => dialogs().forEach(d => { const b = Array.from(d.querySelectorAll('button')).find(x => x.textContent === 'Cancel'); if (b) b.click(); });
/** What opening a .json file gives in JavaScript (js/ui/import.js jsonWorkbook). */
const jsOpen = (bytes, name) => {
  const parsed = OX.JSONIO.parse(bytes);
  const wb = OX.Workbook.create(1);
  wb.sheets[0].name = name.replace(/\.[^.]+$/, '').slice(0, 31).replace(/[\\/?*[\]:]/g, '_') || 'Sheet1';
  OX.JSONIO.toSheet(wb, wb.sheets[0], parsed, { direct: true });
  wb.undoStack = []; wb.redoStack = [];
  wb.recalc();
  wb.importWarnings = (wb.importWarnings || []).concat(parsed.notes || []);
  return wb;
};
/** File › Open through openPath (as Finder, the Dock and File › Open do); text files: Load in the wizard (after
 *  `setup(dialog state)`). Resolves once the new workbook is shown; -> ms. */
const openFile = async (p, setup) => {
  const n = S.open.rust + S.open.js, was = app.wb, cur = OX.Import.current;
  let t0 = performance.now();
  await OX.BigUI.openPath(app, p);
  if (/\.(csv|tsv|txt)$/.test(p)) {
    await until('the Import Text wizard for ' + base(p), () => OX.Import.current !== cur && dialogs().length, 20000);
    if (setup) await setup();
    t0 = performance.now();
    OX.Import.current.load();
    cancelDialogs();
  }
  await until('opening ' + base(p), () => S.open.rust + S.open.js > n && app.wb !== was && app.fileName === base(p).replace(/\.[^.]+$/, ''), 300000);
  return performance.now() - t0;
};
/** Runs `fn` with Rust failing inside for commands matching `re` (the JavaScript path runs instead). */
const viaJs = async (re, fn) => { OX.RustIO.failInside = re; try { return await fn(); } finally { OX.RustIO.failInside = null; } };
const snap = wb => OX.Native.serialize(wb) + '\n' + JSON.stringify(wb.importWarnings || []);
/** An .ods package's files as text, in order (meta.xml's time stamps, the time of writing, left out). */
const odsParts = bytes => {
  const z = OX.Zip.read(bytes);
  return Object.keys(z).map(n => {
    let t = OX.Utf8.decode(z[n]);
    if (n === 'meta.xml') t = t.replace(/<meta:creation-date>[^<]*<\/meta:creation-date><dc:date>[^<]*<\/dc:date>/, '');
    return n + '\n' + t;
  }).join('\n');
};

// the files on the command line open by themselves at start: JSON through Rust, text in the wizard
const JSONS = FILES.filter(p => /\.(json|ods)$/.test(p)).length;
await until('the command-line files', () => S.open.rust + S.open.js >= JSONS && dialogs().length > 0, 120000);
expect('the ' + JSONS + ' JSON and .ods files given on the command line opened through Rust', S.open.rust === JSONS && S.open.js === 0);
expect('the text files wait in the Import Text wizard (read in Rust)', !!OX.Import.current);
for (let quiet = 0; quiet < 20; quiet++) { if (dialogs().length) { quiet = 0; cancelDialogs(); } await sleep(100); }

// ----- File › Open (JSON) -----
await openFile(REC);
const want = jsOpen(await bytesOf(REC), base(REC));
expect('records.json opened as a JSON workbook', app.fileFormat === 'json' && app.fileHandle === null);
expect('the workbook is the one the JavaScript reader gives', OX.Native.serialize(app.wb) === OX.Native.serialize(want));
expect('with the same notes (' + JSON.stringify(app.wb.importWarnings) + ')', JSON.stringify(app.wb.importWarnings) === JSON.stringify(want.importWarnings) && want.importWarnings.length > 0);

// ----- Save to the file's handle, after typing formulas, dates and a spilling array: JSON, CSV, TSV -----
app.wb.tx('Typing', () => {
  app.wb.setInput(app.sheet, 6, 0, '=SUM(A2:A4)');
  app.wb.setInput(app.sheet, 6, 1, '3/4/2024');
  app.wb.setInput(app.sheet, 6, 2, '=SEQUENCE(1,3)');
  app.wb.setInput(app.sheet, 7, 0, '=1/0');
  app.wb.setInput(app.sheet, 7, 1, '12:30');
  app.wb.setInput(app.sheet, 7, 2, 'a "quoted", text');
});
for (const [fmt, path, js] of [
  ['json', OUT, () => OX.JSONIO.toBytes(app.sheet, {})],
  ['csv', OUT2, () => OX.CSV.toBytes(OX.CSV.sheetToRows(app.sheet, {}), ',', { bom: true })],
  ['tsv', OUT, () => OX.CSV.toBytes(OX.CSV.sheetToRows(app.sheet, {}), '\t', { bom: true })]]) {
  app.fileHandle = new OX.BigUI.NativeFileHandle(path);
  const n = S.save.rust;
  expect('Save as ' + fmt.toUpperCase() + ' wrote ' + base(path) + ' through Rust', (await app.saveAs(fmt, 'out', true)) === true && S.save.rust === n + 1);
  const a = await bytesOf(path), b = js();
  expect('the file is the bytes the JavaScript writer writes (' + b.length + ')', same(a, b));
}

// ----- Data › Get Data › From JSON (the panel is skipped: the chosen path is given) -----
const sheets = app.wb.sheets.length;
let n = S.import.rust;
await OX.RustIO.importJSONPath(app, REC);
expect('the import added a sheet through Rust', app.wb.sheets.length === sheets + 1 && S.import.rust === n + 1 && app.sheet === app.wb.sheets[sheets]);
{
  const wb2 = OX.Workbook.create(1), sh = wb2.sheets[0];
  sh.name = app.sheet.name;
  OX.JSONIO.toSheet(wb2, sh, OX.JSONIO.parse(await bytesOf(REC)), { direct: true });
  wb2.recalc();
  const a = OX.Utf8.decode(OX.FilePayload.build(app.wb, [app.sheet])), b = OX.Utf8.decode(OX.FilePayload.build(wb2, [sh]));
  expect('the imported sheet "' + app.sheet.name + '" is the one the JavaScript importer makes', a === b);
}
app.undo();
expect('one Undo takes the import back', app.wb.sheets.length === sheets);

// ----- errors in the file read as before -----
await writeRaw(OUT2, '[1,\n {"a": tru}]');
alerts.length = 0;
const errs = S.open.rust;
await OX.BigUI.openPath(app, OUT2);
await until('the error', () => alerts.length > 0, 10000);
let jsErr = null;
try { OX.JSONIO.parse(await bytesOf(OUT2)); } catch (e) { jsErr = e.message; }
expect('a malformed file shows the JavaScript reader\'s message: ' + alerts[0], alerts[0] === jsErr && S.open.rust === errs && S.fallbacks.length === 0);

// ----- the fallback: when Rust fails inside, the JavaScript path runs (and is counted) -----
await viaJs(/^io_(open|prepare)$/, async () => {
  const js0 = S.open.js;
  await openFile(REC);
  expect('with Rust failing, File › Open used JavaScript', S.open.js === js0 + 1 && S.fallbacks.length === 1);
  expect('and gave the same workbook', OX.Native.serialize(app.wb) === OX.Native.serialize(want));
  app.fileHandle = new OX.BigUI.NativeFileHandle(OUT2);
  const s0 = S.save.js;
  expect('Save used JavaScript', (await app.saveAs('json', 'out2', true)) === true && S.save.js === s0 + 1 && S.fallbacks.length === 2);
  expect('and wrote the same file', (await textOf(OUT2)) === OX.Utf8.decode(OX.JSONIO.toBytes(app.sheet, {})));
});
log('fallbacks logged: ' + JSON.stringify(S.fallbacks));

// ----- File › Open of delimited text: the wizard previews, Load runs in Rust -----
// Shift_JIS without a byte-order mark: the wizard guesses Windows-1252; the user picks Shift_JIS. Rust decodes
// with encoding_rs, the JavaScript Load with the app's own TextDecoder.
const pickSjis = async () => {
  const sel = document.querySelector('.dialog select[aria-label="File origin"]');
  sel.value = 'shift_jis';
  sel.dispatchEvent(new Event('change'));
  await sleep(50);
};
await openFile(SJ, pickSjis);
const sjRust = snap(app.wb);
expect('sj.csv opened as text through Rust', app.fileFormat === 'csv' && S.last.fmt === 'text' && app.sheet.getValue(1, 0) === '東京');
await viaJs(/^io_text_load$/, () => openFile(SJ, pickSjis));
expect('the JavaScript Load (TextDecoder) gives the same workbook', snap(app.wb) === sjRust);

// ----- File › Open of .ods: a workbook the page writes (values, formulas, styles, layout, names), opened through
// Rust and through the JavaScript reader -----
{
  const wb = OX.Workbook.create(1);
  wb.sheets.push(new OX.Sheet(wb, 'My Sheet'));
  const sh = wb.sheets[0];
  wb.beginTx('init');
  const cells = { A1: '42', A2: '3.25', A3: '12%', A4: '$1,234.50', A5: '1/15/2024', A6: '13:45:30', A7: 'TRUE',
    B1: 'hello', B2: '  two  spaces', B3: '<tag> & "q"', B4: 'ünïcödé ✓ 𝄞', B5: "'00123",
    C1: '=SUM(A1:A2)', C2: "='My Sheet'!A1*2", C3: '=IF(A1>1,"a,b;c","no")', C4: '=SUM({1,2;3,4})', C5: '=1/0', D1: '=TEXT(A5,"yyyy")' };
  for (const a in cells) { const q = OX.parseAddr(a); wb.setInput(sh, q.r, q.c, cells[a]); }
  wb.setInput(wb.sheets[1], 0, 0, '7');
  wb.setInput(wb.sheets[1], 1, 1, '=A1+Sheet1!A1');
  wb.putCell(sh, 9, 0, { v: 'line1\nline2' });
  wb.setNote(sh, 0, 1, 'A note');
  wb.setStyle(sh, 0, 0, OX.Style.intern({ b: true, i: true, color: '#FF0000', fill: '#FFFF00', ha: 'center', wrap: true, sz: 14, font: 'Arial', bb: { s: 'medium', c: '#0000FF' } }));
  wb.setStyle(sh, 10, 2, OX.Style.intern({ nf: '#,##0.000' }));
  wb.putCell(sh, 10, 2, { v: 1234567.891 });
  wb.setProp(sh, 'merges', [{ r1: 11, c1: 0, r2: 12, c2: 2 }]);
  wb.setMapValue(sh.colWidths, 1, 150);
  wb.setMapValue(sh.rowHeights, 2, 40);
  wb.setSetMember(sh.hiddenRows, 4, true);
  wb.setProp(sh, 'freezeRows', 1);
  wb.setProp(wb.sheets[1], 'tabColor', '#00B050');
  wb.defineName('Rates', 'Sheet1!$A$1:$A$3');
  wb.commitTx();
  wb.recalc();
  await writeRaw(RT, OX.ODS.write(wb));
}
await openFile(RT);
const odsRust = snap(app.wb);
expect('rt.ods opened through Rust', app.fileFormat === 'ods' && S.last.fmt === 'ods' && app.sheet.getValue(0, 0) === 42);
await viaJs(/^io_open$/, () => openFile(RT));
expect('the JavaScript reader gives the same workbook', snap(app.wb) === odsRust);
// Save as .ods: Rust writes the package the page writes, checked by reading it back first
{
  app.fileHandle = new OX.BigUI.NativeFileHandle(RT);
  const saves = S.save.rust;
  expect('saved rt.ods through Rust', (await app.saveAs('ods', 'rt', true)) === true && S.save.rust === saves + 1 && app.fileFormat === 'ods');
  const rs = await bytesOf(RT), js = OX.ODS.write(app.wb);
  expect('the package holds what the JavaScript writer writes (' + rs.length + ' bytes; JavaScript ' + js.length + ')', odsParts(rs) === odsParts(js));
  expect('mimetype is the first entry, stored', Object.keys(OX.Zip.read(rs))[0] === 'mimetype' && rs[8] === 0 && rs[9] === 0);
  expect('the page reads it back to the same workbook as its own file', snap(OX.ODS.read(rs)) === snap(OX.ODS.read(js)));
  expect('an AutoSave (quiet) save goes through Rust and resolves true', (await app.saveAs('ods', 'rt', true, true)) === true && S.save.rust === saves + 2);
  // a file the check finds a problem in (a plain #N/A value, not a formula, reads back as text): AutoSave resolves
  // false and leaves the file; Save asks, and Save Anyway writes it
  app.wb.tx('Typing', () => app.wb.putCell(app.sheet, 20, 0, { v: OX.Err.NA }));
  const before = await bytesOf(RT);
  expect('a quiet save of a file that fails the check resolves false', (await app.saveAs('ods', 'rt', true, true)) === false && S.save.rust === saves + 2);
  expect('and leaves the file alone', same(await bytesOf(RT), before));
  const nd = dialogs().length;
  app.saveAs('ods', 'rt', true);
  await until('the check dialog', () => dialogs().length > nd && /Check the exported file/.test(dialogs()[dialogs().length - 1].textContent), 30000);
  const d = dialogs()[dialogs().length - 1];
  expect('Save shows the check dialog: ' + d.textContent.slice(0, 120).replace(/\s+/g, ' '), S.save.rust === saves + 2);
  Array.from(d.querySelectorAll('button')).find(x => x.textContent === 'Save Anyway').click();
  await until('Save Anyway', () => S.save.rust === saves + 3, 30000);
  const rs2 = await bytesOf(RT);
  expect('Save Anyway wrote the file through Rust (the package the JavaScript writer writes)', !same(rs2, before) && odsParts(rs2) === odsParts(OX.ODS.write(app.wb)));
}
// a file that is not a zip: the page's message, no fallback
const fb = S.fallbacks.length, nAlerts = alerts.length;
await writeRaw(RT, 'not a zip');
await OX.BigUI.openPath(app, RT);
await until('the not-a-zip message', () => alerts.length > nAlerts, 20000);
expect('a broken .ods says so: ' + alerts[alerts.length - 1], /This file is not a valid \.ods spreadsheet/.test(alerts[alerts.length - 1]) && S.fallbacks.length === fb);

// ----- timings: the same app path with Rust and falling back to JavaScript -----
const f = x => x.toFixed(0) + ' ms';
const timing = (what, rust, js, inside, page) => log('TIMING ' + what + ': Rust ' + f(rust) + (inside !== undefined ? ' (in Rust ' + f(inside) + (page !== undefined ? ', the page building the workbook ' + f(page) : '') + ')' : '') + ', JavaScript ' + f(js) + ' -> ' + (js / rust).toFixed(1) + 'x');
// 200k-row CSV into a normal sheet
const csvRust = await openFile(BIGCSV);
const csvInside = S.last.rustMs, csvPage = S.last.pageMs, csvSnap = snap(app.wb), csvCells = app.sheet.cells.size;
const csvJs = await viaJs(/^io_text_load$/, () => openFile(BIGCSV));
expect('big.csv (' + csvCells + ' cells) opens to the same workbook either way', snap(app.wb) === csvSnap);
timing('csv open  ' + base(BIGCSV) + ' (' + csvCells + ' cells)', csvRust, csvJs, csvInside, csvPage);
// its CSV save
app.fileHandle = new OX.BigUI.NativeFileHandle(OUT);
let t0 = performance.now();
expect('saved it as CSV through Rust', (await app.saveAs('csv', 'out', true)) === true);
const csvSave = performance.now() - t0, csvSaveInside = S.last.rustMs;
app.fileHandle = new OX.BigUI.NativeFileHandle(OUT2);
t0 = performance.now();
await viaJs(/^io_prepare$/, () => app.saveAs('csv', 'out2', true));
const csvSaveJs = performance.now() - t0;
expect('both wrote the same bytes', same(await bytesOf(OUT), await bytesOf(OUT2)));
timing('csv save  (' + csvCells + ' cells)', csvSave, csvSaveJs, csvSaveInside);
// JSON
const jsonRust = await openFile(BIG);
const jsonInside = S.last.rustMs, jsonPage = S.last.pageMs, jsonSnap = OX.Native.serialize(app.wb), jsonCells = app.sheet.cells.size;
const jsonJs = await viaJs(/^io_open$/, () => openFile(BIG));
expect('big.json (' + jsonCells + ' cells) opens to the same workbook either way', OX.Native.serialize(app.wb) === jsonSnap);
timing('json open ' + base(BIG) + ' (' + jsonCells + ' cells)', jsonRust, jsonJs, jsonInside, jsonPage);
t0 = performance.now();
const deser = OX.Native.deserialize(OX.Native.serializeBytes(app.wb)); void deser;
log('  (the page\'s share of a Rust open: building the workbook from the document, ' + f(performance.now() - t0) + ' incl. serializing it)');
app.fileHandle = new OX.BigUI.NativeFileHandle(OUT);
t0 = performance.now();
expect('saved big.json through Rust', (await app.saveAs('json', 'out', true)) === true);
const jsonSave = performance.now() - t0, jsonSaveInside = S.last.rustMs;
app.fileHandle = new OX.BigUI.NativeFileHandle(OUT2);
t0 = performance.now();
await viaJs(/^io_prepare$/, () => app.saveAs('json', 'out2', true));
const jsonSaveJs = performance.now() - t0;
expect('both wrote the same bytes', same(await bytesOf(OUT), await bytesOf(OUT2)));
t0 = performance.now();
OX.FilePayload.build(app.wb, [app.sheet]);
log('  (the page\'s share of a Rust save: the workbook as a document, ' + f(performance.now() - t0) + ')');
timing('json save (' + jsonCells + ' cells)', jsonSave, jsonSaveJs, jsonSaveInside);
// a large .ods
const odsOpen = await openFile(BIGODS);
const odsInside = S.last.rustMs, odsPage = S.last.pageMs, odsSnap = snap(app.wb), odsCells = app.sheet.cells.size;
const odsJs = await viaJs(/^io_open$/, () => openFile(BIGODS));
expect('big.ods (' + odsCells + ' cells) opens to the same workbook either way', snap(app.wb) === odsSnap);
timing('ods open  ' + base(BIGODS) + ' (' + odsCells + ' cells)', odsOpen, odsJs, odsInside, odsPage);
app.fileHandle = new OX.BigUI.NativeFileHandle(OUT);
t0 = performance.now();
expect('saved big.ods as .ods through Rust (the read-back check: structure only above 300k cells)', (await app.saveAs('ods', 'out', true)) === true);
const odsSave = performance.now() - t0, odsSaveInside = S.last.rustMs;
app.fileHandle = new OX.BigUI.NativeFileHandle(OUT2);
t0 = performance.now();
await viaJs(/^io_prepare$/, () => app.saveAs('ods', 'out2', true));
const odsSaveJs = performance.now() - t0;
expect('both wrote the same package', odsParts(await bytesOf(OUT)) === odsParts(await bytesOf(OUT2)));
timing('ods save  (' + odsCells + ' cells)', odsSave, odsSaveJs, odsSaveInside);
// leave the placeholders valid for the next run (the app opens them at start)
await writeRaw(OUT, '[{"a": 1}]\n');
await writeRaw(OUT2, '[{"a": 1}]\n');
await writeRaw(RT, OX.ODS.write(OX.Workbook.create(1)));
log('stats ' + JSON.stringify({ open: S.open, save: S.save, import: S.import, fallbacks: S.fallbacks.length }));
log('DONE');
