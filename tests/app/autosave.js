// AutoSave and recent files (legacy/ts/ui/autosave.ts, recent.ts; apps/desktop/src-tauri/src/recent.rs). Run on
// a small .xlsx in the scratch folder (tests/app/make_xlsx.py makes one): it opens as a workbook kept in a file,
// an edit is saved back to the file by itself, the file is listed in File › Recent, AutoSave off leaves the
// file alone, and the recent list opens only files on it.
const app = OX.app;
const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args || {});
const expect = (what, ok) => { log((ok ? 'ok   ' : 'FAIL ') + what); if (!ok) throw new Error(what); };
const name = EXPECTED.split(/[\\/]/).pop();
// the runner imports its file as a data table (a benchmark); the app was handed the file, so open it as a workbook
await sleep(1500);
await OX.BigUI.openPath(app, EXPECTED);
for (let i = 0; i < 100 && !(app.fileHandle && app.fileHandle.path === EXPECTED); i++) await sleep(100);
expect('the workbook opened from ' + name + ' with a handle to it', !!app.fileHandle && app.fileHandle.path === EXPECTED && app.fileFormat === 'xlsx');
const sw = document.getElementById('autosave-toggle');
expect('the title bar has an AutoSave switch, on', !!sw && sw.getAttribute('aria-checked') === 'true' && !sw.classList.contains('idle'));
let recent = [];
for (let i = 0; i < 50; i++) { recent = await invoke('recent_list'); if (recent.length) break; await sleep(100); }
expect('the file is listed in recent files (' + JSON.stringify(recent.map(x => x.name)) + ')', recent.length && recent[0].path === EXPECTED && recent[0].exists);

// an edit is saved back to the file a couple of seconds later
const read = async () => { let w = OX.XLSX.read(new Uint8Array(await invoke('native_read_file', { path: EXPECTED }))); if (w && w.then) w = await w; return w; };
const before = await read();
expect('the file holds 42 in A1', before.sheets[0].getValue(0, 0) === 42);
app.wb.tx('Typing', () => app.wb.setInput(app.sheet, 0, 0, '1234'));
expect('the edit is unsaved at first', app.dirty);
for (let i = 0; i < 60 && app.dirty; i++) await sleep(100);
expect('AutoSave saved it (status: ' + document.getElementById('save-status').textContent + ')', !app.dirty);
const after = await read();
expect('the file now holds 1234 in A1', after.sheets[0].getValue(0, 0) === 1234);

// off: edits stay unsaved
app.cmd('toggleAutosave');
expect('the switch shows off', sw.getAttribute('aria-checked') === 'false');
app.wb.tx('Typing', () => app.wb.setInput(app.sheet, 0, 0, '777'));
await sleep(3500);
expect('with AutoSave off the edit stays unsaved', app.dirty && (await read()).sheets[0].getValue(0, 0) === 1234);
app.cmd('toggleAutosave');
for (let i = 0; i < 60 && app.dirty; i++) await sleep(100);
expect('turned on again, it saves the waiting edit', !app.dirty && (await read()).sheets[0].getValue(0, 0) === 777);

// the recent list can only reopen files on it
let refused = '';
try { await invoke('recent_open', { path: '/etc/hosts' }); } catch (e) { refused = String(e); }
expect('a file not on the list is refused (' + refused + ')', /isn't in the recent files list/.test(refused));
refused = '';
try { await invoke('recent_note', { path: '/etc/hosts' }); } catch (e) { refused = String(e); }
expect('and one the user never chose can\'t be put on it', /wasn't chosen/.test(refused));
expect('a file on the list opens', (await invoke('recent_open', { path: EXPECTED })) === EXPECTED);
// File › Recent menu
expect('File › Recent lists it', OX.recentMenu(app).some(x => x.label === name));
log('DONE');
