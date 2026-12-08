// Workbook files read and written in Rust (legacy/ts/ui/rustio.ts, apps/desktop/src-tauri/src/fileio.rs), checked
// in the app through its real paths: File › Open, Save (to the file's handle), Data › Get Data, the JavaScript
// fallback when Rust fails inside, errors in the file, and timings against the JavaScript readers and writers.
// Every result is compared with what the JavaScript path gives in the same page.
//   python3 -I tests/io/make_app_files.py DIR
//   KANAKKU_APP=$PWD/target/release/desktop tests/app/run_app_check.sh DIR/data.csv tests/app/io_rust.js 600 \
//     DIR/records.json DIR/big.json DIR/out.json DIR/out2.json
const app = OX.app;
const T = window.__TAURI_INTERNALS__;
const invoke = (cmd, args) => T.invoke(cmd, args || {});
const expect = (what, ok) => { log((ok ? 'ok   ' : 'FAIL ') + what); if (!ok) throw new Error(what); };
const S = OX.RustIO && OX.RustIO.stats;
expect('Rust file I/O is installed', !!S);
{ const a = app.alert; app.alert = function (m) { log('alert: ' + m); return a.apply(this, arguments); }; }
const opened = [];
OX.events.on('saved', () => {});
{ const set = app.setWorkbook; app.setWorkbook = function (wb) { opened.push(wb.sheets[0] && wb.sheets[0].name); return set.apply(this, arguments); }; }
const byName = n => FILES.find(p => p.endsWith('/' + n));
const REC = byName('records.json'), BIG = byName('big.json'), OUT = byName('out.json'), OUT2 = byName('out2.json');
const base = p => p.split('/').pop();
const bytesOf = async p => new Uint8Array(await invoke('native_read_file', { path: p }));
const textOf = async p => OX.Utf8.decode(await bytesOf(p));
const writeRaw = async (p, text) => {
  const t = await invoke('native_write_open', { path: p });
  await T.invoke('native_write_chunk', OX.Utf8.encode(text), { headers: { 'x-token': String(t) } });
  await invoke('native_write_close', { token: t });
};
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
const until = async (what, fn, ms) => {
  const end = Date.now() + (ms || 60000);
  for (let i = 0; Date.now() < end; i++) {
    if (fn()) return;
    if (i % 40 === 39) log('waiting for ' + what + ': ' + JSON.stringify({ open: S.open, save: S.save, fallbacks: S.fallbacks, file: app.fileName, opened: opened }));
    await sleep(50);
  }
  throw new Error('timed out: ' + what);
};
/** File › Open through openPath (as Finder, the Dock and File › Open do); resolves once the workbook is shown. */
const openFile = async p => {
  const n = S.open.rust + S.open.js, t0 = performance.now(), was = app.wb;
  await OX.BigUI.openPath(app, p);
  await until('opening ' + base(p), () => S.open.rust + S.open.js > n && app.wb !== was && app.fileName === base(p).replace(/\.[^.]+$/, ''));
  return performance.now() - t0;
};

// the files on the command line open by themselves at start, through Rust
await until('the command-line files', () => S.open.rust + S.open.js >= FILES.length, 120000);
expect('the ' + FILES.length + ' JSON files given on the command line opened through Rust', S.open.rust === FILES.length && S.open.js === 0);
await sleep(300);

// ----- File › Open -----
await openFile(REC);
const want = jsOpen(await bytesOf(REC), base(REC));
expect('records.json opened as a JSON workbook', app.fileFormat === 'json' && app.fileHandle === null);
expect('the workbook is the one the JavaScript reader gives', OX.Native.serialize(app.wb) === OX.Native.serialize(want));
expect('with the same notes (' + JSON.stringify(app.wb.importWarnings) + ')', JSON.stringify(app.wb.importWarnings) === JSON.stringify(want.importWarnings) && want.importWarnings.length > 0);

