/* Native data-table engine (desktop app only). In the Tauri desktop app, data tables are imported and read by
 * the Rust engine (apps/desktop/src-tauri/src/engine.rs) instead of the JavaScript worker:
 *   - Import Large File opens the system file panel and imports the file natively (all cores, ~10x faster),
 *     reusing the stored table when the same file is imported again unchanged;
 *   - reads, the status bar, column names/formats/widths/styles run natively.
 * Tables imported earlier by the JavaScript engine keep working through it (routed by table id: native ids
 * start with "n-"). Sort, filter, find, replace, export, cell editing, inserting/deleting rows and columns and
 * calculated columns run natively too. What the native engine doesn't have (CSV export to a browser stream: the
 * desktop app writes files directly) says so plainly instead of failing or falling back silently.
 * In a browser this file does nothing. */
(function (OX) {
  'use strict';
  const TAURI = typeof window !== 'undefined' && window.__TAURI_INTERNALS__;
  if (!TAURI || !OX.BigUI) return;
  // keep the last warnings/errors from startup on, for diagnosing the installed app (KANAKKU_DIAG prints them)
  const early = window.__kanakkuLog = [];
  ['warn', 'error'].forEach(function (k) {
    const orig = console[k];
    console[k] = function () {
      try { early.push(k + ': ' + Array.from(arguments).map(function (a) { return a instanceof Error ? a.name + ': ' + a.message : (typeof a === 'object' ? JSON.stringify(a) : String(a)); }).join(' ')); if (early.length > 50) early.shift(); } catch (e) { /* ignore */ }
      return orig.apply(console, arguments);
    };
  });
  const BigUI = OX.BigUI;
  OX.SINGLE_WINDOW = true;   // one window: any earlier autosave session is over (see persistence.js startup)
  const invoke = function (cmd, args, opts) { return TAURI.invoke(cmd, args || {}, opts); };
  const isNativeId = function (id) { return typeof id === 'string' && id.indexOf('n-') === 0; };
  const ERRORS = ['#NULL!', '#DIV/0!', '#VALUE!', '#REF!', '#NAME?', '#NUM!', '#N/A', '#SPILL!', '#CALC!', '#GETTING_DATA'];
  const NOT_YET_TEXT = 'isn\'t in the new fast engine yet — it arrives with the formula engine.';

  function notYet(what) {
    const e = new Error(what + ' ' + NOT_YET_TEXT);
    e.name = 'NotYetNative';
    return e;
  }
  function toError(e) { return e instanceof Error ? e : new Error(String(e)); }

  /** Native payload {row0, count, col0, cols:[{t, v, s}]} -> {row0, values[i][j]} (same as the JS client). */
  function rowsFromNative(p) {
    const n = p.count, cols = p.cols, nc = cols.length;
    const values = new Array(n);
    for (let i = 0; i < n; i++) values[i] = new Array(nc);
    for (let j = 0; j < nc; j++) {
      const t = cols[j].t, v = cols[j].v, s = cols[j].s;
      for (let i = 0; i < n; i++) {
        let x;
        switch (t[i]) {
          case 1: x = typeof v[i] === 'string' ? Number(v[i]) : v[i]; break;
          case 2: x = s[i]; break;
          case 3: x = v[i] !== 0; break;
          case 4: x = { e: (OX.ERRORS || ERRORS)[v[i]] }; break;
          default: x = null;
        }
        values[i][j] = x;
      }
    }
    return { row0: p.row0, values: values };
  }

  class NativeTable {
    constructor(id) { this.id = id; this.native = true; }
    info() { return invoke('native_info', { id: this.id }).catch(function (e) { throw toError(e); }); }
    getRows(row0, count, col0, col1) {
      return invoke('native_rows', { id: this.id, row0: row0, count: count, col0: col0 || 0, col1: col1 === undefined || col1 === null ? 1e9 : col1 })
        .then(rowsFromNative, function (e) { throw toError(e); });
    }
    aggregate(col, row0, row1) {
      return invoke('native_aggregate', { id: this.id, col: col, row0: row0 || 0, row1: row1 === undefined ? 4e15 : row1 })
        .then(function (a) { return { sum: a.sum, count: a.count, numCount: a.numCount, min: a.min, max: a.max }; }, function (e) { throw toError(e); });
    }
    setColumnProps(col, props) { return invoke('native_set_column_props', { id: this.id, col: col, props: props || {} }).catch(function (e) { throw toError(e); }); }
    /** Runs a native background job (sort/filter), reporting progress and honouring the abort signal. */
    _job(startCmd, args, opts) {
      opts = opts || {};
      return invoke(startCmd, args).then(function (job) {
        return new Promise(function (resolve, reject) {
          if (opts.signal) opts.signal.addEventListener('abort', function () { invoke('native_import_cancel', { job: job }); });
          (function poll() {
            invoke('native_import_poll', { job: job }).then(function (st) {
              if (st.done) {
                if (!st.error) { resolve(st.info); return; }
                const e = new Error(st.error);
                if (/cancel/i.test(st.error)) e.name = 'AbortError';
                reject(e);
                return;
              }
              if (opts.onProgress && st.total) opts.onProgress({ phase: opts.phase, done: st.bytes, total: st.total });
              setTimeout(poll, 80);
            }, function (e) { reject(toError(e)); });
          })();
        });
      }, function (e) { throw toError(e); });
    }
    sort(keys, opts) {
      const k = (keys || []).map(function (x) { return { col: x.col, asc: x.asc !== false }; });
      return this._job('native_sort_start', { id: this.id, keys: k }, Object.assign({ phase: 'sort' }, opts));
    }
    /** Filters by displayed text: numbers in non-General columns are formatted here, as the grid shows them. */
    async filter(filters, opts) {
      const f = filters && Object.keys(filters).length ? filters : null;
      let needs;
      try { needs = await invoke('native_filter_needs', { id: this.id, filters: f }); } catch (e) { throw toError(e); }
      let displays = null;
      const cols = Object.keys(needs || {});
      if (cols.length) {
        const info = await this.info();
        displays = {};
        cols.forEach(function (c) { const nf = info.cols[c].nf; displays[c] = needs[c].map(function (v) { return [v, OX.NumFmt.format(v, nf).text]; }); });
      }
      return this._job('native_filter_start', { id: this.id, filters: f, displays: displays }, Object.assign({ phase: 'filter' }, opts));
    }
    /** Values for the filter menu: {values: [{display, count}], truncated}. */
    async distinct(col, limit) {
      let r;
      try { r = await invoke('native_distinct', { id: this.id, col: col, limit: limit === undefined ? 10000 : limit }); } catch (e) { throw toError(e); }
      if (!r.values.some(function (v) { return v.display === null; })) {
        return { values: r.values.map(function (v) { return { display: v.display, count: v.count }; }), truncated: r.truncated };
      }
      // numbers in a column with a number format: format them and merge equal texts
      const nf = (await this.info()).cols[col].nf;
      const out = [], seen = new Map();
      r.values.forEach(function (v) {
        const d = v.display !== null ? v.display : OX.NumFmt.format(v.num, nf).text;
        const key = d.toLowerCase(), e = seen.get(key);
        if (e) e.count += v.count; else { const n = { display: d, count: v.count }; seen.set(key, n); out.push(n); }
      });
      return { values: out, truncated: r.truncated };
    }
    /** Displayed text of numbers in columns with a number format, as the grid shows them (find and export
     * compare and write displayed text). Cached per table and set of formats. */
    async displays() {
      const info = await this.info();
      const key = info.cols.map(function (c) { return c.nf || ''; }).join('\u0001');
      if (this._disp && this._disp.key === key) return this._disp.value;
      let needs;
      try { needs = await invoke('native_display_needs', { id: this.id }); } catch (e) { throw toError(e); }
      const out = {};
      Object.keys(needs || {}).forEach(function (c) { const nf = info.cols[c].nf; out[c] = needs[c].map(function (v) { return [v, OX.NumFmt.format(v, nf).text]; }); });
      this._disp = { key: key, value: out };
      return out;
    }
    /** Next match in display order: {row, col} or null (v0 find). */
    async find(text, opts) {
      opts = opts || {};
      const o = { fromRow: opts.fromRow, fromCol: opts.fromCol, matchCase: !!opts.matchCase, wholeCell: !!opts.wholeCell, backwards: !!opts.backwards };
      const r = await this._job('native_find_start', { id: this.id, text: String(text), opts: o, displays: await this.displays() }, { phase: 'find', onProgress: opts.onProgress, signal: opts.signal });
      return r && r.hit ? { row: r.hit[0], col: r.hit[1] } : null;
    }
    /** Replaces text in the data cells of the shown rows; resolves to the number of cells changed (v0 replaceAll). */
    async replaceAll(text, repl, opts) {
      opts = opts || {};
      const o = { matchCase: !!opts.matchCase, wholeCell: !!opts.wholeCell };
      const r = await this._job('native_replace_start', { id: this.id, text: String(text), repl: String(repl == null ? '' : repl), opts: o, year: new Date().getFullYear() },
        { phase: 'replace', onProgress: opts.onProgress, signal: opts.signal });
      return r.count;
    }
    /** Writes the displayed rows to a chosen file as CSV (natively, straight to disk). */
    async exportTo(path, delimiter, opts) {
      opts = opts || {};
      return this._job('native_export_start', { id: this.id, path: path, delimiter: delimiter || ',', bom: !!opts.bom, displays: await this.displays() },
        { phase: 'export', onProgress: opts.onProgress, signal: opts.signal });
    }
    exportCSV() { return Promise.reject(notYet('CSV export to a stream')); }
    /** cells: [{row (display), col, value}] with value a number, string, boolean, {e} or null. */
    setCells(cells) { return invoke('native_set_cells', { id: this.id, cells: cells || [] }).catch(function (e) { throw toError(e); }); }
    /** Makes `col` a calculated column (formula in row-2 form, '=C2*D2'), or a plain column again (null/''). */
    setColumnFormula(col, formula, opts) {
      return this._job('native_formula_start', { id: this.id, col: col, formula: formula || null }, Object.assign({ phase: 'formula' }, opts));
    }
    addColumn(name, at) { return invoke('native_add_column', { id: this.id, name: String(name || ''), at: at === undefined || at === null ? null : at }).catch(function (e) { throw toError(e); }); }
    deleteColumns(c0, c1) { return invoke('native_delete_columns', { id: this.id, c0: c0, c1: c1 === undefined ? c0 : c1 }).catch(function (e) { throw toError(e); }); }
    insertRows(row, n) { return invoke('native_insert_rows', { id: this.id, row: row, n: n === undefined ? 1 : n }).catch(function (e) { throw toError(e); }); }
    deleteRows(row, n) { return invoke('native_delete_rows', { id: this.id, row: row, n: n === undefined ? 1 : n }).catch(function (e) { throw toError(e); }); }
    compact() { return Promise.resolve(); }
  }

  /** One store for the UI: native tables plus any tables the JavaScript engine stored earlier. */
  class CompositeStore {
    constructor() { this.backend = 'native'; this._js = null; }
    js() {
      if (!this._js) this._js = OX.BigStore ? OX.BigStore.open() : Promise.reject(new Error('JavaScript engine not loaded'));
      return this._js;
    }
    async listTables() {
      const out = await invoke('native_list');
      try { const js = await this.js(); (await js.listTables()).forEach(function (t) { out.push(t); }); } catch (e) { /* no JS-engine tables */ }
      return out;
    }
    importCSV(file, opts) { return this.js().then(function (s) { return s.importCSV(file, opts); }); }
    deleteTable(id) {
      if (isNativeId(id)) return invoke('native_delete', { id: id }).catch(function (e) { throw toError(e); });
      return this.js().then(function (s) { return s.deleteTable(id); });
    }
    table(id) {
      if (isNativeId(id)) return new NativeTable(id);
      // JS-engine table: a lazy proxy, since the worker store opens asynchronously
      const self = this;
      return new Proxy({ id: id }, {
        get: function (target, prop) {
          if (prop === 'id') return id;
          if (prop === 'then') return undefined;
          return function () { const args = arguments; return self.js().then(function (s) { const t = s.table(id); return t[prop].apply(t, args); }); };
        }
      });
    }
    stats() { return Promise.resolve({}); }
    config() { return Promise.resolve({}); }
  }

  const store = new CompositeStore();
  BigUI.store = function () { return Promise.resolve(store); };
  BigUI.nativeStore = store;
  const isNativeSheet = function (sh) { return BigUI.isBig(sh) && isNativeId(sh.tableId); };
  BigUI.isNativeSheet = isNativeSheet;

  /** Import a file by path with the native engine (progress dialog, cancellable). Resolves to the new sheet. */
  BigUI.importPath = async function (app, path) {
    const name = String(path).split(/[\\/]/).pop();
    const pr = BigUI.progress('Opening ' + name, true);
    const t0 = performance.now();
    let job;
    try { job = await invoke('native_import_start', { path: path, year: new Date().getFullYear() }); }
    catch (e) { pr.close(); app.alert('Could not open ' + name + ': ' + e); return null; }
    if (pr.signal) pr.signal.addEventListener('abort', function () { invoke('native_import_cancel', { job: job }); });
    let st;
    for (;;) {
      try { st = await invoke('native_import_poll', { job: job }); } catch (e) { st = { done: true, error: String(e) }; }
      if (st.done) break;
      pr.update({ phase: 'import', bytes: st.bytes, totalBytes: st.total || 1, rows: st.rows });
      await new Promise(function (r) { setTimeout(r, 100); });
    }
    pr.close();
    if (st.error) {
      if (/cancel/i.test(st.error)) app.toast('Import cancelled.');
      else app.alert('Could not open ' + name + ': ' + st.error);
      return null;
    }
    const info = st.info;
    const existing = app.wb.sheets.find(function (s) { return s.tableId === info.id; });
    // Opening a file isn't an unsaved change: the data lives in the stored table, and the sheet comes back
    // with the session. Save the session at once so a quick quit doesn't lose it.
    const wasDirty = app.dirty;
    const sh = existing || BigUI.addSheet(app, store, info);
    if (existing) app.activateSheet(app.wb.sheets.indexOf(existing));
    await new Promise(function (r) { setTimeout(r, 0); });   // let the workbook's change events run first
    if (!wasDirty && app.dirty) { app.dirty = false; if (app.updateTitle) app.updateTitle(); }
    if (OX.Persistence && OX.Persistence.flush) OX.Persistence.flush();
    const secs = (performance.now() - t0) / 1000;
    const took = secs < 60 ? secs.toFixed(1) + ' s' : Math.floor(secs / 60) + ' min ' + Math.round(secs % 60) + ' s';
    app.toast(st.reused
      ? 'Opened ' + info.rows.toLocaleString() + ' rows × ' + info.cols.length + ' columns in ' + took + ' (file unchanged since it was imported, so the stored copy was used).'
      : 'Imported ' + info.rows.toLocaleString() + ' rows × ' + info.cols.length + ' columns in ' + took + '.');
    return sh;
  };

  BigUI.pickAndImport = async function (app) {
    let path;
    try { path = await invoke('native_pick_file'); } catch (e) { app.alert('Could not show the file panel: ' + e); return; }
    if (path) BigUI.importPath(app, path);
  };

  // ----- Saving: native save panel and atomic file writes behind the File System Access API the UI uses -----
  const CHUNK = 8 * 1048576;
  function toBytes(data) {
    if (data instanceof Uint8Array) return Promise.resolve(data);
    if (data instanceof ArrayBuffer) return Promise.resolve(new Uint8Array(data));
    if (ArrayBuffer.isView(data)) return Promise.resolve(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    if (typeof Blob !== 'undefined' && data instanceof Blob) return data.arrayBuffer().then(function (b) { return new Uint8Array(b); });
    if (data && typeof data === 'object' && data.type === 'write') return toBytes(data.data);
    return Promise.resolve(new TextEncoder().encode(String(data)));
  }
  /** A writable for a granted path: written to a temporary file that replaces the target on close(). */
  class NativeWritable {
    constructor(token) { this.token = token; this.chain = Promise.resolve(); this.done = false; }
    write(data) {
      const self = this;
      this.chain = this.chain.then(function () { return toBytes(data); }).then(async function (bytes) {
        for (let o = 0; o < bytes.length; o += CHUNK) {
          await invoke('native_write_chunk', bytes.subarray(o, Math.min(bytes.length, o + CHUNK)), { headers: { 'x-token': String(self.token) } });
        }
      });
      // a failed write removes the temporary file; the target stays as it was
      return this.chain.catch(function (e) { self.abort(); throw toError(e); });
    }
    close() {
      const self = this;
      this.done = true;
      return this.chain.then(function () { return invoke('native_write_close', { token: self.token }); }).catch(function (e) { self.abort(); throw toError(e); });
    }
    abort() { this.done = true; return invoke('native_write_abort', { token: this.token }).catch(function () { /* ignore */ }); }
    getWriter() { return this; }
    releaseLock() { /* nothing to release */ }
  }
  class NativeFileHandle {
    constructor(path) { this.kind = 'file'; this.path = path; this.name = String(path).split(/[\\/]/).pop(); }
    createWritable() { return invoke('native_write_open', { path: this.path }).then(function (t) { return new NativeWritable(t); }, function (e) { throw toError(e); }); }
    getFile() { const name = this.name; return invoke('native_read_file', { path: this.path }).then(function (b) { return new File([b], name); }); }
  }
  BigUI.NativeFileHandle = NativeFileHandle;
  window.showSaveFilePicker = function (opts) {
    opts = opts || {};
    const filters = (opts.types || []).map(function (t) {
      const exts = [];
      Object.keys(t.accept || {}).forEach(function (k) { (t.accept[k] || []).forEach(function (x) { exts.push(String(x).replace(/^\./, '')); }); });
      return [t.description || 'File', exts];
    });
    return invoke('native_save_dialog', { suggested: opts.suggestedName || 'Untitled', filters: filters }).then(function (path) {
      if (!path) { const e = new Error('The user aborted a request.'); e.name = 'AbortError'; throw e; }
      return new NativeFileHandle(path);
    });
  };
  // plain downloads (chart images, fallbacks): ask where to save, then write
  OX.events.on('init', function (app) {
    app.download = function (blob, filename) {
      const ext = String(filename).split('.').pop();
      return window.showSaveFilePicker({ suggestedName: filename, types: [{ description: ext.toUpperCase() + ' file', accept: { 'application/octet-stream': ['.' + ext] } }] })
        .then(function (h) { return h.createWritable().then(function (w) { return w.write(blob).then(function () { return w.close(); }); }); })
        .then(function () { app.toast('Saved ' + filename); }, function (e) { if (!e || e.name !== 'AbortError') app.alert('Could not save ' + filename + ': ' + (e && e.message || e)); });
    };
  });

  // ----- File › Open and drag-and-drop with real paths -----
  // In the desktop window a dropped or picked File has no path, so these go through the native side: large
  // delimited text becomes a native data table, everything else is read and opened as before.
  BigUI.openPath = async function (app, path) {
    const name = String(path).split(/[\\/]/).pop();
    const ext = (name.split('.').pop() || '').toLowerCase();
    try {
      if (ext === 'csv' || ext === 'tsv' || ext === 'txt') {
        const size = await invoke('native_file_size', { path: path });
        const big = OX.Import && OX.Import.shouldUseBigTable ? OX.Import.shouldUseBigTable({ size: size }) : size > 64 * 1048576;
        if (big) return BigUI.importPath(app, path);
      }
      const bytes = await invoke('native_read_file', { path: path });
      // workbook formats keep a handle, so Save writes back to the same file
      app.openFile(new File([bytes], name), /^(xlsx|xlsm|osheet|ods)$/.test(ext) ? new NativeFileHandle(path) : null);
    } catch (e) { app.alert('Could not open ' + name + ': ' + e); }
    return null;
  };
  // the desktop shell asks before quitting, and delivers files opened from Finder / the Dock / the command line
  window.__kanakkuBeforeQuit = function () {
    return (OX.Persistence && OX.Persistence.settle ? OX.Persistence.settle(3000) : Promise.resolve()).then(function () { return invoke('app_quit_ready'); });
  };
  let appReady = null;
  const queued = [];
  window.__kanakkuOpenPaths = function (paths) {
    (paths || []).forEach(function (p) { if (appReady) BigUI.openPath(appReady, p); else queued.push(p); });
  };
  OX.events.on('init', function (app) {
    // after the session restore has had its turn (it would replace a workbook opened before it), open what the
    // shell delivered; data-table sheets the restore brought back reattach first (BigUI.attach)
    setTimeout(function () {
      const restored = OX.Persistence && OX.Persistence.ready ? OX.Persistence.ready() : Promise.resolve();
      restored.catch(function () { /* nothing restored */ }).then(function () {
        appReady = app;
        queued.splice(0).forEach(function (p) { BigUI.openPath(app, p); });
        return invoke('take_pending_opens').then(function (paths) { window.__kanakkuOpenPaths(paths); }, function () { /* older shell */ });
      });
    }, 0);
    app.open = function () {
      invoke('native_pick_any').then(function (path) { if (path) BigUI.openPath(app, path); }, function (e) { app.alert('Could not show the file panel: ' + e); });
    };
  });

  // Column names, formats, widths and styles of a native table are saved with the table itself, so changing
  // them isn't an unsaved workbook change.
  const refreshInfo = OX.BigSheet.prototype.refreshInfo;
  OX.BigSheet.prototype.refreshInfo = async function () {
    const app = OX.app, was = app ? app.dirty : true;
    await refreshInfo.apply(this, arguments);
    if (app && !was && isNativeId(this.tableId)) {
      await new Promise(function (r) { setTimeout(r, 0); });
      app.dirty = false;
      if (app.updateTitle) app.updateTitle();
    }
  };

  // ----- CSV export of a native table: choose a file, then the engine writes it -----
  const exportCSV = BigUI.exportCSV;
  BigUI.exportCSV = async function (app, delimiter) {
    const sh = app.sheet;
    if (!isNativeSheet(sh)) return exportCSV.apply(this, arguments);
    const tsv = delimiter === '\t', ext = tsv ? 'tsv' : 'csv';
    let h;
    try { h = await window.showSaveFilePicker({ suggestedName: sh.name + '.' + ext, types: [{ description: ext.toUpperCase() + ' file', accept: { 'text/csv': ['.' + ext] } }] }); }
    catch (e) { if (e && e.name === 'AbortError') return; app.alert('Could not export: ' + (e && e.message || e)); return; }
    const pr = BigUI.progress('Exporting ' + sh.info.rows.toLocaleString() + ' rows', true);
    try {
      const r = await sh.t.exportTo(h.path, delimiter || ',', { onProgress: pr.update, signal: pr.signal });
      pr.close();
      app.toast('Exported ' + r.rows.toLocaleString() + ' rows to ' + h.name + '.');
    } catch (e) {
      pr.close();
      if (e && e.name === 'AbortError') app.toast('Export cancelled. The file was not changed.');
      else app.alert('Export failed: ' + (e && e.message || e));
    }
  };

  // ----- operations the native engine doesn't have yet: say so, never fail silently -----
  const NOT_YET_CMDS = {};
  const tell = function (app, what) { app.toast(what + ' ' + NOT_YET_TEXT); };
  const route = BigUI.route;
  BigUI.route = function (app, id, arg) {
    if (isNativeSheet(app.sheet) && NOT_YET_CMDS[id]) { tell(app, NOT_YET_CMDS[id]); return true; }
    return route(app, id, arg);
  };
})(globalThis.OX = globalThis.OX || {});
