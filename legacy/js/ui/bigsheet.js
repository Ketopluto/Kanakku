/* Data tables (100M+ rows) in the UI: a Sheet subclass whose values come from the disk-backed columnar store
 * (js/big/*) through an asynchronous page cache, plus the commands that operate on it.
 * Row 0 is the column-name header; display row r (r >= 1) is table row r-1. */
(function (OX) {
  'use strict';
  const BLOCK = 256;          // rows per cached page
  const MAX_BLOCKS = 400;     // ~100k rows of cached values on the main thread
  const HEADER_STYLE = Object.freeze({ b: true, fill: '#EDEDED', bb: { s: 'thin', c: '#9E9E9E' } });

  function toCellValue(v) {
    if (v && typeof v === 'object' && v.e) return OX.err(v.e);
    return v === undefined ? null : v;
  }

  class BigSheet extends OX.Sheet {
    constructor(wb, name, store, info) {
      super(wb, name);
      this.kind = 'table';
      this.tableId = info.id;
      // runtime-only state lives in underscore fields (not serialized into .osheet / autosave)
      this._store = store;
      this._t = store.table(info.id);
      this._cache = new Map();
      this._pending = new Set();
      this._undo = [];
      this._redo = [];
      this.freezeRows = 1;
      this.setInfo(info);
    }
    get store() { return this._store; }
    get t() { return this._t; }
    get cache() { return this._cache; }
    get pending() { return this._pending; }
    get info() { return this._info; }
    get localUndo() { return this._undo; }
    get localRedo() { return this._redo; }
    set localRedo(v) { this._redo = v; }
    setInfo(info) {
      this._info = info;
      this.maxRows = info.rows + 1;
      this.ncols = info.cols.length;
      const self = this;
      this.colWidths = new Map();
      info.cols.forEach(function (c, i) { if (c.width) self.colWidths.set(i, c.width); });
      this.autoFilter = { r1: 0, c1: 0, r2: this.maxRows - 1, c2: Math.max(0, this.ncols - 1), filters: info.filters || {} };
      this.cache.clear();
      this.invalidateExtents();
    }
    /** Re-read the cache page holding a table row (after a cell edit) without dropping the rest of the cache. */
    reloadRow(row) {
      const b = Math.floor(row / BLOCK);
      const self = this;
      const count = Math.min(BLOCK, this.info.rows - b * BLOCK);
      this.t.getRows(b * BLOCK, count, 0, Math.max(0, this.ncols - 1)).then(function (res) {
        self.cache.set(b, { values: res.values, used: ++BigSheet.tick });
        if (OX.app && OX.app.sheet === self) { OX.app.grid.requestRender(); OX.app.updateFormulaBar(); OX.app.updateStatus(); }
      });
    }
    async refreshInfo() { this.setInfo(await this.t.info()); OX.events.emit('change', { label: 'data table' }); if (OX.app) { OX.app.grid.axisKey = null; OX.app.grid.updateSpacer(); OX.app.grid.requestRender(); } }

    // ----- values through the page cache -----
    rowValues(row) {
      const b = Math.floor(row / BLOCK);
      const blk = this.cache.get(b);
      if (blk) { blk.used = ++BigSheet.tick; return blk.values[row - b * BLOCK] || null; }
      this.request(b);
      return undefined;
    }
    request(b) {
      if (this.pending.has(b) || b < 0 || b * BLOCK >= this.info.rows) return;
      this.pending.add(b);
      const self = this;
      const count = Math.min(BLOCK, this.info.rows - b * BLOCK);
      this.t.getRows(b * BLOCK, count, 0, Math.max(0, this.ncols - 1)).then(function (res) {
        self.pending.delete(b);
        self.cache.set(b, { values: res.values, used: ++BigSheet.tick });
        if (self.cache.size > MAX_BLOCKS) {
          let oldest = null;
          self.cache.forEach(function (v, k) { if (oldest === null || v.used < self.cache.get(oldest).used) oldest = k; });
          self.cache.delete(oldest);
        }
        if (OX.app && OX.app.sheet === self) { OX.app.grid.requestRender(); if (OX.app.updateFormulaBar) OX.app.updateFormulaBar(); }
      }).catch(function (e) { self.pending.delete(b); console.error('data table read failed', e); });
    }
    /** Prefetch blocks around the visible area. */
    prefetch(r1, r2) {
      for (let b = Math.floor(Math.max(0, r1 - 1) / BLOCK); b <= Math.floor(Math.max(0, r2 - 1) / BLOCK) + 1; b++) if (!this.cache.has(b)) this.request(b);
    }
    getValue(r, c) {
      if (c >= this.ncols) return null;
      if (r === 0) return this.info.cols[c].name;
      if (r > this.info.rows) return null;
      const row = this.rowValues(r - 1);
      if (!row) return null;
      return toCellValue(row[c]);
    }
    isLoaded(r) { return r === 0 || r > this.info.rows || this.cache.has(Math.floor((r - 1) / BLOCK)); }
    getCell(r, c) {
      const v = this.getValue(r, c);
      if (v === null) return undefined;
      const col = this.info.cols[c];
      return { v: v, s: this.styleAt(r, c), f: r > 0 && col && col.formula ? true : undefined };
    }
    styleAt(r, c) {
      if (r === 0) return HEADER_STYLE;
      const col = this.info.cols[c];
      if (!col) return null;
      if (!col._style) col._style = OX.Style.intern(Object.assign({}, col.style || {}, col.nf ? { nf: col.nf } : {}));
      return col._style;
    }
    displayStyle(r, c) { return this.styleAt(r, c); }
    getInput(r, c) {
      const col = this.info.cols[c];
      if (!col) return '';
      if (r === 0) return col.name;
      if (col.formula) {
        try { return '=' + OX.Formula.toString(OX.Formula.translate(OX.Formula.parse(col.formula), r - 1, 0)); } catch (e) { return col.formula; }
      }
      const v = this.getValue(r, c);
      if (v === null) return '';
      if (typeof v === 'number') {
        if (col.nf && OX.NumFmt.isDateFormat(col.nf) && v >= 1) return OX.NumFmt.format(v, Math.floor(v) === v ? 'm/d/yyyy' : 'm/d/yyyy h:mm:ss').text;
        return OX.numToString(v);
      }
      if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
      if (v instanceof OX.FormulaError) return v.code;
      const p = OX.NumFmt.parseInput(v);
      return p.value !== v ? "'" + v : v;
    }
    usedExtent() { return { r2: this.maxRows - 1, c2: Math.max(0, this.ncols - 1) }; }
    formattedExtent() { return this.usedExtent(); }
    isRowHidden() { return false; }
    isRowFiltered() { return false; }
    spillAnchor() { return null; }
  }
  BigSheet.tick = 0;
  OX.BigSheet = BigSheet;

  // ---------------------------------------------------------------------------------------------
  const BigUI = OX.BigUI = {};
  let storeP = null;
  BigUI.store = function () {
    if (!OX.BigStore) return Promise.reject(new Error('Data table engine is not loaded.'));
    if (!storeP) storeP = OX.BigStore.open();
    return storeP;
  };
  BigUI.isBig = function (sheet) { return !!(sheet && sheet.kind === 'table' && sheet instanceof BigSheet); };

  /** Modal progress with cancel. Returns {update(p), close(), signal}. */
  function progress(title, cancellable) {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const bar = OX.h('div.progress-bar', OX.h('div.progress-fill'));
    const label = OX.h('div.progress-label', 'Starting…');
    const d = OX.Dialogs.dialog({ title: title, width: 420, body: [label, bar], buttons: cancellable ? [{ label: 'Cancel', action: function () { if (ctrl) ctrl.abort(); return false; } }] : [] });
    const t0 = Date.now();
    return {
      signal: ctrl ? ctrl.signal : undefined,
      update: function (p) {
        let frac = null, text = '';
        if (p.totalBytes) { frac = p.bytes / p.totalBytes; text = fmtBytes(p.bytes) + ' of ' + fmtBytes(p.totalBytes); }
        else if (p.total) { frac = p.done / p.total; }
        if (p.rows !== undefined) text += (text ? ' · ' : '') + p.rows.toLocaleString() + ' rows';
        const secs = (Date.now() - t0) / 1000;
        if (frac && frac > 0.02) text += ' · ' + Math.max(0, Math.round(secs / frac - secs)) + ' s left';
        label.textContent = (p.phase ? p.phase[0].toUpperCase() + p.phase.slice(1) + ': ' : '') + text;
        if (frac !== null) bar.firstChild.style.width = Math.min(100, frac * 100).toFixed(1) + '%';
        OX.announce(label.textContent);
      },
      close: function () { d.close(); }
    };
  }
  function fmtBytes(n) { return n >= 1e9 ? (n / 1e9).toFixed(2) + ' GB' : n >= 1e6 ? (n / 1e6).toFixed(1) + ' MB' : Math.round(n / 1e3) + ' KB'; }
  BigUI.progress = progress;

  /** Add a data-table sheet to the workbook (undoable as a sheet insertion). */
  BigUI.addSheet = function (app, store, info) {
    const wb = app.wb;
    let name = (info.name || 'Data').replace(/[\\/?*[\]:]/g, '_').slice(0, 31) || 'Data';
    name = wb.uniqueSheetName(name);
    const sh = new BigSheet(wb, name, store, info);
    wb.tx('Open data table', function () {
      const sheets = wb.sheets, idx = sheets.length;
      sheets.push(sh);
      wb.recordOp(function () { sheets.splice(sheets.indexOf(sh), 1); }, function () { sheets.splice(idx, 0, sh); });
      wb.version++;
    });
    app.activateSheet(wb.sheets.indexOf(sh));
    // a fresh import has no widths: size the columns to their data so values show whole (not 1.6E+07, "auto_acce")
    if (!info.cols.some(function (c) { return c.width; })) BigUI.fitWidths(app, sh, 0, sh.ncols - 1, BigUI.FIT_MAX).catch(function () {});
    return sh;
  };

  /** Widest the columns of a fresh import grow to; AutoFit Column Width itself goes up to 1500. */
  BigUI.FIT_MAX = 480;
  BigUI.FIT_SAMPLE = 1000;
  /** Set columns c1..c2 to the width of their header and their values, read from the first and last rows (Excel's
   *  AutoFit reads every cell; a table can have millions, so a sample of both ends stands in for them). */
  BigUI.fitWidths = async function (app, sh, c1, c2, cap) {
    const g = app.grid, rows = sh.info.rows, n = Math.min(rows, BigUI.FIT_SAMPLE), parts = [];
    if (c2 < c1) return;
    if (n) parts.push({ r0: 0, res: await sh.t.getRows(0, n, c1, c2) });
    if (rows > n) { const m = Math.min(rows - n, 200); parts.push({ r0: rows - m, res: await sh.t.getRows(rows - m, m, c1, c2) }); }
    const fontCss = OX.fontCss, ps = [];
    for (let c = c1; c <= c2; c++) {
      const hs = sh.displayStyle(0, c);
      // the header shows its name and the filter button
      let w = g.measure(fontCss(hs, 1), String((sh.info.cols[c] || {}).name || '')) + 10 + 18;
      parts.forEach(function (p) {
        p.res.values.forEach(function (row, i) {
          const v = row[c - c1];
          if (v === null || v === undefined || v === '') return;
          const r = p.r0 + i + 1, st = sh.displayStyle(r, c);
          const t = String(g.displayFor(r, c, toCellValue(v), st).text);
          const tw = g.measure(fontCss(st, 1), t.length > 300 ? t.slice(0, 300) : t) + 10;
          if (tw > w) w = tw;
        });
      });
      w = Math.max(sh.defaultColWidth || 64, Math.min(cap || 1500, Math.ceil(w)));
      ps.push(sh.t.setColumnProps(c, { width: w }));
    }
    await Promise.all(ps);
    await sh.refreshInfo();
  };

  /** Stream a CSV file into a new data table. */
  BigUI.RAM_WARN_BYTES = 512 * 1048576;
  BigUI.importCSV = async function (app, file, opts_force) {
    let store;
    try { store = await BigUI.store(); } catch (e) { app.alert(e.message); return null; }
    // Without disk storage the whole table lives in RAM: warn *before* a large import, not after.
    if (store.backend === 'memory' && file.size > BigUI.RAM_WARN_BYTES && !opts_force) {
      const go = await new Promise(function (resolve) {
        const h = OX.h, gb = (file.size / 1e9).toFixed(1);
        OX.Dialogs.dialog({ title: 'Large file without disk storage', width: 540, body: [
          h('p', '“' + (file.name || 'This file') + '” is ' + gb + ' GB. Kanakku is running from a local file, where browsers don\'t allow disk storage, so the data would be held in memory and may exceed what this browser tab can use.'),
          h('p', 'For data of this size, use disk storage — it has no practical size limit:'),
          h('ul', h('li', 'Desktop app: run Kanakku with the desktop app, or'), h('li', 'Browser: serve the Kanakku folder (for example: python3 -m http.server 8000) and open http://localhost:8000.'))],
        buttons: [{ label: 'Cancel', action: function () { resolve(false); } }, { label: 'Import into Memory Anyway', primary: true, action: function () { resolve(true); } }],
        onClose: function () { resolve(false); } });
      });
      if (!go) return null;
    }
    const pr = progress('Importing ' + (file.name || 'data'), true);
    const t0 = performance.now();
    try {
      const info = await store.importCSV(file, { name: (file.name || 'Data').replace(/\.[^.]+$/, ''), signal: pr.signal, onProgress: pr.update });
      pr.close();
      const sh = BigUI.addSheet(app, store, info);
      const secs = (performance.now() - t0) / 1000;
      const took = secs < 60 ? secs.toFixed(1) + ' s' : Math.floor(secs / 60) + ' min ' + Math.round(secs % 60) + ' s';
      app.toast('Imported ' + info.rows.toLocaleString() + ' rows × ' + info.cols.length + ' columns in ' + took + (store.backend === 'memory' ? ' (in memory — serve the app from localhost or use the desktop app to store large data on disk)' : ''));
      return sh;
    } catch (e) {
      pr.close();
      if (e && (e.name === 'AbortError' || /abort|cancel/i.test(e.message))) app.toast('Import cancelled.');
      else app.alert('Import failed: ' + (e && e.message || e));
      return null;
    }
  };

  BigUI.pickAndImport = function (app) {
    const inp = document.createElement('input');
    inp.type = 'file'; inp.accept = '.csv,.tsv,.txt';
    inp.onchange = function () { if (inp.files && inp.files[0]) BigUI.importCSV(app, inp.files[0]); };
    inp.click();
  };

  /** Re-attach data-table sheets after a workbook was loaded (sheets saved with kind 'table'). */
  BigUI.attach = async function (app, wb) {
    const stubs = wb.sheets.filter(function (s) { return s.kind === 'table' && !(s instanceof BigSheet) && s.tableId; });
    if (!stubs.length) return;
    let store;
    try { store = await BigUI.store(); } catch (e) { return; }
    const tables = await store.listTables();
    stubs.forEach(function (stub) {
      const info = tables.find(function (t) { return t.id === stub.tableId; });
      const i = wb.sheets.indexOf(stub);
      if (i < 0) return;
      if (!info) { stub.kind = undefined; app.toast('Data table "' + stub.name + '" is no longer stored on this computer.'); return; }
      const sh = new BigSheet(wb, stub.name, store, info);
      wb.sheets[i] = sh;
      if (app.sheet === stub) app.sheet = sh;
    });
    app.renderTabs(); app.grid.axisKey = null; app.grid.updateSpacer(); app.grid.requestRender(); app.onSelectionChange();
  };

  BigUI.manage = async function (app) {
    let store;
    try { store = await BigUI.store(); } catch (e) { app.alert(e.message); return; }
    const tables = await store.listTables();
    const h = OX.h;
    const list = h('div.rule-list');
    if (!tables.length) list.appendChild(h('div.hint', 'No data tables are stored yet. Use Data › Import Large File to create one.'));
    let dlg;
    tables.forEach(function (t) {
      const open = h('button.btn.small', { type: 'button' }, 'Open');
      const del = h('button.btn.small', { type: 'button' }, 'Delete');
      open.addEventListener('click', function () { dlg.close(); const existing = app.wb.sheets.find(function (s) { return s.tableId === t.id; }); if (existing) app.activateSheet(app.wb.sheets.indexOf(existing)); else BigUI.addSheet(app, store, t); });
      del.addEventListener('click', function () {
        OX.Dialogs.confirm('Permanently delete the stored data table "' + t.name + '" (' + t.rows.toLocaleString() + ' rows)? This cannot be undone.', async function () {
          const sh = app.wb.sheets.find(function (s) { return s.tableId === t.id; });
          if (sh && app.wb.sheets.length > 1) app.wb.tx('Delete sheet', function () { app.wb.removeSheet(sh); });
          await store.deleteTable(t.id); dlg.close(); BigUI.manage(app);
        }, 'Delete data table', 'Delete');
      });
      list.appendChild(h('div.rule-row', h('b', t.name), h('span.grow.dim', t.rows.toLocaleString() + ' rows × ' + t.cols.length + ' columns' + (t.bytes ? ' · ' + fmtBytes(t.bytes) : '')), open, del));
    });
    dlg = OX.Dialogs.dialog({ title: 'Data Tables (' + store.backend + ' storage)', width: 620, body: list, buttons: [{ label: 'Import Large File…', left: true, action: function () { setTimeout(function () { BigUI.pickAndImport(app); }, 0); } }, { label: 'Close', primary: true }] });
  };

  // ----- editing -----
  /** Commit typed text into a data table cell. Returns true if handled. */
  BigUI.commitEdit = async function (app, sh, r, c, text) {
    if (c >= sh.ncols) { app.toast('Add a column first (Data › Add Column).'); return; }
    if (r === 0) {
      const name = String(text).trim();
      if (!name) return;
      await sh.t.setColumnProps(c, { name: name });
      await sh.refreshInfo();
      return;
    }
    if (String(text)[0] === '=') {
      const formula = String(text);
      try { OX.Formula.parse(formula); } catch (e) { app.alert('There\'s a problem with this formula.\n\n' + e.message); return; }
      // a formula in a data table defines a calculated column (written relative to row 2)
      const ast = OX.Formula.translate(OX.Formula.parse(formula), -(r - 1), 0);
      const f = '=' + OX.Formula.toString(ast);
      OX.Dialogs.confirm('Apply this formula to every row of column "' + sh.info.cols[c].name + '" (' + sh.info.rows.toLocaleString() + ' rows)?', async function () {
        const pr = progress('Calculating column', true);
        try { await sh.t.setColumnFormula(c, f, { onProgress: pr.update, signal: pr.signal }); } catch (e) { pr.close(); app.alert(e.message); return; }
        pr.close();
        await sh.refreshInfo();
      }, 'Calculated column', 'Apply');
      return;
    }
    const p = OX.NumFmt.parseInput(text);
    let value = p.value === undefined ? null : p.value;
    if (value instanceof OX.FormulaError) value = { e: value.code };
    const before = sh.getValue(r, c);
    await sh.t.setCells([{ row: r - 1, col: c, value: value }]);
    sh.localUndo.push({ row: r - 1, col: c, before: before instanceof OX.FormulaError ? { e: before.code } : before, after: value });
    sh.localRedo = [];
    if (p.fmt && !sh.info.cols[c].nf) { await sh.t.setColumnProps(c, { nf: p.fmt }); await sh.refreshInfo(); return; }
    sh.reloadRow(r - 1);
  };

  BigUI.undo = async function (app, sh, redo) {
    const stack = redo ? sh.localRedo : sh.localUndo;
    const e = stack.pop();
    if (!e) { app.toast(redo ? 'Nothing to redo in this data table.' : 'Nothing to undo in this data table. (Sorting, filtering and calculated columns are applied directly.)'); return; }
    await sh.t.setCells([{ row: e.row, col: e.col, value: redo ? e.after : e.before }]);
    (redo ? sh.localUndo : sh.localRedo).push(e);
    sh.reloadRow(e.row);
    app.grid.select(e.row + 1, e.col);
    app.grid.scrollTo(e.row + 1, e.col);
  };

  // ----- status bar -----
  let statusSeq = 0;
  BigUI.status = function (app) {
    const sh = app.sheet, seq = ++statusSeq;
    const r = app.range;
    const size = OX.selectionSize ? OX.selectionSize(app) : '';
    const pre = size ? size + '    ' : '';
    if (r.r1 === r.r2 && r.c1 === r.c2) { app.statusStats.textContent = size; return; }
    const r1 = Math.max(1, r.r1) - 1, r2 = Math.min(r.r2, sh.maxRows - 1) - 1;
    if (r2 < r1) { app.statusStats.textContent = size; return; }
    const cols = []; for (let c = r.c1; c <= Math.min(r.c2, sh.ncols - 1); c++) cols.push(c);
    app.statusStats.textContent = pre + 'Calculating…';
    Promise.all(cols.map(function (c) { return sh.t.aggregate(c, r1, r2); })).then(function (res) {
      if (seq !== statusSeq) return;
      let sum = 0, count = 0, num = 0, min = Infinity, max = -Infinity;
      res.forEach(function (a) { sum += a.sum; count += a.count; num += a.numCount; if (a.numCount) { min = Math.min(min, a.min); max = Math.max(max, a.max); } });
      const nf = (sh.styleAt(Math.max(1, r.r1), r.c1) || {}).nf;
      const f = function (x) { return OX.NumFmt.format(x, nf).text; };
      const stats = num ? { average: f(sum / num), count: count.toLocaleString(), numCount: num.toLocaleString(), min: f(min), max: f(max), sum: f(OX.round15(sum)) } : { count: count.toLocaleString() };
      app.statusStats.textContent = pre + (OX.StatusStats ? OX.StatusStats.compose(stats) : ['Count: ' + stats.count]).join('    ');
    }).catch(function () { if (seq === statusSeq) app.statusStats.textContent = size; });
  };

  // ----- sorting / filtering -----
  async function runLong(app, title, fn) {
    const pr = progress(title, true);
    try { await fn(pr); } catch (e) { pr.close(); if (!(e && (e.name === 'AbortError' || /abort|cancel/i.test(e.message)))) app.alert(title + ' failed: ' + (e && e.message || e)); return false; }
    pr.close();
    return true;
  }
  BigUI.sort = async function (app, keys) {
    const sh = app.sheet;
    if (await runLong(app, 'Sorting ' + sh.info.rows.toLocaleString() + ' rows', function (pr) { return sh.t.sort(keys, { onProgress: pr.update, signal: pr.signal }); })) await sh.refreshInfo();
  };
  BigUI.setFilter = async function (app, col, filter) {
    const sh = app.sheet;
    const filters = Object.assign({}, sh.info.filters || {});
    if (filter) filters[col] = filter; else delete filters[col];
    const any = Object.keys(filters).length ? filters : null;
    if (await runLong(app, 'Filtering', function (pr) { return sh.t.filter(any, { onProgress: pr.update, signal: pr.signal }); })) await sh.refreshInfo();
  };
  BigUI.filterMenu = async function (app, c, x, y) {
    const sh = app.sheet, h = OX.h;
    const box = h('div.filter-pop');
    box.appendChild(h('div.hint', 'Loading values…'));
    OX.Menu.open([{ element: box }], x, y);
    let res;
    try { res = await sh.t.distinct(c, 10000); } catch (e) { box.textContent = 'Could not load values: ' + e.message; return; }
    const cur = (sh.info.filters || {})[c] || null;
    box.innerHTML = '';
    const sortA = h('button.menu-like', { type: 'button' }, '↑ Sort A to Z'), sortZ = h('button.menu-like', { type: 'button' }, '↓ Sort Z to A');
    const clearB = h('button.menu-like', { type: 'button', disabled: !cur }, 'Clear Filter From "' + sh.info.cols[c].name + '"');
    sortA.addEventListener('click', function () { OX.Menu.closeAll(); BigUI.sort(app, [{ col: c, asc: true }]); });
    sortZ.addEventListener('click', function () { OX.Menu.closeAll(); BigUI.sort(app, [{ col: c, asc: false }]); });
    clearB.addEventListener('click', function () { OX.Menu.closeAll(); BigUI.setFilter(app, c, null); });
    const ops = [['', '(no condition)'], ['eq', 'equals'], ['ne', 'does not equal'], ['gt', 'is greater than'], ['ge', 'is greater than or equal to'], ['lt', 'is less than'], ['le', 'is less than or equal to'], ['contains', 'contains'], ['notContains', 'does not contain'], ['begins', 'begins with'], ['ends', 'ends with']];
    const condOp = h('select'); ops.forEach(function (o) { condOp.appendChild(h('option', { value: o[0] }, o[1])); });
    condOp.value = cur && cur.cond ? cur.cond.op : '';
    const condV = h('input', { type: 'text', value: cur && cur.cond ? cur.cond.v : '', placeholder: 'value' });
    const search = h('input', { type: 'search', placeholder: 'Search values' });
    const list = h('div.filter-list');
    const all = h('input', { type: 'checkbox', checked: !cur || !cur.values });
    list.appendChild(h('label.check', all, ' (Select All)'));
    const cbs = [];
    res.values.forEach(function (v) {
      const cb = h('input', { type: 'checkbox', checked: !cur || !cur.values || cur.values.indexOf(v.display) >= 0 });
      cb.dataset.v = v.display; cbs.push(cb);
      list.appendChild(h('label.check', cb, ' ' + (v.display === '' ? '(Blanks)' : v.display), h('span.dim', ' ' + v.count.toLocaleString())));
    });
    if (res.truncated) list.appendChild(h('div.hint', 'Showing the first ' + res.values.length.toLocaleString() + ' distinct values — use a condition or search for others.'));
    all.addEventListener('change', function () { cbs.forEach(function (cb) { if (cb.parentNode.style.display !== 'none') cb.checked = all.checked; }); });
    search.addEventListener('input', function () { const q = search.value.toLowerCase(); cbs.forEach(function (cb) { cb.parentNode.style.display = cb.dataset.v.toLowerCase().indexOf(q) >= 0 ? '' : 'none'; }); });
    const ok = h('button.btn.primary', { type: 'button' }, 'OK'), cancel = h('button.btn', { type: 'button' }, 'Cancel');
    cancel.addEventListener('click', function () { OX.Menu.closeAll(); });
    ok.addEventListener('click', function () {
      const chosen = cbs.filter(function (cb) { return cb.checked; }).map(function (cb) { return cb.dataset.v; });
      const allChecked = chosen.length === cbs.length && !res.truncated;
      const filter = {};
      if (!allChecked) filter.values = chosen;
      if (condOp.value) filter.cond = { op: condOp.value, v: condV.value };
      OX.Menu.closeAll();
      BigUI.setFilter(app, c, Object.keys(filter).length ? filter : null);
    });
    [sortA, sortZ, clearB, h('div.menu-sep'), h('div.field-label', 'Condition'), h('div.cond-row', condOp, condV), search, list, h('div.btn-row.right', cancel, ok)].forEach(function (x) { box.appendChild(x); });
    box.addEventListener('keydown', function (e) { e.stopPropagation(); if (e.key === 'Escape') OX.Menu.closeAll(); if (e.key === 'Enter') ok.click(); });
    setTimeout(function () { search.focus(); }, 10);
  };

  // ----- clipboard (async; the browser clipboard can't hold arbitrarily large data) -----
  const COPY_CAP = 2000000;
  BigUI.copy = async function (app) {
    const sh = app.sheet, r = app.range;
    const r1 = r.r1, r2 = Math.min(r.r2, sh.maxRows - 1), c1 = r.c1, c2 = Math.min(r.c2, sh.ncols - 1);
    const cells = (r2 - r1 + 1) * (c2 - c1 + 1);
    if (cells > COPY_CAP) { app.alert('That selection has ' + cells.toLocaleString() + ' cells — too large for the system clipboard. Use File › Export as CSV, or copy a smaller range.'); return; }
    const lines = [];
    const fmt = function (v, c) { if (v === null || v === undefined) return ''; const t = OX.NumFmt.format(toCellValue(v), (sh.info.cols[c] || {}).nf).text; return /[\t\n"]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
    if (r1 === 0) { const hdr = []; for (let c = c1; c <= c2; c++) hdr.push(sh.info.cols[c].name); lines.push(hdr.join('\t')); }
    for (let start = Math.max(1, r1); start <= r2; start += 10000) {
      const n = Math.min(10000, r2 - start + 1);
      const res = await sh.t.getRows(start - 1, n, c1, c2);
      res.values.forEach(function (row) { lines.push(row.map(function (v, j) { return fmt(v, c1 + j); }).join('\t')); });
    }
    const text = lines.join('\r\n');
    try { await navigator.clipboard.writeText(text); app.toast('Copied ' + cells.toLocaleString() + ' cells.'); }
    catch (e) { app.alert('The browser blocked clipboard access. Copy a smaller range, or use File › Export as CSV.'); }
    app.lastCopyText = text; app.clip = null;
  };

  BigUI.clear = async function (app) {
    const sh = app.sheet, r = app.range;
    const r1 = Math.max(1, r.r1), r2 = Math.min(r.r2, sh.maxRows - 1), c1 = r.c1, c2 = Math.min(r.c2, sh.ncols - 1);
    const n = (r2 - r1 + 1) * (c2 - c1 + 1);
    if (n <= 0) return;
    if (n > 1000000) { app.alert('Clearing more than 1,000,000 cells at once isn\'t supported in data tables yet. Filter and delete rows instead.'); return; }
    const edits = [];
    for (let rr = r1; rr <= r2; rr++) for (let c = c1; c <= c2; c++) edits.push({ row: rr - 1, col: c, value: null });
    await sh.t.setCells(edits);
    await sh.refreshInfo();
  };

  BigUI.exportCSV = async function (app, delimiter) {
    const sh = app.sheet;
    const name = sh.name + '.csv';
    let writable = null;
    if (window.showSaveFilePicker) {
      try { const hnd = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: 'CSV', accept: { 'text/csv': ['.csv'] } }] }); writable = await hnd.createWritable(); }
      catch (e) { if (e && e.name === 'AbortError') return; writable = null; }
    }
    await runLong(app, 'Exporting ' + sh.info.rows.toLocaleString() + ' rows', async function (pr) {
      const out = await sh.t.exportCSV(writable, { delimiter: delimiter || ',', onProgress: pr.update, signal: pr.signal });
      if (!writable && out) app.download(out, name);
    });
    app.toast('Exported ' + name);
  };

  /** Find (and, in replace mode, Replace All) in a data table. Replacing changes the data cells of the shown
   * rows; like sorting, it is applied directly (no undo). */
  BigUI.find = function (app, replaceMode) {
    const sh = app.sheet, h = OX.h;
    const what = h('input', { type: 'text', value: app._findText || '' });
    const repl = h('input', { type: 'text', value: app._replText || '' });
    const mc = h('input', { type: 'checkbox' }), whole = h('input', { type: 'checkbox' });
    const status = h('div.status-line');
    const replRow = h('label.field', h('span.field-label', 'Replace with'), repl);
    const note = h('div.hint', 'Replace All changes the shown rows of the data table directly; it can\'t be undone.');
    const findNext = function () {
      app._findText = what.value;
      status.textContent = 'Searching…';
      const a = app.sel.active;
      sh.t.find(what.value, { fromRow: Math.max(0, a.r - 1), fromCol: a.c, matchCase: mc.checked, wholeCell: whole.checked }).then(function (hit) {
        if (!hit) { status.textContent = 'We couldn\'t find what you were looking for.'; return; }
        status.textContent = 'Found at ' + OX.addr(hit.row + 1, hit.col);
        app.grid.select(hit.row + 1, hit.col); app.grid.scrollTo(hit.row + 1, hit.col);
      }).catch(function (e) { status.textContent = e.message; });
    };
    const replaceAll = async function () {
      app._findText = what.value; app._replText = repl.value;
      if (!what.value) { status.textContent = 'Type what to find.'; return; }
      let n = 0;
      status.textContent = 'Replacing…';
      const ok = await runLong(app, 'Replacing in ' + sh.info.rows.toLocaleString() + ' rows', async function (pr) {
        n = await sh.t.replaceAll(what.value, repl.value, { matchCase: mc.checked, wholeCell: whole.checked, onProgress: pr.update, signal: pr.signal });
      });
      if (!ok) { status.textContent = 'Replace was cancelled; nothing was changed.'; return; }
      if (n) await sh.refreshInfo();
      status.textContent = 'All done. We made ' + n.toLocaleString() + ' replacement(s).';
    };
    const toggle = h('button.btn.link', { type: 'button' }, replaceMode ? 'Find only' : 'Replace…');
    const d = OX.Dialogs.dialog({ title: (replaceMode ? 'Find and Replace in ' : 'Find in ') + sh.name, width: 440, modeless: true,
      body: [h('label.field', h('span.field-label', 'Find what'), what), replRow, h('label.check', mc, ' Match case'), h('label.check', whole, ' Match entire cell contents'), note, toggle, status],
      buttons: [
        { label: 'Replace All', action: function () { replaceAll(); return false; } },
        { label: 'Find Next', primary: true, action: function () { findNext(); return false; } },
        { label: 'Close' }] });
    const rBtn = Array.from(d.box.querySelectorAll('.dialog-foot .btn'))[0];
    const show = function () { replRow.style.display = note.style.display = rBtn.style.display = replaceMode ? '' : 'none'; toggle.textContent = replaceMode ? 'Find only' : 'Replace…'; };
    toggle.addEventListener('click', function () { replaceMode = !replaceMode; show(); });
    show();
  };

  // Commands that work on data tables (others show a friendly message).
  const OVERRIDES = {
    sortAsc: function (app) { BigUI.sort(app, [{ col: app.sel.active.c, asc: true }]); },
    sortDesc: function (app) { BigUI.sort(app, [{ col: app.sel.active.c, asc: false }]); },
    customSort: function (app) {
      const sh = app.sheet, h = OX.h;
      const levels = h('div.sort-levels');
      const addLevel = function (col) {
        const cs = h('select'); sh.info.cols.forEach(function (c, i) { cs.appendChild(h('option', { value: i }, c.name)); }); cs.value = String(col);
        const os = h('select'); [['asc', 'A to Z / Smallest to Largest'], ['desc', 'Z to A / Largest to Smallest']].forEach(function (o) { os.appendChild(h('option', { value: o[0] }, o[1])); });
        const rm = h('button.btn.small', { type: 'button' }, '✕');
        const row = h('div.sort-level', h('span', levels.children.length ? 'Then by' : 'Sort by'), cs, os, rm);
        rm.addEventListener('click', function () { row.remove(); });
        levels.appendChild(row);
      };
      addLevel(app.sel.active.c);
      OX.Dialogs.dialog({ title: 'Sort ' + sh.name, width: 560, body: [h('div.btn-row', h('button.btn', { type: 'button', onclick: function () { addLevel(0); } }, '+ Add Level')), levels],
        buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
          const keys = Array.from(levels.children).map(function (row) { const s = row.querySelectorAll('select'); return { col: parseInt(s[0].value, 10), asc: s[1].value === 'asc' }; });
          if (keys.length) BigUI.sort(app, keys);
        } }] });
    },
    filter: function (app) { const a = app.sel.active; const g = app.grid; const rc = g.cellRectScreen(0, a.c, 0, a.c); const b = g.host.getBoundingClientRect(); BigUI.filterMenu(app, a.c, b.left + rc.x, b.top + rc.y + rc.h); },
    clearFilter: function (app) { const sh = app.sheet; if (sh.info.filters) runLong(app, 'Clearing filters', function (pr) { return sh.t.filter(null, { onProgress: pr.update }); }).then(function () { sh.refreshInfo(); }); },
    reapplyFilter: function (app) { const sh = app.sheet; if (sh.info.filters) runLong(app, 'Filtering', function (pr) { return sh.t.filter(sh.info.filters, { onProgress: pr.update }); }).then(function () { sh.refreshInfo(); }); },
    copy: function (app) { BigUI.copy(app); },
    clearContents: function (app) { BigUI.clear(app); },
    find: function (app) { BigUI.find(app); },
    replace: function (app) { BigUI.find(app, true); },
    undo: function (app) { BigUI.undo(app, app.sheet, false); },
    redo: function (app) { BigUI.undo(app, app.sheet, true); },
    // Ctrl+Shift+= / Ctrl+- (Insert / Delete): whole rows or columns; a data table has no cells to shift
    insertDialog: function (app) { insertDelete(app, true); },
    deleteDialog: function (app) { insertDelete(app, false); },
    // Ctrl/Cmd+Y: redo (repeating the last action isn't tracked for data tables)
    'edit.redoOrRepeat': function (app) { BigUI.undo(app, app.sheet, true); },
    // Ctrl+Shift+8 / Ctrl+A in a data table: the current region is the whole table
    'sel.currentRegion': function (app) { const sh = app.sheet; app.grid.selectRect({ r1: 0, c1: 0, r2: sh.info.rows, c2: Math.max(0, sh.ncols - 1) }, app.sel.active); app.onSelectionChange(); },
    exportCsv: function (app) { BigUI.exportCSV(app); },
    insertRows: function (app) { const sh = app.sheet, r = app.range; if (r.r1 < 1) return; sh.t.insertRows(r.r1 - 1, r.r2 - r.r1 + 1).then(function () { return sh.refreshInfo(); }); },
    deleteRows: function (app) {
      const sh = app.sheet, r = app.range; if (r.r2 < 1) return;
      const r1 = Math.max(1, r.r1), n = Math.min(r.r2, sh.maxRows - 1) - r1 + 1;
      OX.Dialogs.confirm('Delete ' + n.toLocaleString() + ' row(s) from the data table? This can\'t be undone.', function () { sh.t.deleteRows(r1 - 1, n).then(function () { return sh.refreshInfo(); }); }, 'Delete rows', 'Delete');
    },
    insertCols: function (app) { const sh = app.sheet; OX.Dialogs.prompt('New column name:', 'Column' + (sh.ncols + 1), function (v) { sh.t.addColumn(v || 'Column', app.sel.active.c).then(function () { return sh.refreshInfo(); }); }, 'Add Column'); },
    deleteCols: function (app) {
      const sh = app.sheet, r = app.range, c2 = Math.min(r.c2, sh.ncols - 1);
      OX.Dialogs.confirm('Delete column(s) ' + sh.info.cols.slice(r.c1, c2 + 1).map(function (c) { return '"' + c.name + '"'; }).join(', ') + '? This can\'t be undone.', function () { sh.t.deleteColumns(r.c1, c2).then(function () { return sh.refreshInfo(); }); }, 'Delete columns', 'Delete');
    },
    numberFormat: function (app, nf) { BigUI.setColumnProps(app, { nf: nf === 'General' ? null : nf }); },
    currency: function (app) { BigUI.setColumnProps(app, { nf: '$#,##0.00' }); },
    percent: function (app) { BigUI.setColumnProps(app, { nf: '0%' }); },
    comma: function (app) { BigUI.setColumnProps(app, { nf: '#,##0.00' }); },
    decInc: function (app) { const nf = (app.sheet.info.cols[app.sel.active.c] || {}).nf || '0'; BigUI.setColumnProps(app, { nf: /\./.test(nf) ? nf.replace(/\.(0+)/, '.$10') : nf.replace(/0(?!.*0)/, '0.0') }); },
    decDec: function (app) { const nf = (app.sheet.info.cols[app.sel.active.c] || {}).nf || '0'; BigUI.setColumnProps(app, { nf: nf.replace(/\.0(0*)/, function (m, z) { return z ? '.' + z : ''; }) }); },
    bold: function (app) { BigUI.toggleColStyle(app, 'b'); },
    italic: function (app) { BigUI.toggleColStyle(app, 'i'); },
    alignLeft: function (app) { BigUI.setColStyle(app, { ha: 'left' }); },
    alignCenter: function (app) { BigUI.setColStyle(app, { ha: 'center' }); },
    alignRight: function (app) { BigUI.setColStyle(app, { ha: 'right' }); },
    fillColor: function (app, v) { BigUI.setColStyle(app, { fill: v || null }); },
    fontColor: function (app, v) { BigUI.setColStyle(app, { color: v || null }); },
    autofitCols: function (app) { const r = app.range; BigUI.fitWidths(app, app.sheet, r.c1, Math.min(r.c2, app.sheet.ncols - 1), 1500).catch(function (e) { app.alert('AutoFit failed: ' + (e && e.message || e)); }); }
  };
  // commands that are fine as-is (navigation, view, file, help...)
  const PASSTHROUGH = ['new', 'closeWorkbook', 'open', 'save', 'saveAs', 'exportXlsx', 'exportOsheet', 'goto', 'selectAll', 'insertSheet', 'deleteSheet', 'renameSheet', 'gridlines', 'headings', 'formulaBar', 'zoomIn', 'zoomOut', 'zoom100', 'zoomSelection', 'theme', 'accent', 'shortcuts', 'about', 'commandSearch', 'toggleRibbon', 'colWidth', 'freezePanes', 'freezeTopRow', 'freezeFirstCol', 'unfreeze', 'insertFunction', 'insertFn', 'calcNow', 'calcAuto', 'calcManual', 'bigImport', 'bigManage',
    // keyboard-shortcut commands (actions.ts) that only move, view or edit the active cell
    'edit.repeat', 'edit.cell', 'formulaBar.focus', 'formulaBar.expand', 'sel.nextCorner', 'sel.collapse', 'view.scrollToActive',
    'view.toggleObjects', 'view.fullScreen', 'window.minimize', 'window.maximize', 'edit.copyFormulaAbove', 'edit.copyValueAbove'];
  BigUI.setColumnProps = function (app, props) {
    const sh = app.sheet, r = app.range;
    const ps = []; for (let c = r.c1; c <= Math.min(r.c2, sh.ncols - 1); c++) ps.push(sh.t.setColumnProps(c, props));
    Promise.all(ps).then(function () { return sh.refreshInfo(); });
  };
  BigUI.setColStyle = function (app, patch) {
    const sh = app.sheet, r = app.range;
    const ps = [];
    for (let c = r.c1; c <= Math.min(r.c2, sh.ncols - 1); c++) {
      const st = Object.assign({}, sh.info.cols[c].style || {});
      for (const k in patch) { if (patch[k] === null) delete st[k]; else st[k] = patch[k]; }
      ps.push(sh.t.setColumnProps(c, { style: st }));
    }
    Promise.all(ps).then(function () { return sh.refreshInfo(); });
  };
  BigUI.toggleColStyle = function (app, k) { const col = app.sheet.info.cols[app.sel.active.c] || {}; const p = {}; p[k] = (col.style && col.style[k]) ? null : true; BigUI.setColStyle(app, p); };

  function insertDelete(app, insert) {
    const r = app.range;
    if (OX.Ops.isFullRows(r)) OVERRIDES[insert ? 'insertRows' : 'deleteRows'](app);
    else if (r.r1 === 0 && r.r2 >= app.sheet.maxRows - 1) OVERRIDES[insert ? 'insertCols' : 'deleteCols'](app);
    else app.toast('In a data table, select whole rows (Shift+Space) or columns (Ctrl+Space) to ' + (insert ? 'insert' : 'delete') + ' them.');
  }

  /** Hook used by OX.Commands.run: returns true if the command was handled for a data table. */
  BigUI.route = function (app, id, arg) {
    if (!BigUI.isBig(app.sheet)) return false;
    if (OVERRIDES[id]) { OVERRIDES[id](app, arg); return true; }
    if (/^numfmt\./.test(id)) { const reg = OX.CommandRegistry.get(id); if (reg) { const m = /Number Format: (.*)/.exec(reg.label); const map = { 'General': 'General', 'Number': '0.00', 'Currency': '$#,##0.00', 'Short Date': 'm/d/yyyy', 'Long Date': 'dddd, mmmm d, yyyy', 'Time': 'h:mm:ss AM/PM', 'Percentage': '0.00%', 'Fraction': '# ?/?', 'Scientific': '0.00E+00', 'Text': '@' }; if (m) { OVERRIDES.numberFormat(app, map[m[1]]); return true; } } }
    if (PASSTHROUGH.indexOf(id) >= 0) return false;
    const reg = OX.CommandRegistry.get(id);
    app.toast('"' + ((reg && reg.label) || id) + '" isn\'t available in data tables (large-data mode). Copy a smaller range to a regular sheet to use it.');
    return true;
  };

  // ----- registration -----
  OX.events.on('init', function (app) {
    OX.CommandRegistry.register({ id: 'bigImport', label: 'Import Large File as Data Table…', category: 'Data', keywords: 'big data million rows csv open huge large dataset', run: function (app2) { BigUI.pickAndImport(app2); } });
    OX.CommandRegistry.register({ id: 'bigManage', label: 'Manage Data Tables…', category: 'Data', keywords: 'big data stored tables storage delete open', run: function (app2) { BigUI.manage(app2); } });
    OX.Ribbon.addGroup('data', { label: 'Large Data', items: [
      { big: true, icon: 'open', label: 'Import Large File', cmd: 'bigImport' },
      { big: true, icon: 'grid', label: 'Data Tables', cmd: 'bigManage' }
    ] });
    void app;
  });
  // keep the visible area's pages loading as the user scrolls
  OX.Grid.addDecorator(function (ctx, grid) {
    const sh = grid.sheet;
    if (!BigUI.isBig(sh) || !grid.visible) return;
    const rows = grid.visible.rowsMain;
    if (!rows.length) return;
    sh.prefetch(rows[0].r, rows[rows.length - 1].r);
    // loading shimmer for rows whose page hasn't arrived yet
    ctx.fillStyle = 'rgba(128,128,128,0.08)';
    for (let i = 0; i < rows.length; i++) {
      if (!sh.isLoaded(rows[i].r)) ctx.fillRect(grid.rowHeaderW, rows[i].y + 3, grid.cssW, rows[i].h - 6);
    }
  });
})(globalThis.OX = globalThis.OX || {});
(function (OX) {
  'use strict';
  /** Paste plain text (TSV) into a data table at the active cell. */
  OX.BigUI.paste = async function (app, text) {
    const sh = app.sheet;
    if (!text) return;
    const rows = OX.Ops.parseTSV(text);
    const a = app.sel.active;
    if (a.r === 0) { app.toast('Paste below the header row.'); return; }
    const edits = [];
    rows.forEach(function (row, i) {
      row.forEach(function (t, j) {
        const c = a.c + j;
        if (c >= sh.ncols || a.r + i > sh.maxRows - 1) return;
        const p = OX.NumFmt.parseInput(t);
        let v = p.formula ? t : (p.value === undefined ? null : p.value);
        if (v instanceof OX.FormulaError) v = { e: v.code };
        edits.push({ row: a.r - 1 + i, col: c, value: v });
      });
    });
    if (edits.length > 1000000) { app.alert('Paste more than 1,000,000 cells into a data table by importing a file instead (Data › Import Large File).'); return; }
    await sh.t.setCells(edits);
    await sh.refreshInfo();
    app.toast('Pasted ' + edits.length.toLocaleString() + ' cells.');
  };
})(globalThis.OX = globalThis.OX || {});
(function (OX) {
  'use strict';
  const BigUI = OX.BigUI;
  const SHEET_ROW_LIMIT = OX.MAX_ROWS;   // .xlsx/.ods row limit (incl. header row)

  /** Copy a data table into a regular in-memory sheet (header + up to the format's row limit). */
  async function materialize(app, bs, onProgress, signal) {
    const sh = new OX.Sheet(app.wb, bs.name);
    const cols = bs.info.cols, ncols = cols.length;
    const styles = cols.map(function (c) { return OX.Style.intern(Object.assign({}, c.style || {}, c.nf ? { nf: c.nf } : {})); });
    cols.forEach(function (c, j) { sh.cells.set(j, { v: c.name, s: OX.Style.intern({ b: true }) }); if (c.width) sh.colWidths.set(j, c.width); });
    const n = Math.min(bs.info.rows, SHEET_ROW_LIMIT - 1);
    for (let start = 0; start < n; start += 10000) {
      if (signal && signal.aborted) throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
      const res = await bs.t.getRows(start, Math.min(10000, n - start), 0, ncols - 1);
      res.values.forEach(function (row, i) {
        const r = start + i + 1;
        row.forEach(function (v, j) {
          if (v === null || v === undefined || v === '') return;
          const cell = { v: v && typeof v === 'object' && v.e ? OX.err(v.e) : v };
          if (styles[j]) cell.s = styles[j];
          sh.cells.set(r * 16384 + j, cell);
        });
      });
      if (onProgress) onProgress({ phase: 'preparing', done: start, total: n });
    }
    sh.freezeRows = 1;
    return { sheet: sh, truncated: bs.info.rows > n };
  }

  /** Returns true when it took over the save (async decision / alternative export). */
  BigUI.interceptSave = function (app, fmt, name, reuseHandle) {
    const bigs = app.wb.sheets.filter(BigUI.isBig);
    if (!bigs.length) return false;
    // a decision made for this save flow (it may call saveAs again, e.g. after export validation) still applies
    const d = app._bigSaveDecision;
    // (only when export validation re-enters this same save; every new save asks again)
    if (d && d.fmt === fmt && (app._bigSaveGo || app._exportChecked) && Date.now() - d.t < 600000) { app._bigSaveGo = false; app._bigSwap = d.swap; return false; }
    const active = BigUI.isBig(app.sheet);
    const h = OX.h;
    if (fmt === 'csv' || fmt === 'tsv') {
      if (!active) return false;
      BigUI.exportCSV(app, fmt === 'tsv' ? '\t' : ',');
      return true;
    }
    if (fmt === 'html' || fmt === 'json') {
      if (!active) return false;
      app.alert('Data tables can be exported as CSV (File › Export › CSV). ' + fmt.toUpperCase() + ' export works for regular sheets.');
      return true;
    }
    const again = function (swap) {
      app._bigSaveDecision = { fmt: fmt, swap: swap, version: app.wb.version, t: Date.now() };
      app._bigSaveGo = true;   // one-shot: this call proceeds with the decision
      try { app.saveAs(fmt, name, reuseHandle); } finally { app._bigSaveGo = false; setTimeout(function () { app._bigSwap = null; }, 0); }
    };
    const list = h('ul', bigs.map(function (b) { return h('li', '“' + b.name + '” — ' + b.info.rows.toLocaleString() + ' rows × ' + b.info.cols.length + ' columns'); }));
    if (fmt === 'osheet') {
      OX.Dialogs.dialog({ title: 'Data tables and .osheet files', width: 520, body: [
        h('p', 'This workbook contains data tables:'), list,
        h('p', 'Their data stays in this browser\'s storage on this computer (it can be far larger than a file). The .osheet file keeps a link, so the tables reopen here. To move the data elsewhere, export each data table as CSV.')],
      buttons: [{ label: 'Cancel' }, { label: 'Save', primary: true, action: function () { setTimeout(function () { again(null); }, 0); } }] });
      return true;
    }
    // xlsx / ods
    const tooBig = bigs.some(function (b) { return b.info.rows > SHEET_ROW_LIMIT - 1; });
    OX.Dialogs.dialog({ title: 'Data tables in a .' + fmt + ' file', width: 560, body: [
      h('p', 'This workbook contains data tables, which aren\'t stored in .' + fmt + ' files automatically:'), list,
      h('p', 'Include them to write their rows as regular sheets' + (tooBig ? ' — .' + fmt + ' sheets hold at most 1,048,576 rows, so only the first 1,048,575 data rows of larger tables fit (export those as CSV to keep everything).' : '.')),
      h('p.hint', 'Leaving them out saves the other sheets only. Nothing is ever dropped silently.')],
    buttons: [
      { label: 'Cancel' },
      { label: 'Save Without Data Tables', action: function () { setTimeout(function () { again(function (sheets) { return sheets.filter(function (s) { return !BigUI.isBig(s); }); }); }, 0); } },
      { label: 'Include Data Tables', primary: true, action: function () {
        setTimeout(async function () {
          const pr = BigUI.progress('Preparing data tables', true);
          const map = new Map();
          try {
            for (const b of bigs) { const m = await materialize(app, b, pr.update, pr.signal); map.set(b, m.sheet); }
          } catch (e) { pr.close(); if (!(e && e.name === 'AbortError')) app.alert('Could not prepare the data tables: ' + e.message); return; }
          pr.close();
          again(function (sheets) { return sheets.map(function (s) { return map.get(s) || s; }); });
          if (tooBig) app.toast('Saved the first 1,048,575 rows of the larger data tables (the .' + fmt + ' limit). Use CSV export for the full data.');
        }, 0);
      } }] });
    return true;
  };
  BigUI.materialize = materialize;
})(globalThis.OX = globalThis.OX || {});