// ----- Save to the file's handle, after typing formulas, dates and a spilling array -----
app.wb.tx('Typing', () => {
  app.wb.setInput(app.sheet, 6, 0, '=SUM(A2:A4)');
  app.wb.setInput(app.sheet, 6, 1, '3/4/2024');
  app.wb.setInput(app.sheet, 6, 2, '=SEQUENCE(1,3)');
  app.wb.setInput(app.sheet, 7, 0, '=1/0');
  app.wb.setInput(app.sheet, 7, 1, '12:30');
});
app.fileHandle = new OX.BigUI.NativeFileHandle(OUT);
let n = S.save.rust;
expect('Save wrote out.json through Rust', (await app.saveAs('json', 'out', true)) === true && S.save.rust === n + 1);
const jsText = OX.Utf8.decode(OX.JSONIO.toBytes(app.sheet, {}));
expect('the file is what the JavaScript writer writes (' + jsText.length + ' characters)', (await textOf(OUT)) === jsText);

// ----- Data › Get Data › From JSON (the panel is skipped: the chosen path is given) -----
const sheets = app.wb.sheets.length;
n = S.import.rust;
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
let alerted = null;
const alertWas = app.alert;
app.alert = msg => { alerted = msg; };
const errs = S.open.rust;
await OX.BigUI.openPath(app, OUT2);
await until('the error', () => alerted !== null, 10000);
app.alert = alertWas;
let jsErr = null;
try { OX.JSONIO.parse(await bytesOf(OUT2)); } catch (e) { jsErr = e.message; }
expect('a malformed file shows the JavaScript reader\'s message: ' + alerted, alerted === jsErr && S.open.rust === errs && S.fallbacks.length === 0);

// ----- the fallback: when Rust fails inside, the JavaScript path runs (and is counted) -----
OX.RustIO.failInside = /^io_(open|prepare)$/;
try {
  const js0 = S.open.js;
  await openFile(REC);
  expect('with Rust failing, File › Open used JavaScript', S.open.js === js0 + 1 && S.fallbacks.length === 1);
  expect('and gave the same workbook', OX.Native.serialize(app.wb) === OX.Native.serialize(want));
  app.fileHandle = new OX.BigUI.NativeFileHandle(OUT2);
  const s0 = S.save.js;
  expect('Save used JavaScript', (await app.saveAs('json', 'out2', true)) === true && S.save.js === s0 + 1 && S.fallbacks.length === 2);
  expect('and wrote the same file', (await textOf(OUT2)) === OX.Utf8.decode(OX.JSONIO.toBytes(app.sheet, {})));
} finally { OX.RustIO.failInside = null; }
log('fallbacks logged: ' + JSON.stringify(S.fallbacks));

// ----- timings: a large file, Rust against JavaScript, end to end in the page -----
const rustOpen = await openFile(BIG);
const cells = app.sheet.cells.size;
const rustInside = S.last.rustMs;
let t0 = performance.now();
const bigWb = jsOpen(await bytesOf(BIG), base(BIG));
const jsOpenMs = performance.now() - t0;
expect('big.json (' + cells + ' cells) opens to the same workbook either way', OX.Native.serialize(app.wb) === OX.Native.serialize(bigWb));
app.fileHandle = new OX.BigUI.NativeFileHandle(OUT);
t0 = performance.now();
expect('saved big.json through Rust', (await app.saveAs('json', 'out', true)) === true);
const rustSave = performance.now() - t0, rustSaveInside = S.last.rustMs;
t0 = performance.now();
const jsBytes = OX.JSONIO.toBytes(app.sheet, {});
const w = await new OX.BigUI.NativeFileHandle(OUT2).createWritable();
await w.write(jsBytes); await w.close();
const jsSave = performance.now() - t0;
expect('both wrote the same ' + jsBytes.length + ' bytes', (await textOf(OUT)) === (await textOf(OUT2)));
const f = x => x.toFixed(0) + ' ms';
log('TIMING json open  ' + base(BIG) + ' (' + cells + ' cells): Rust ' + f(rustOpen) + ' (in Rust ' + f(rustInside) + '), JavaScript ' + f(jsOpenMs) + ' -> ' + (jsOpenMs / rustOpen).toFixed(1) + 'x');
log('TIMING json save  (' + jsBytes.length + ' bytes): Rust ' + f(rustSave) + ' (in Rust ' + f(rustSaveInside) + '), JavaScript ' + f(jsSave) + ' -> ' + (jsSave / rustSave).toFixed(1) + 'x');
log('stats ' + JSON.stringify({ open: S.open, save: S.save, import: S.import }));
log('DONE');
