/* Data integrity & persistence:
 *  - Save status in #save-status: Saved / Saving… / Unsaved changes / Autosaved / Recovered / Restored.
 *  - Autosave journal in IndexedDB ("opensheet-journal"): a base snapshot (sheet metadata + cell chunks) plus appended
 *    deltas holding the *current* state of the cells each transaction touched, so the cost of an autosave is
 *    proportional to the change, not to the workbook. Base snapshots are written in idle-time slices and compacted.
 *  - One journal per tab (session id + heartbeat); on startup, stale sessions with unsaved changes are offered for
 *    recovery (Recover / Discard). A legacy single-record autosave ("opensheet.autosave.v1") is migrated.
 *  - The desktop app has a window per workbook, each with its own journal: its first window brings back every
 *    session of the last run, a window each (OX.WindowStart, native.js), and a window closed while others stay
 *    open drops its session (end).
 *  - Export validation: .xlsx / .ods bytes are read back and compared (sheets, cell counts, a sample of values).
 *  - Compatibility notes: a small non-blocking side panel listing skipped or changed content after an import.
 * Replay model: entries are applied in sequence order from the base; a cell entry stores the cell as it was when the
 * entry was written, so replay is idempotent and chunks may interleave with deltas. Transactions with non-cell
 * operations (structural edits, sheet properties) write fresh metadata and schedule a new base snapshot. */
(function (OX) {
  'use strict';
  const DBN = 'opensheet-journal';
  const LEGACY_KEY = 'opensheet.autosave.v1';
  const STALE_MS = 25000, HEARTBEAT_MS = 8000, CHUNK = 20000, SYNC_BASE_LIMIT = 150000;

  // ---------- tiny IndexedDB layer ----------
  let dbp = null;
  function db() {
    if (dbp) return dbp;
    dbp = new Promise(function (res, rej) {
      if (typeof indexedDB === 'undefined') { rej(new Error('IndexedDB unavailable')); return; }
      const req = indexedDB.open(DBN, 1);
      req.onupgradeneeded = function () { const d = req.result; d.createObjectStore('heads'); d.createObjectStore('entries'); };
      req.onsuccess = function () { res(req.result); };
      req.onerror = function () { rej(req.error); };
      req.onblocked = function () { rej(new Error('IndexedDB blocked')); };
    });
    dbp.catch(function () { /* reported by callers */ });
    return dbp;
  }
  function run(stores, mode, fn) {
    return db().then(function (d) {
      return new Promise(function (res, rej) {
        const t = d.transaction(stores, mode);
        let out;
        try { out = fn(t); } catch (e) { rej(e); try { t.abort(); } catch (e2) { /* ignore */ } return; }
        t.oncomplete = function () { res(out && out.req ? out.req.result : out); };
        t.onerror = function () { rej(t.error); };
        t.onabort = function () { rej(t.error || new Error('aborted')); };
      });
    });
  }
  const range = function (sid, a, b) { return IDBKeyRange.bound([sid, a], [sid, b]); };
  const Store = {
    putEntries: function (sid, list, head) {
      return run(['entries', 'heads'], 'readwrite', function (t) {
        const es = t.objectStore('entries');
        list.forEach(function (e) { es.put(e.v, [sid, e.seq]); });
        if (head) t.objectStore('heads').put(head, sid);
      });
    },
    putHead: function (head) { return run(['heads'], 'readwrite', function (t) { t.objectStore('heads').put(head, head.sid); }); },
    heads: function () { return run(['heads'], 'readonly', function (t) { return { req: t.objectStore('heads').getAll() }; }); },
    entries: function (sid, a, b) { return run(['entries'], 'readonly', function (t) { return { req: t.objectStore('entries').getAll(range(sid, a, b)) }; }); },
    dropBefore: function (sid, seq) { return run(['entries'], 'readwrite', function (t) { t.objectStore('entries').delete(range(sid, 0, seq - 1)); }); },
    dropSession: function (sid) {
      return run(['entries', 'heads'], 'readwrite', function (t) { t.objectStore('entries').delete(range(sid, 0, Infinity)); t.objectStore('heads').delete(sid); });
    }
  };

  // ---------- cell / style encoding ----------
  function encValue(v) {
    if (v instanceof OX.FormulaError) return { e: v.code };
    if (typeof v === 'number' && !isFinite(v)) return { num: String(v) };
    return v;
  }
  function decValue(v) {
    if (v && typeof v === 'object') { if (v.e !== undefined) return OX.err(v.e); if (v.num !== undefined) return Number(v.num); }
    return v;
  }
  function plainStyle(s) { return JSON.parse(JSON.stringify(s)); }
  function cellsEntry(sheet, keys) {
    const st = [], sidx = new Map(), cs = new Array(keys.length);
    for (let i = 0; i < keys.length; i++) {
      const cell = sheet.cells.get(keys[i]);
      if (!cell) { cs[i] = null; continue; }
      const o = {};
      if (cell.f) o.f = OX.Formula.toString(cell.f);
      else if (cell.v !== undefined && cell.v !== null) o.v = encValue(cell.v);
      if (cell.s) { let k = sidx.get(cell.s); if (k === undefined) { k = st.length; st.push(plainStyle(cell.s)); sidx.set(cell.s, k); } o.s = k; }
      if (cell.n) o.n = cell.n;
      if (cell.q) o.q = 1;
      cs[i] = o;
    }
    return { t: 'cells', sh: sheet.id, k: keys, c: cs, st: st };
  }
  function applyCells(sheet, e) {
    const styles = (e.st || []).map(function (s) { return OX.Style.intern(s); });
    for (let i = 0; i < e.k.length; i++) {
      const o = e.c[i];
      if (!o) { sheet.cells.delete(e.k[i]); continue; }
      const cell = {};
      if (o.f !== undefined) { try { cell.f = OX.Formula.parse(o.f); } catch (err) { cell.v = '=' + o.f; cell.q = true; } }
      else if (o.v !== undefined) cell.v = decValue(o.v);
      if (o.s !== undefined && styles[o.s]) cell.s = styles[o.s];
      if (o.n) cell.n = o.n;
      if (o.q) cell.q = true;
      sheet.cells.set(e.k[i], cell);
    }
  }
  function metaEntry(wb) {
    const shell = Object.assign(Object.create(Object.getPrototypeOf(wb)), wb);
    shell.sheets = wb.sheets.map(function (sh) { return Object.assign(Object.create(Object.getPrototypeOf(sh)), sh, { cells: new Map(), spillMap: new Map() }); });
    return { t: 'meta', bytes: OX.Native.serializeBytes(shell), ids: wb.sheets.map(function (s) { return s.id; }), active: wb.activeSheet };
  }
  /** Rebuild a workbook from journal entries (in sequence order). */
  function rebuild(entries) {
    let wb = null, byId = new Map();
    entries.forEach(function (e) {
      if (!e) return;
      if (e.t === 'meta') {
        const nwb = OX.Native.deserialize(e.bytes);
        const nmap = new Map();
        nwb.sheets.forEach(function (sh, i) {
          const id = e.ids[i];
          const old = byId.get(id);
          if (old) sh.cells = old.cells;
          nmap.set(id, sh);
        });
        if (e.active >= 0 && e.active < nwb.sheets.length) nwb.activeSheet = e.active;
        wb = nwb; byId = nmap;
      } else if (e.t === 'reset') { const sh = byId.get(e.sh); if (sh) sh.cells = new Map(); }
      else if (e.t === 'cells') { const sh = byId.get(e.sh); if (sh) applyCells(sh, e); }
      else if (e.t === 'legacy') { wb = OX.Native.deserialize(e.bytes); byId = new Map(); }
    });
    if (!wb) throw new Error('The recovery data is incomplete.');
    wb.sheets.forEach(function (sh) { sh.invalidateExtents(); });
    wb.undoStack = []; wb.redoStack = [];
    wb.version++;
    wb.recalc();
    return wb;
  }
  function contentCount(wb) { let n = 0; wb.sheets.forEach(function (sh) { n += sh.cells.size; }); return n; }

  // ---------- journal session ----------
  const J = {
    sid: 'S' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
    app: null, wb: null, seq: 0, baseSeq: null, ok: true,
    pending: new Map(),        // sheet id -> Set(keys)
    cellsRef: new Map(),       // sheet id -> cells Map identity at the last base/reset
    needMeta: false, needBase: false, base: null, timer: null, firstChange: 0, writing: Promise.resolve(),
    lastActive: -1, startedAt: Date.now()
  };
  function head(extra) {
    const app = J.app;
    return Object.assign({ sid: J.sid, seq: J.seq, baseSeq: J.baseSeq, fileName: app.fileName, fileFormat: app.fileFormat, filePath: app.fileHandle && app.fileHandle.path || null, dirty: !!app.dirty, alive: Date.now(), t: Date.now(), cells: J.wb ? contentCount(J.wb) : 0 }, extra || {});
  }
  function write(list, withHead) {
    if (!J.ok) return Promise.resolve();
    const items = list.map(function (v) { return { seq: ++J.seq, v: v }; });
    const hd = withHead ? head() : null;
    J.writing = J.writing.then(function () { return Store.putEntries(J.sid, items, hd); }).catch(function (e) { storageFailed(e); });
    return J.writing;
  }
  function storageFailed(e) {
    if (!J.ok) return;
    J.ok = false;
    console.warn('Autosave unavailable', e);
    setStatus('error');
    if (J.app) J.app.toast('Autosave is unavailable in this browser (' + (e && e.name || 'storage error') + '). Save your file regularly.');
  }
  function trackSheet(sh) { J.cellsRef.set(sh.id, sh.cells); }
  /** Start a new base snapshot. Small workbooks are written at once; large ones in idle-time slices. */
  function startBase() {
    if (!J.ok || !J.wb) return;
    const wb = J.wb;
    const startSeq = J.seq + 1;
    const total = contentCount(wb);
    J.needBase = false; J.needMeta = false;
    J.pending.clear();
    const queue = [];   // [{sheet, keys}]
    const list = [metaEntry(wb)];
    J.lastActive = wb.activeSheet;
    wb.sheets.forEach(function (sh) {
      list.push({ t: 'reset', sh: sh.id });
      trackSheet(sh);
      queue.push({ sheet: sh, keys: Array.from(sh.cells.keys()), pos: 0 });
    });
    const token = J.base = { startSeq: startSeq };
    if (total <= SYNC_BASE_LIMIT) {
      queue.forEach(function (q) { for (let p = 0; p < q.keys.length; p += CHUNK) list.push(cellsEntry(q.sheet, q.keys.slice(p, p + CHUNK))); });
      write(list).then(function () { if (J.base === token) finishBase(token); });
      return;
    }
    // reset entries + meta first, then chunks as the browser is idle
    write(list);
    const idle = window.requestIdleCallback || function (fn) { return setTimeout(function () { fn({ timeRemaining: function () { return 12; } }); }, 16); };
    const step = function (deadline) {
      if (J.base !== token || J.wb !== wb) return;   // superseded
      const t0 = Date.now();
      const out = [];
      while (queue.length && (Date.now() - t0 < 14) && (!deadline || deadline.timeRemaining() > 2 || out.length === 0)) {
        const q = queue[0];
        if (q.sheet.cells !== J.cellsRef.get(q.sheet.id)) { startBase(); return; } // structural change meanwhile: restart
        out.push(cellsEntry(q.sheet, q.keys.slice(q.pos, q.pos + CHUNK)));
        q.pos += CHUNK;
        if (q.pos >= q.keys.length) queue.shift();
      }
      if (out.length) write(out);
      if (queue.length) idle(step, { timeout: 500 });
      else J.writing.then(function () { if (J.base === token) finishBase(token); });
    };
    idle(step, { timeout: 200 });
  }
  function finishBase(token) {
    const old = J.baseSeq;
    J.baseSeq = token.startSeq;
    J.base = null;
    J.writing = J.writing.then(function () { return Store.putHead(head()); }).then(function () { if (old !== null || token.startSeq > 1) return Store.dropBefore(J.sid, token.startSeq); }).catch(storageFailed);
    if (J.app && J.app.dirty) setStatus('autosaved'); else if (J.app && J.app.fileFormat) setStatus('saved');
  }
  /** Workbook change: remember touched keys (current state is read at flush time). */
  function onChange(evt) {
    const wb = J.wb;
    if (!wb) return;
    const tx = evt && evt.label === 'undo' ? wb.redoStack[wb.redoStack.length - 1] : wb.undoStack[wb.undoStack.length - 1];
    if (tx) {
      tx.cells.forEach(function (rec) {
        let s = J.pending.get(rec.sheet.id);
        if (!s) { s = new Set(); J.pending.set(rec.sheet.id, s); }
        s.add(rec.key);
      });
      if (tx.ops.length) { J.needMeta = true; J.needBase = true; }
    }
    if (!J.firstChange) J.firstChange = Date.now();
    setStatus('unsaved');
    schedule();
  }
  function schedule() {
    clearTimeout(J.timer);
    // debounce, but never postpone a flush by more than 5 s while the user keeps typing
    const wait = Math.max(0, Math.min(700, 5000 - (Date.now() - (J.firstChange || Date.now()))));
    J.timer = setTimeout(flush, wait);
  }
  /** Write pending deltas now (cheap: proportional to the number of touched cells). */
  function flush() {
    clearTimeout(J.timer);
    J.timer = null;
    J.firstChange = 0;
    const wb = J.wb, app = J.app;
    if (!wb || !J.ok || !OX.Native) return;
    if (J.baseSeq === null && !J.base) { startBase(); return; }
    const list = [];
    let structural = J.needBase;
    wb.sheets.forEach(function (sh) { if (J.cellsRef.get(sh.id) !== sh.cells) structural = true; });
    if (structural) { startBase(); return; }
    if (J.needMeta || wb.activeSheet !== J.lastActive) { list.push(metaEntry(wb)); J.needMeta = false; J.lastActive = wb.activeSheet; }
    J.pending.forEach(function (keys, id) {
      const sh = wb.sheetById(id);
      if (!sh) return;
      const arr = Array.from(keys);
      for (let p = 0; p < arr.length; p += CHUNK) list.push(cellsEntry(sh, arr.slice(p, p + CHUNK)));
    });
    J.pending.clear();
    write(list, true).then(function () { if (J.ok) setStatus(app.dirty ? 'autosaved' : (app.fileFormat ? 'saved' : '')); });
  }
  /** Flush now and resolve once everything is written (pending deltas, a base snapshot in progress), or after
   * maxMs. Used before the desktop app quits. Also marks this session closed. */
  function settle(maxMs) {
    const until = Date.now() + (maxMs || 3000);
    flush();
    return new Promise(function (resolve) {
      (function wait() {
        if ((J.base || J.timer) && Date.now() < until) { if (!J.base) flush(); setTimeout(wait, 30); return; }
        J.writing.then(function () {
          if (J.ok && J.baseSeq !== null) return Store.putHead(head({ alive: 0 }));
        }).catch(function () { /* ignore */ }).then(resolve);
      })();
    });
  }
  function heartbeat() {
    if (!J.ok || !J.app || J.baseSeq === null) return;
    Store.putHead(head()).catch(function () { /* transient */ });
  }

  // ---------- status indicator ----------
  const STATUS = {
    '': ['', ''],
    saved: ['Saved', 'All changes are saved to the file.'],
    saving: ['Saving…', 'Saving to the file.'],
    unsaved: ['Unsaved changes', 'You have changes that are not saved to a file yet.'],
    autosaved: ['Backed up', 'Your changes are backed up on this computer in case the app closes unexpectedly. Save to keep them in a file.'],
    recovered: ['Recovered', 'Unsaved changes from a previous session were recovered. Save them to a file to keep them.'],
    restored: ['Restored', 'Your previous session was restored.'],
    error: ['Autosave off', 'Autosave is unavailable in this browser. Save your file regularly.']
  };
  let curStatus = '';
  function setStatus(state) {
    const el = document.getElementById('save-status');
    if (!el) return;
    // "recovered" sticks until the next save; edits after a recovery are still unsaved
    if (curStatus === 'recovered' && (state === 'autosaved' || state === 'unsaved')) state = 'recovered';
    if (curStatus === 'error' && state !== 'saved' && state !== 'saving') state = 'error';
    curStatus = state;
    const s = STATUS[state] || STATUS[''];
    el.dataset.state = state;
    el.textContent = s[0];
    el.title = s[1];
    el.setAttribute('aria-label', s[0] ? 'Save status: ' + s[0] : '');
  }

  // ---------- compatibility notes panel ----------
  let lastNotes = null;
  function showNotes(title, notes, source) {
    notes = (notes || []).filter(Boolean);
    if (!notes.length) return;
    lastNotes = { title: title, notes: notes, source: source };
    OX.Panels.open('compat-notes', { title: 'Compatibility Notes', width: 340, render: function (body) {
      body.appendChild(OX.h('p.compat-lead', title));
      const list = OX.h('ul.compat-list', { 'aria-label': 'Compatibility notes' });
      const shown = notes.slice(0, 200);
      shown.forEach(function (n) { list.appendChild(OX.h('li', n)); });
      body.appendChild(list);
      if (notes.length > shown.length) body.appendChild(OX.h('p.hint', (notes.length - shown.length) + ' more note(s) are listed in the browser console.'));
      body.appendChild(OX.h('p.hint', 'Nothing was dropped silently: everything listed here was skipped or changed during ' + (source || 'the import') + '.'));
      const copy = OX.h('button.btn', { type: 'button', onclick: function () {
        const text = title + '\n' + notes.map(function (n) { return '- ' + n; }).join('\n');
        if (navigator.clipboard) navigator.clipboard.writeText(text).then(function () { OX.announce('Notes copied'); }, function () { /* ignore */ });
      } }, 'Copy Notes');
      body.appendChild(OX.h('div.btn-row', copy));
    } });
    console.warn(title, notes);
    OX.announce(notes.length + ' compatibility note' + (notes.length === 1 ? '' : 's') + '. See the Compatibility Notes panel.');
  }

  // ---------- export validation ----------
  function sameValue(a, b) {
    if (a === b) return true;
    if (a === null || a === undefined) return b === null || b === undefined || b === '';
    if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a));
    if (a instanceof OX.FormulaError) return b instanceof OX.FormulaError && a.code === b.code;
    return false;
  }
  function show(v) { return v instanceof OX.FormulaError ? v.code : JSON.stringify(v); }
  /** Read exported bytes back and compare with the workbook. -> {ok, issues, checked, structureOnly} */
  function validateExport(wb, fmt, bytes) {
    const issues = [];
    let total = 0;
    wb.sheets.forEach(function (sh) { sh.cells.forEach(function (c) { if (OX.cellHasContent(c)) total++; }); });
    try {
      if (total > 300000) {
        // structure-only check for very large workbooks (a full read-back would double the save time)
        const z = OX.Zip.read(bytes, { lazy: true });
        const names = Object.keys(z);
        if (fmt === 'xlsx') {
          const ws = names.filter(function (n) { return /^xl\/worksheets\/sheet\d+\.xml$/.test(n); }).length;
          if (!z['xl/workbook.xml']) issues.push('The workbook part is missing.');
          if (ws !== wb.sheets.length) issues.push('Expected ' + wb.sheets.length + ' worksheets, found ' + ws + '.');
        } else if (fmt === 'ods') {
          if (names[0] !== 'mimetype') issues.push('The mimetype entry is not first.');
          if (!z['content.xml']) issues.push('content.xml is missing.');
        }
        return { ok: !issues.length, issues: issues, checked: 0, structureOnly: true };
      }
      const back = fmt === 'xlsx' ? OX.XLSX.read(bytes, { recalc: false }) : OX.ODS.read(bytes, { recalc: false });
      if (back.sheets.length !== wb.sheets.length) issues.push('Expected ' + wb.sheets.length + ' sheets, the file has ' + back.sheets.length + '.');
      let checked = 0;
      wb.sheets.forEach(function (sh, i) {
        const bs = back.sheets[i];
        if (!bs) return;
        if (bs.name !== sh.name) issues.push('Sheet "' + sh.name + '" is named "' + bs.name + '" in the file.');
        const keys = [];
        sh.cells.forEach(function (c, k) { if (OX.cellHasContent(c)) keys.push(k); });
        let n2 = 0;
        bs.cells.forEach(function (c) { if (OX.cellHasContent(c)) n2++; });
        if (n2 !== keys.length) issues.push(sh.name + ': ' + keys.length + ' cells with content, the file has ' + n2 + '.');
        const step = Math.max(1, Math.floor(keys.length / 400));
        for (let j = 0; j < keys.length && issues.length < 40; j += step) {
          const k = keys[j], a = sh.cells.get(k), b = bs.cells.get(k);
          const where = sh.name + '!' + OX.addr(Math.floor(k / 16384), k % 16384);
          checked++;
          if (!b) { issues.push(where + ' is empty in the file.'); continue; }
          if (a.f) {
            const fa = OX.Formula.toString(a.f), fb = b.f ? OX.Formula.toString(b.f) : null;
            if (fa.toUpperCase() !== String(fb).toUpperCase()) issues.push(where + ': formula =' + fa + (fb ? ' was written as =' + fb : ' was not kept') + '.');
          } else if (!sameValue(a.v, b.v)) issues.push(where + ': ' + show(a.v) + ' was written as ' + show(b.v) + '.');
        }
      });
      return { ok: !issues.length, issues: issues, checked: checked, structureOnly: false };
    } catch (e) {
      return { ok: false, issues: ['The file could not be read back: ' + (e.message || e)], checked: 0 };
    }
  }
  /** Ask before saving a file that failed validation. */
  function confirmExport(app, fmt, result, proceed) {
    const h = OX.h;
    const list = h('ul.compat-list', result.issues.slice(0, 10).map(function (s) { return h('li', s); }));
    OX.Dialogs.dialog({ title: 'Check the exported file', width: 520, body: [
      h('p', 'The ' + fmt.toUpperCase() + ' file was read back after export and does not fully match your workbook:'), list,
      result.issues.length > 10 ? h('p.hint', (result.issues.length - 10) + ' more difference(s) are listed in the browser console.') : null,
      h('p.hint', 'Your workbook itself is unchanged. To keep everything, also save a copy as .osheet (lossless).')],
    buttons: [{ label: 'Cancel' }, { label: 'Save Anyway', primary: true, action: function () { proceed(); } }] });
    console.warn('Export validation', result.issues);
  }

  // ---------- startup / recovery ----------
  function ago(t) {
    const s = Math.round((Date.now() - t) / 1000);
    if (s < 90) return 'moments ago';
    if (s < 3600) return Math.round(s / 60) + ' minutes ago';
    if (s < 86400 * 2) return new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) + (s > 86400 ? ' yesterday' : ' today');
    return new Date(t).toLocaleString();
  }
  function loadCandidate(c) {
    if (c.legacy) return Promise.resolve(OX.Native.deserialize(c.rec.json));
    return Store.entries(c.head.sid, c.head.baseSeq, c.head.seq).then(rebuild);
  }
  function adopt(app, c, wb, state) {
    J.adopt = c.legacy ? null : c.head;
    app.fileName = c.head.fileName || 'Book1';
    app.fileFormat = c.head.fileFormat || null;
    app.setWorkbook(wb);
    app.dirty = !!c.head.dirty;
    app.updateTitle();
    setStatus(state);
    // the file it came from (desktop: through the recent files list, the only way to reach it again)
    if (c.head.filePath && OX.Recent) OX.Recent.reattach(app, c.head.filePath);
    if (c.legacy) { OX.Store.del(LEGACY_KEY).catch(function () { /* ignore */ }); J.needBase = true; flush(); }
  }
  function discard(c) {
    if (c.legacy) return OX.Store.del(LEGACY_KEY).catch(function () { /* ignore */ });
    return Store.dropSession(c.head.sid).catch(function () { /* ignore */ });
  }
  /** onNone: called when the last one is discarded (a desktop window opened only for it then closes). */
  function recoveryPrompt(app, list, onNone) {
    const c = list[0];
    if (!c) { if (onNone) onNone(); return; }
    const h = OX.h;
    const name = c.head.fileName || 'Book1';
    const more = list.length - 1;
    OX.Dialogs.dialog({ title: 'Recover unsaved changes?', width: 460, body: [
      h('p', 'Kanakku closed before your changes to “' + name + '” were saved to a file.'),
      h('p.hint', 'Last change ' + ago(c.head.t) + (c.head.cells ? ' · ' + c.head.cells.toLocaleString() + ' cells' : '') + (more ? ' · ' + more + ' other unsaved session(s) will be offered next.' : '')),
      h('p.hint', 'Discard permanently deletes this recovery copy.')],
    buttons: [
      { label: 'Discard', action: function () { discard(c).then(function () { recoveryPrompt(app, list.slice(1), onNone); }); } },
      { label: 'Recover', primary: true, action: function () {
        loadCandidate(c).then(function (wb) {
          adopt(app, c, wb, 'recovered');
          app.toast('Recovered unsaved changes to “' + name + '”. Save them to a file to keep them.');
          OX.announce('Unsaved changes recovered');
        }).catch(function (e) { console.error(e); app.alert('The changes could not be recovered: ' + (e.message || e)); });
      } }] });
  }
  // a session whose tab has not sent a heartbeat for this long is considered closed or crashed
  function staleMs() {
    let v = OX.Settings.get('journalStaleMs', STALE_MS);
    try { const q = new URLSearchParams(location.search).get('journalStaleMs'); if (q) v = +q; } catch (e) { /* ignore */ }
    return Math.max(1000, +v || STALE_MS);
  }
  function startup(app) {
    J.app = app;
    setStatus('');
    // Same-tab continuity: a reload keeps sessionStorage, so this tab's previous session is recognised at once
    // (its "closing" heartbeat may not have been written before the page unloaded).
    let prevSid = null;
    try { prevSid = sessionStorage.getItem('opensheet.journal.sid'); sessionStorage.setItem('opensheet.journal.sid', J.sid); } catch (e) { prevSid = null; }
    const legacy = OX.Store ? OX.Store.get(LEGACY_KEY).catch(function () { return null; }) : Promise.resolve(null);
    const heads = Store.heads().catch(function (e) { storageFailed(e); return []; });
    // the desktop app: what this window restores (books.rs), {restore: 'all' | sid} or {}; null in a browser
    const start = OX.WindowStart ? OX.WindowStart.catch(function () { return null; }) : Promise.resolve(null);
    J.ready = Promise.all([heads, legacy, start]).then(function (res) {
      const now = Date.now();
      const ws = res[2];
      // The desktop app runs once: when its first window starts, every earlier session is over, even one that was
      // quit a moment ago without writing its closing heartbeat.
      const single = !!OX.SINGLE_WINDOW;
      let cands = (res[0] || []).filter(function (hd) { return hd && hd.sid !== J.sid && hd.baseSeq !== null && hd.baseSeq !== undefined && (single || hd.sid === prevSid || now - (hd.alive || 0) > staleMs()); })
        .map(function (hd) { return { head: hd }; });
      const rec = res[1];
      if (rec && rec.json && (!ws || ws.restore === 'all')) cands.push({ legacy: true, rec: rec, head: { fileName: rec.fileName, fileFormat: rec.fileFormat, dirty: !!rec.dirty, t: rec.t || 0 } });
      // sessions that never got a base are useless: clean them up
      (res[0] || []).forEach(function (hd) { if (hd && hd.sid !== J.sid && (hd.baseSeq === null || hd.baseSeq === undefined) && now - (hd.alive || 0) > staleMs()) Store.dropSession(hd.sid).catch(function () { /* ignore */ }); });
      cands.sort(function (a, b) { return (b.head.t || 0) - (a.head.t || 0); });
      let onNone = null;
      if (ws) {
        if (ws.restore === 'all') {
          // the first window: the latest session comes back here, every other one in a window of its own
          const others = cands.filter(function (c, i) { return i > 0 && !c.legacy; });
          others.forEach(function (c) { ws.open(c.head.sid); });
          cands = cands.filter(function (c) { return others.indexOf(c) < 0; });
        } else if (ws.restore) {
          // a window opened for one session: it closes if that session is gone or discarded
          cands = cands.filter(function (c) { return c.head.sid === ws.restore; });
          onNone = ws.close;
          if (!cands.length) { onNone(); return; }
        } else {
          // a new window, or a reload of one: only its own session (the other windows are working)
          cands = cands.filter(function (c) { return c.head.sid === prevSid; });
        }
      }
      // In the desktop app a session with no cells in its regular sheets (only data tables, whose data is
      // stored on disk already) has nothing to lose: restore it without asking.
      const dirty = cands.filter(function (c) { return c.head.dirty && !(single && !c.head.cells); });
      if (app.dirty) return;   // the user already started working
      // the desktop app restarted for an update: the latest session, saved or not, comes back without asking
      const updated = window.__kanakkuAfterUpdate;
      if (updated && cands.length) {
        const last = cands[0], rest = dirty.filter(function (c) { return c !== last; });
        return loadCandidate(last).then(function (wb) {
          if (app.dirty) return;
          adopt(app, last, wb, last.head.dirty ? 'recovered' : 'restored');
          if (rest.length) recoveryPrompt(app, rest);
          cands.slice(1).filter(function (c) { return rest.indexOf(c) < 0; }).forEach(discard);
        }).catch(function (e) { console.warn('Session restore after the update failed', e); if (dirty.length) recoveryPrompt(app, dirty); });
      }
      if (dirty.length) { recoveryPrompt(app, dirty, onNone); return; }
      const clean = cands[0];
      if (!clean) return;
      return loadCandidate(clean).then(function (wb) {
        if (app.dirty) return;
        adopt(app, clean, wb, 'restored');
        cands.slice(1).forEach(discard);
        app.toast(ws ? 'Restored “' + app.fileName + '” from your previous session.' : 'Restored your previous session. Use File › New to start fresh.');
      }).catch(function (e) { console.warn('Session restore failed', e); });
    }).catch(function (e) { console.warn('Session restore failed', e); });
    setInterval(heartbeat, HEARTBEAT_MS);
    const bye = function () { flush(); if (J.ok && J.baseSeq !== null) Store.putHead(head({ alive: 0 })).catch(function () { /* ignore */ }); };
    window.addEventListener('pagehide', bye);
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') flush(); else heartbeat(); });
  }
  /** A workbook was loaded into the app (new, opened, recovered). */
  function onWorkbook(app, wb, initial) {
    J.app = app;
    if (J.wb === wb) return;
    J.wb = wb;
    J.pending.clear(); J.cellsRef.clear();
    J.base = null; J.needMeta = false; J.needBase = false;
    wb.on(onChange);
    if (J.adopt) {
      // continue the recovered session's journal
      const hd = J.adopt; J.adopt = null;
      const oldSid = J.sid;
      J.sid = hd.sid; J.seq = hd.seq; J.baseSeq = hd.baseSeq;
      wb.sheets.forEach(trackSheet);
      J.lastActive = wb.activeSheet;
      // A rebuilt workbook's sheets have this start's ids, not the ids the journal knows them by (they count from
      // 1 on every start): a metadata entry alone would file the cells under sheets the next replay can't find,
      // and a second recovery would come back empty. A fresh base snapshot writes everything under the new ids.
      J.needBase = true;
      Store.dropSession(oldSid).catch(function () { /* ignore */ });
      heartbeat();
      setTimeout(function () { if (J.wb === wb && J.needBase) flush(); }, 50);
      return;
    }
    // previous session content is replaced: start this session's journal over
    const hadBase = J.baseSeq !== null;
    J.baseSeq = null;
    if (hadBase) J.writing = J.writing.then(function () { return Store.dropSession(J.sid); }).catch(function () { /* ignore */ });
    if (!initial && wb.sheets.some(function (s) { return s.cells.size; })) setTimeout(function () { if (J.wb === wb && J.baseSeq === null && !J.base) startBase(); }, 50);
  }
  function onSaved(app) {
    setStatus('saved');
    curStatus = 'saved';
    if (J.ok && J.baseSeq !== null) Store.putHead(head()).catch(function () { /* ignore */ });
  }
  function discardCurrent() {
    J.baseSeq = null; J.base = null; J.pending.clear();
    J.writing = J.writing.then(function () { return Store.dropSession(J.sid); }).catch(function () { /* ignore */ });
  }
  /** The desktop app closes this window while others stay open: its session is dropped and nothing more is
   * written (not even as the page goes). Resolves once the session is gone. */
  function end() {
    clearTimeout(J.timer);
    J.timer = null; J.firstChange = 0;
    J.base = null; J.baseSeq = null; J.pending.clear();
    J.ok = false;
    const sid = J.sid;
    J.writing = J.writing.then(function () { return Store.dropSession(sid); }).catch(function () { /* ignore */ });
    return J.writing;
  }

  OX.Persistence = {
    startup: startup, onWorkbook: onWorkbook, onSaved: onSaved, flush: flush, settle: settle,
    /** Resolves once the startup restore has finished (or found nothing to restore). */
    ready: function () { return J.ready || Promise.resolve(); }, schedule: schedule, setStatus: setStatus,
    status: function () { return curStatus; }, discardCurrent: discardCurrent, end: end,
    validateExport: validateExport, confirmExport: confirmExport, showNotes: showNotes,
    rebuild: rebuild, session: function () { return { sid: J.sid, seq: J.seq, baseSeq: J.baseSeq, ok: J.ok, basing: !!J.base }; },
    whenIdle: function () { return J.writing; },
    _store: Store
  };

  OX.events.on('init', function (app) {
    OX.CommandRegistry.register({ id: 'compatNotes', label: 'Show Compatibility Notes', category: 'File', keywords: 'import warnings skipped unsupported content notes', enabled: function () { return !!lastNotes; },
      run: function () { if (lastNotes) showNotes(lastNotes.title, lastNotes.notes, lastNotes.source); } });
    void app;
  });
})(globalThis.OX = globalThis.OX || {});
