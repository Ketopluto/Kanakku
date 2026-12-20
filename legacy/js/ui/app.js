/* Application controller: wires the workbook, grid, editor, ribbon, menus, dialogs and file I/O. */
(function (OX) {
  'use strict';
  const Ops = OX.Ops;
  const $ = function (sel, root) { return (root || document).querySelector(sel); };
  const AUTOSAVE_KEY = 'opensheet.autosave.v1';
  // A copy also goes to the clipboard whole, as this type (Ops.clipToData), beside text/plain and text/html for
  // other applications: the page of another workbook (another window or tab) has an app.clip of its own, so it
  // pastes our copy from this, formulas and all. Browsers keep such types in a clipboard format of their own,
  // which other applications ignore.
  const CLIP_TYPE = 'application/x-kanakku-clip+json';
  const bookIds = new WeakMap();
  let clipSeq = 0;
  /** Which workbook a copy came from: an id of the workbook object, fresh in each page. */
  function bookId(wb) {
    let id = bookIds.get(wb);
    if (!id) {
      id = (globalThis.crypto && crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + '-' + Math.random().toString(36).slice(2));
      bookIds.set(wb, id);
    }
    return id;
  }

  const THEMES = {
    light: { cellBg: '#FFFFFF', grid: '#E1E1E1', text: '#000000', headerBg: '#F5F5F5', headerText: '#444444', headerLine: '#D4D4D4',
      headerSel: '#E1E1E1', headerSelStrong: '#C8D9C8', headerSelText: '#185C37', selFill: 'rgba(33,115,70,0.12)', selBorder: '#217346', freezeLine: '#9A9A9A' },
    dark: { cellBg: '#FFFFFF', grid: '#E1E1E1', text: '#000000', headerBg: '#2B2B2B', headerText: '#CFCFCF', headerLine: '#3D3D3D',
      headerSel: '#3A4A3F', headerSelStrong: '#41614B', headerSelText: '#9FE0B4', selFill: 'rgba(33,115,70,0.14)', selBorder: '#2E8B57', freezeLine: '#777777' }
  };

  // Minimal IndexedDB key/value store (falls back to memory). IndexedDB is bounded only by the
  // browser's disk quota (typically a large share of free disk), unlike localStorage's ~5 MB.
  OX.Store = (function () {
    let dbp = null;
    const mem = new Map();
    function db() {
      if (dbp) return dbp;
      dbp = new Promise(function (res, rej) {
        if (typeof indexedDB === 'undefined') { rej(new Error('no indexedDB')); return; }
        const req = indexedDB.open('opensheet', 1);
        req.onupgradeneeded = function () { req.result.createObjectStore('kv'); };
        req.onsuccess = function () { res(req.result); };
        req.onerror = function () { rej(req.error); };
      });
      return dbp;
    }
    function tx(mode, fn) {
      return db().then(function (d) {
        return new Promise(function (res, rej) {
          const t = d.transaction('kv', mode);
          const r = fn(t.objectStore('kv'));
          t.oncomplete = function () { res(r && r.result); };
          t.onerror = function () { rej(t.error); };
          t.onabort = function () { rej(t.error); };
        });
      });
    }
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () { /* ignore */ });
    return {
      get: function (k) { return tx('readonly', function (s) { return s.get(k); }).catch(function () { return mem.get(k); }); },
      set: function (k, v) { return tx('readwrite', function (s) { return s.put(v, k); }).catch(function (e) { mem.set(k, v); throw e; }); },
      del: function (k) { mem.delete(k); return tx('readwrite', function (s) { return s.delete(k); }); }
    };
  })();

  class App {
    constructor() {
      this.fileName = 'Book1';
      this.fileFormat = null;
      this.fileHandle = null;
      this.dirty = false;
      this.clip = null;
      this.lastCopyText = null;
      this.theme = THEMES.light;
    }

    init() {
      const self = this;
      this.applyTheme();
      this.gridHost = $('#grid-host');
      this.nameBox = $('#namebox');
      this.formulaInput = $('#formula-input');
      this.keysink = $('#keysink');
      this.statusMode = $('#status-mode');
      this.statusStats = $('#status-stats');
      this.grid = null;
      this.setWorkbook(OX.Workbook.create(1), true);
      this.grid = new OX.Grid(this, this.gridHost);
      this.editor = new OX.Editor(this, this.gridHost, this.formulaInput);
      this.charts = new OX.Charts(this);
      OX.registerBuiltinCommands();
      OX.events.emit('init', this);  // feature modules register commands / ribbon groups here
      if (OX.Keymap) OX.Keymap.stamp(); // shortcuts from the keymap for commands registered without one (tooltips)
      if (OX.Settings.get('ribbonCollapsed')) document.body.classList.add('ribbon-collapsed');
      OX.Ribbon.build(this);
      if (OX.StatusStats) OX.StatusStats.bind(this);   // right-click the status bar to pick its statistics
      const search = document.getElementById('cmd-search');
      if (search) {
        search.placeholder = 'Search (' + (OX.isMac ? '⌥Q' : 'Alt+Q') + ')';
        search.addEventListener('focus', function () { search.blur(); OX.Palette.open(self); });
      }
      this.bindKeys();
      this.bindClipboard();
      this.bindFormulaBar();
      this.bindDragDrop();
      this.renderTabs();
      this.onSelectionChange();
      this.grid.updateSpacer();
      this.grid.requestRender();
      this.focusGrid();
      window.addEventListener('beforeunload', function (e) {
        // Autosave is only a recovery copy: warn whenever there are changes not saved to a file.
        if (self.dirty) { self.autosaveNow(); e.preventDefault(); e.returnValue = ''; return ''; }
      });
      if (window.matchMedia) {
        const mq = window.matchMedia('(prefers-color-scheme: dark)');
        const upd = function () { self.applyTheme(); self.grid && self.grid.requestRender(); };
        if (mq.addEventListener) mq.addEventListener('change', upd); else if (mq.addListener) mq.addListener(upd);
      }
      this.updateTitle();
      // restore the autosaved session / offer crash recovery (journal in IndexedDB: see persistence.js)
      if (OX.Persistence) OX.Persistence.startup(this);
      else OX.Store.get(AUTOSAVE_KEY).then(function (rec) {
        if (!rec || !rec.json || !OX.Native || self.dirty) return;
        try {
          const wb = OX.Native.deserialize(rec.json);
          self.fileName = rec.fileName || 'Book1';
          self.fileFormat = rec.fileFormat || null;
          self.setWorkbook(wb);
          self.dirty = !!rec.dirty;
          self.updateTitle();
          self.toast(rec.dirty ? 'Recovered unsaved changes from your previous session. Save them to a file to keep them.' : 'Restored your previous session. Use File › New to start fresh.');
        } catch (e) { console.warn('Autosave restore failed', e); }
      }).catch(function () { /* storage unavailable */ });
      setInterval(function () { self.tickVolatile(); }, 60000);
    }

    applyTheme() {
      let mode = 'light';
      try { mode = localStorage.getItem('opensheet.theme') || 'auto'; } catch (e) { mode = 'auto'; }
      const dark = mode === 'dark' || (mode === 'auto' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
      document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
      // accent color drives chrome (CSS tokens) and the canvas selection colors
      const accent = (OX.Settings && OX.Settings.get('accent')) || '#217346';
      const rgb = [1, 3, 5].map(function (i) { return parseInt(accent.slice(i, i + 2), 16); });
      const shade = function (f) { return '#' + rgb.map(function (v) { return Math.max(0, Math.min(255, Math.round(v * f))).toString(16).padStart(2, '0'); }).join(''); };
      const root = document.documentElement.style;
      root.setProperty('--accent', accent);
      root.setProperty('--accent-strong', shade(0.78));
      root.setProperty('--accent-soft', 'rgba(' + rgb.join(',') + ',' + (dark ? 0.2 : 0.12) + ')');
      const base = dark ? THEMES.dark : THEMES.light;
      this.theme = Object.assign({}, base, {
        selBorder: dark ? shade(1.25) : accent,
        selFill: 'rgba(' + rgb.join(',') + ',' + (dark ? 0.14 : 0.12) + ')',
        headerSelText: dark ? shade(1.6) : shade(0.78),
        headerSelStrong: dark ? 'rgba(' + rgb.join(',') + ',0.45)' : 'rgba(' + rgb.join(',') + ',0.25)'
      });
    }

    setWorkbook(wb, initial) {
      const self = this;
      this.wb = wb;
      if (!wb.sheets.length) wb.sheets.push(new OX.Sheet(wb, 'Sheet1'));
      if (wb.activeSheet === undefined || wb.activeSheet >= wb.sheets.length) wb.activeSheet = 0;
      this.sheet = wb.sheets[wb.activeSheet];
      wb.on(function (evt) { self.onWorkbookChange(evt); });
      if (OX.Persistence) OX.Persistence.onWorkbook(this, wb, initial);
      wb.recalc();
      if (OX.BigUI && wb.sheets.some(function (s) { return s.kind === 'table'; })) OX.BigUI.attach(this, wb);
      if (!initial && this.grid) {
        this.grid.sel = { ranges: [{ r1: 0, c1: 0, r2: 0, c2: 0 }], active: { r: 0, c: 0 }, anchor: { r: 0, c: 0 } };
        this.grid.scrollY = 0; this.grid.scroller.scrollLeft = 0;
        this.grid.copyRect = null; this.clip = null;
        this.grid.axisKey = null;
        this.renderTabs();
        this.onSelectionChange();
        this.charts.render();
        this.grid.updateSpacer();
        this.grid.requestRender();
      }
    }

    get sel() { return this.grid.sel; }
    get range() { return this.grid.range; }

    // ----- change notifications -----
    onWorkbookChange(evt) {
      this.dirty = true;
      if (!this.wb.sheets.includes(this.sheet)) { this.wb.activeSheet = Math.min(this.wb.activeSheet, this.wb.sheets.length - 1); this.sheet = this.wb.sheets[this.wb.activeSheet]; }
      this.grid.axisKey = null;
      this.grid.updateSpacer();
      this.grid.requestRender();
      this.renderTabs();
      this.updateFormulaBar();
      this.updateStatus();
      this.charts.render();
      OX.Ribbon.refresh(this);
      this.scheduleAutosave();
      OX.events.emit('change', evt);
      this.updateTitle();
      if (this.wb.circular.length && !this._circWarned) {
        this._circWarned = true;
        this.toast('Circular reference: ' + this.wb.circular.slice(0, 3).join(', ') + '. The formula refers to its own cell, directly or indirectly.');
      }
      if (!this.wb.circular.length) this._circWarned = false;
      void evt;
    }

    onSelectionChange() {
      const a = this.sel.active, r = this.range;
      OX.events.emit('selection', this);
      if (!this.editor || !this.editor.active) {
        const v = this.sheet.getValue(a.r, a.c);
        const st = this.sheet.styleAt(a.r, a.c);
        const txt = v === null ? 'blank' : OX.NumFmt.format(v, st && st.nf).text;
        const multi = !(r.r1 === r.r2 && r.c1 === r.c2);
        OX.announce(OX.addr(a.r, a.c) + ', ' + txt + (multi ? ', ' + OX.rangeAddr(r.r1, r.c1, Math.min(r.r2, OX.ROWS() - 1), Math.min(r.c2, OX.MAX_COLS - 1)) + ' selected' : ''));
      }
      const single = r.r1 === r.r2 && r.c1 === r.c2 || (this.sheet.mergeAt(a.r, a.c) && this.sel.ranges.length === 1 && (function (m) { return m.r1 === r.r1 && m.c1 === r.c1 && m.r2 === r.r2 && m.c2 === r.c2; })(this.sheet.mergeAt(a.r, a.c)));
      if (document.activeElement !== this.nameBox) {
        if (single) this.nameBox.value = this.nameForRange(r) || OX.addr(a.r, a.c);
        else {
          const nm = this.nameForRange(r);
          this.nameBox.value = nm || (this.grid.dragging === 'cells' ? (r.r2 - r.r1 + 1) + 'R x ' + (r.c2 - r.c1 + 1) + 'C' : OX.addr(a.r, a.c));
        }
      }
      this.updateFormulaBar();
      this.updateStatus();
      OX.Ribbon.refresh(this);
      this.charts.deselect();
    }
    nameForRange(r) {
      let found = null;
      const sh = this.sheet;
      this.wb.names.forEach(function (d) {
        const a = d.ast;
        if (a.t === 'ref' && a.r1 === r.r1 && a.c1 === r.c1 && a.r2 === r.r2 && a.c2 === r.c2 && (!a.sheet || a.sheet.toLowerCase() === sh.name.toLowerCase())) found = d.name;
      });
      return found;
    }

    updateFormulaBar() {
      if (this.editor && this.editor.active) return;
      const a = this.sel.active;
      const anc = this.sheet.spillAnchor(a.r, a.c);
      let v = this.sheet.getInput(a.r, a.c);
      if (!v && anc) {
        const ac = this.sheet.getCell(anc.r, anc.c);
        v = ac && ac.f ? '=' + OX.Formula.toString(ac.f) : '';
        this.formulaInput.classList.add('ghost');
      } else this.formulaInput.classList.remove('ghost');
      this.formulaInput.value = v;
    }

    updateStatus() {
      const sh = this.sheet, wb = this.wb;
      if (OX.BigUI && OX.BigUI.isBig(sh)) { OX.BigUI.status(this); if (!this.editor || !this.editor.active) this.setStatus('Ready'); return; }
      let sum = 0, count = 0, numCount = 0, min = Infinity, max = -Infinity;
      let cells = 0;
      const self = this;
      this.sel.ranges.forEach(function (rr) {
        const r = Ops.isFullCols(rr) || Ops.isFullRows(rr) ? Ops.clipToUsed(sh, rr) : rr;
        const area = (r.r2 - r.r1 + 1) * (r.c2 - r.c1 + 1);
        cells += area;
        wb.forEachValue(new OX.Ref(sh, r.r1, r.c1, r.r2, r.c2), function (v, rr2) {
          if (sh.isRowHidden(rr2)) return;
          count++;
          if (typeof v === 'number') { sum += v; numCount++; if (v < min) min = v; if (v > max) max = v; }
        });
      });
      const out = [];
      if (count > 1 || (cells > 1 && count >= 1)) {
        const nf = (sh.styleAt(this.sel.active.r, this.sel.active.c) || {}).nf;
        const fmt = function (x) { return OX.NumFmt.format(x, nf && !/@/.test(nf) ? nf : null).text; };
        const stats = numCount
          ? { average: fmt(sum / numCount), count: String(count), numCount: String(numCount), min: fmt(min), max: fmt(max), sum: fmt(OX.round15(sum)) }
          : { count: String(count) };
        // the ones picked by right-clicking the status bar (js/ui/statusstats.js): Average, Count, Sum by default
        if (OX.StatusStats) out.push.apply(out, OX.StatusStats.compose(stats));
        else Object.keys(stats).forEach(function (k) { out.push(k + ': ' + stats[k]); });
      } else if (OX.StatusStats) OX.StatusStats.compose({});
      const size = OX.selectionSize ? OX.selectionSize(this) : '';
      this.statusStats.textContent = (size ? [size] : []).concat(out).join('    ');
      if (this.selModeText && (!this.editor || !this.editor.active)) { this.setStatus(this.selModeText); return; }
      if (!this.editor || !this.editor.active) this.setStatus(this.wb.circular.length ? 'Circular References: ' + this.wb.circular[0] : (wb.calcMode === 'manual' && this._needsCalc ? 'Calculate' : 'Ready'));
      void self;
    }
    setStatus(t) { this.statusMode.textContent = t; }

    onEditStart() { this.setStatus(this.editor.mode === 'edit' ? 'Edit' : 'Enter'); this.grid.copyRect = this.grid.copyRect; }
    onEditEnd() { this.updateFormulaBar(); this.updateStatus(); }
    onGridScroll() { if (this.editor.active) this.editor.position(); this.charts.position(); }
    onGridRendered() { this.charts.position(); }

    focusGrid() {
      if (this.editor && this.editor.active) return;
      this.keysink.value = ' ';
      this.keysink.select();
      this.keysink.focus({ preventScroll: true });
    }

    sheetProtected() { return false; }

    updateTitle() {
      document.title = this.fileName + (this.dirty ? ' •' : '') + ' — Kanakku';
      const t = $('#doc-title');
      if (t) t.textContent = this.fileName;
    }

    // ----- running commands with error reporting -----
    run(fn) {
      try { return fn(); } catch (e) {
        console.error(e);
        this.alert(e.message || String(e));
        return null;
      }
    }

    undo() {
      if (this.editor.active) this.editor.cancel();
      // data tables keep their own edit history (values live in the columnar store)
      if (OX.BigUI && OX.BigUI.isBig(this.sheet)) { OX.BigUI.undo(this, this.sheet, false); return; }
      const tx = this.wb.undo(); if (tx) this.afterUndoRedo(tx);
    }
    redo() {
      if (this.editor.active) return;
      if (OX.BigUI && OX.BigUI.isBig(this.sheet)) { OX.BigUI.undo(this, this.sheet, true); return; }
      const tx = this.wb.redo(); if (tx) this.afterUndoRedo(tx);
    }
    afterUndoRedo(tx) {
      // select the changed cells on the current sheet when possible
      let r1 = Infinity, c1 = Infinity, r2 = -1, c2 = -1, sheet = null;
      tx.cells.forEach(function (rec) {
        const r = Math.floor(rec.key / 16384), c = rec.key % 16384;
        sheet = sheet || rec.sheet;
        if (rec.sheet !== sheet) return;
        r1 = Math.min(r1, r); c1 = Math.min(c1, c); r2 = Math.max(r2, r); c2 = Math.max(c2, c);
      });
      if (sheet && this.wb.sheets.includes(sheet)) {
        if (sheet !== this.sheet) this.activateSheet(this.wb.sheets.indexOf(sheet));
        if (r2 >= 0 && (r2 - r1) * (c2 - c1) < 1e6) { this.grid.selectRect({ r1: r1, c1: c1, r2: r2, c2: c2 }); this.grid.scrollTo(r1, c1); }
      }
    }

    // ----- navigation -----
    moveAfterEntry(dir) {
      const s = this.sel, rr = this.range;
      const multi = !(rr.r1 === rr.r2 && rr.c1 === rr.c2) && this.sel.ranges.length === 1 && !this.isMergeSel();
      let r = s.active.r, c = s.active.c;
      const m = this.sheet.mergeAt(r, c);
      if (multi) {
        // move within the selection, wrapping
        if (dir === 'down') { r++; if (r > rr.r2) { r = rr.r1; c++; if (c > rr.c2) c = rr.c1; } }
        else if (dir === 'up') { r--; if (r < rr.r1) { r = rr.r2; c--; if (c < rr.c1) c = rr.c2; } }
        else if (dir === 'right') { c++; if (c > rr.c2) { c = rr.c1; r++; if (r > rr.r2) r = rr.r1; } }
        else if (dir === 'left') { c--; if (c < rr.c1) { c = rr.c2; r--; if (r < rr.r1) r = rr.r2; } }
        s.active = { r: r, c: c };
        this.onSelectionChange(); this.grid.scrollTo(r, c); this.grid.requestRender();
        return;
      }
      if (dir === 'down') r = (m ? m.r2 : r) + 1;
      else if (dir === 'up') r = r - 1;
      else if (dir === 'right') c = (m ? m.c2 : c) + 1;
      else if (dir === 'left') c = c - 1;
      if (dir === 'down' || dir === 'up') { while (r > 0 && r < OX.ROWS() - 1 && this.sheet.isRowHidden(r)) r += dir === 'down' ? 1 : -1; }
      if (dir === 'down' && this._tabStartCol !== undefined) { c = this._tabStartCol; this._tabStartCol = undefined; }
      if (dir === 'right' || dir === 'left') { if (this._tabStartCol === undefined && dir === 'right') this._tabStartCol = s.active.c; }
      this.grid.select(r, c);
      this.grid.scrollTo(Math.max(0, r), Math.max(0, c));
    }
    isMergeSel() {
      const r = this.range, m = this.sheet.mergeAt(r.r1, r.c1);
      return !!(m && m.r1 === r.r1 && m.c1 === r.c1 && m.r2 === r.r2 && m.c2 === r.c2);
    }

    /** Ctrl+Arrow: jump to edge of data region. */
    jump(r, c, dr, dc) {
      const sh = this.sheet;
      // data tables are dense and paged from disk: Ctrl/Cmd+Arrow goes to the table edge
      if (OX.BigUI && OX.BigUI.isBig(sh)) {
        if (dr) return { r: dr > 0 ? sh.maxRows - 1 : (r > 1 ? 1 : 0), c: c };
        return { r: r, c: dc > 0 ? Math.max(0, sh.ncols - 1) : 0 };
      }
      const has = function (rr, cc) { return sh.getValue(rr, cc) !== null; };
      const maxR = OX.ROWS() - 1, maxC = OX.MAX_COLS - 1;
      const ext = sh.usedExtent();
      let nr = r, nc = c;
      const step = function () { nr += dr; nc += dc; return nr >= 0 && nc >= 0 && nr <= maxR && nc <= maxC; };
      const nextHas = function () { const rr = nr + dr, cc = nc + dc; return rr >= 0 && cc >= 0 && rr <= maxR && cc <= maxC && has(rr, cc); };
      if (has(nr, nc) && nextHas()) {
        while (nextHas()) step();
        return { r: nr, c: nc };
      }
      // move to next non-empty cell or the sheet edge
      while (step()) {
        if (has(nr, nc)) return { r: nr, c: nc };
        if ((dr > 0 && nr > ext.r2) || (dc > 0 && nc > ext.c2)) { return { r: dr > 0 ? maxR : nr, c: dc > 0 ? maxC : nc }; }
      }
      return { r: Math.max(0, Math.min(maxR, nr)), c: Math.max(0, Math.min(maxC, nc)) };
    }

    moveSelection(dr, dc, extend, jump) {
      const s = this.sel;
      if (extend) {
        // move the far corner
        const rr = this.range;
        let fr = s.anchor.r === rr.r1 ? rr.r2 : rr.r1, fc = s.anchor.c === rr.c1 ? rr.c2 : rr.c1;
        if (jump) { const p = this.jump(fr, fc, dr, dc); fr = p.r; fc = p.c; }
        else {
          fr += dr; fc += dc;
          while (dr && fr > 0 && fr < OX.ROWS() - 1 && this.sheet.isRowHidden(fr)) fr += dr;
          while (dc && fc > 0 && fc < OX.MAX_COLS - 1 && this.sheet.hiddenCols.has(fc)) fc += dc;
        }
        fr = Math.max(0, Math.min(OX.ROWS() - 1, fr)); fc = Math.max(0, Math.min(OX.MAX_COLS - 1, fc));
        this.grid.select(fr, fc, true);
        this.grid.scrollTo(fr, fc);
        return;
      }
      let r = s.active.r, c = s.active.c;
      const m = this.sheet.mergeAt(r, c);
      if (jump) { const p = this.jump(r, c, dr, dc); r = p.r; c = p.c; }
      else {
        if (m) { if (dr > 0) r = m.r2; if (dc > 0) c = m.c2; }
        r += dr; c += dc;
        while (dr && r > 0 && r < OX.ROWS() - 1 && this.sheet.isRowHidden(r)) r += dr;
        while (dc && c > 0 && c < OX.MAX_COLS - 1 && this.sheet.hiddenCols.has(c)) c += dc;
      }
      r = Math.max(0, Math.min(OX.ROWS() - 1, r)); c = Math.max(0, Math.min(OX.MAX_COLS - 1, c));
      this._tabStartCol = undefined;
      this.grid.select(r, c);
      this.grid.scrollTo(r, c);
    }

    gotoRef(text) {
      text = String(text).trim();
      if (!text) return false;
      // defined name?
      let def = this.wb.lookupName(text, this.sheet);
      let sheet = this.sheet, rect = null;
      if (def && def.ast.t === 'ref') {
        sheet = def.ast.sheet ? this.wb.getSheet(def.ast.sheet) : this.sheet;
        rect = { r1: def.ast.r1, c1: def.ast.c1, r2: def.ast.r2, c2: def.ast.c2 };
      } else {
        let t = text, sh = null;
        const bang = t.lastIndexOf('!');
        if (bang > 0) { sh = t.slice(0, bang).replace(/^'|'$/g, '').replace(/''/g, "'"); t = t.slice(bang + 1); }
        rect = OX.parseRange(t.replace(/\$/g, ''));
        if (sh) sheet = this.wb.getSheet(sh);
        // data tables can have far more rows than Excel's 1,048,576 (which OX.parseRange enforces)
        if (!rect && sheet && sheet.maxRows > OX.MAX_ROWS) {
          const m = /^([A-Za-z]{1,3})(\d+)(?::([A-Za-z]{1,3})(\d+))?$/.exec(t.replace(/\$/g, ''));
          if (m) {
            const r1 = parseInt(m[2], 10) - 1, c1 = OX.nameToCol(m[1]);
            const r2 = m[3] ? parseInt(m[4], 10) - 1 : r1, c2 = m[3] ? OX.nameToCol(m[3]) : c1;
            if (r1 >= 0 && r2 >= 0 && Math.max(r1, r2) < sheet.maxRows) rect = { r1: Math.min(r1, r2), c1: Math.min(c1, c2), r2: Math.max(r1, r2), c2: Math.max(c1, c2) };
          }
        }
      }
      if (!rect || !sheet) return false;
      if (sheet !== this.sheet) this.activateSheet(this.wb.sheets.indexOf(sheet));
      this.grid.selectRect(rect, { r: rect.r1, c: rect.c1 });
      this.grid.scrollTo(rect.r1, rect.c1);
      return true;
    }

    // ----- sheets -----
    activateSheet(i) {
      if (this.editor.active && !this.editor.isFormula()) { if (!this.editor.commit()) return; }
      if (i < 0 || i >= this.wb.sheets.length) return;
      const sh = this.wb.sheets[i];
      if (this.sheet) this.sheet._sel = { sel: OX.deepClone(this.grid.sel), st: this.grid.scrollY, sl: this.grid.scroller.scrollLeft };
      this.wb.activeSheet = i;
      this.sheet = sh;
      this.grid.axisKey = null;
      const saved = sh._sel;
      if (saved) this.grid.sel = saved.sel;
      else this.grid.sel = { ranges: [{ r1: 0, c1: 0, r2: 0, c2: 0 }], active: { r: 0, c: 0 }, anchor: { r: 0, c: 0 } };
      this.grid.extraRows = 0; this.grid.extraCols = 0;
      this.grid.updateSpacer();
      this.grid.scrollY = saved ? saved.st : 0;
      this.grid.scroller.scrollLeft = saved ? saved.sl : 0;
      this.renderTabs();
      this.onSelectionChange();
      this.charts.render();
      this.grid.requestRender();
      OX.Ribbon.refresh(this);
      OX.events.emit('sheet', sh);
      if (!this.editor.active) this.focusGrid();
    }

    renderTabs() {
      const host = $('#sheet-tabs');
      if (!host) return;
      const self = this;
      host.innerHTML = '';
      this.wb.sheets.forEach(function (sh, i) {
        if (sh.hidden && sh !== self.sheet) return;
        const t = document.createElement('div');
        t.className = 'sheet-tab' + (sh === self.sheet ? ' active' : '') + (OX.SheetGroup && sh !== self.sheet && OX.SheetGroup.has(self, sh) ? ' grouped' : '');
        t.textContent = sh.name;
        t.title = sh.name;
        if (sh.tabColor) t.style.setProperty('--tab-color', sh.tabColor);
        t.addEventListener('mousedown', function (e) { if (e.button === 0 && !(OX.SheetGroup && OX.SheetGroup.click(self, sh, e))) self.activateSheet(i); }); // js/ui/sheetgroup.js
        t.addEventListener('dblclick', function () { self.renameSheetInline(t, sh); });
        t.addEventListener('contextmenu', function (e) { e.preventDefault(); self.activateSheet(i); self.openTabMenu(sh, e.clientX, e.clientY); });
        OX.SheetTabs.bindDrag(self, t, sh); // drag along the strip to move, Ctrl/Option to copy (js/ui/sheettabs.js)
        host.appendChild(t);
      });
      const add = $('#add-sheet');
      if (add && !add._bound) { add._bound = true; add.addEventListener('click', function () { self.cmd('insertSheet'); }); }
    }

    renameSheetInline(tab, sh) {
      const self = this;
      const input = document.createElement('input');
      input.className = 'tab-rename';
      input.value = sh.name;
      tab.textContent = '';
      tab.appendChild(input);
      input.focus(); input.select();
      let done = false;
      const finish = function (ok) {
        if (done) return; done = true;
        if (ok && input.value.trim() && input.value !== sh.name) {
          const nv = input.value.trim();
          self.run(function () { self.wb.tx('Rename sheet', function () { self.wb.renameSheet(sh, nv); }); });
        }
        self.renderTabs();
        self.focusGrid();
      };
      input.addEventListener('keydown', function (e) { e.stopPropagation(); if (e.key === 'Enter') finish(true); if (e.key === 'Escape') finish(false); });
      input.addEventListener('blur', function () { finish(true); });
    }

    openTabMenu(sh, x, y) {
      const self = this;
      OX.Menu.open([
        { label: 'Insert Sheet', action: function () { self.cmd('insertSheet'); } },
        { label: 'Delete', action: function () { self.cmd('deleteSheet'); }, disabled: this.wb.sheets.length < 2 },
        { label: 'Rename', action: function () { const t = Array.from(document.querySelectorAll('#sheet-tabs .sheet-tab')).find(function (x) { return x._sheet === sh; }); if (t) self.renameSheetInline(t, sh); } },
        { label: 'Move or Copy…', action: function () { OX.SheetTabs.moveOrCopy(self, sh); } },
        { label: 'Duplicate', action: function () { self.cmd('duplicateSheet'); } },
        { label: 'Move Left', action: function () { const i = self.wb.sheets.indexOf(sh); if (i > 0) { self.wb.tx('Move sheet', function () { self.wb.moveSheet(sh, i - 1); }); } }, disabled: this.wb.sheets.indexOf(sh) === 0 },
        { label: 'Move Right', action: function () { const i = self.wb.sheets.indexOf(sh); if (i < self.wb.sheets.length - 1) { self.wb.tx('Move sheet', function () { self.wb.moveSheet(sh, i + 1); }); } }, disabled: this.wb.sheets.indexOf(sh) === this.wb.sheets.length - 1 },
        { label: 'Hide', disabled: this.wb.sheets.filter(function (s) { return !s.hidden; }).length < 2, action: function () {
          self.wb.tx('Hide sheet', function () { self.wb.setProp(sh, 'hidden', true); });
          self.activateSheet(self.wb.sheets.findIndex(function (s) { return !s.hidden; }));
        } },
        { label: 'Unhide', disabled: !this.wb.sheets.some(function (s) { return s.hidden; }), submenu: this.wb.sheets.filter(function (s) { return s.hidden; }).map(function (s) {
          return { label: s.name, action: function () { self.wb.tx('Unhide sheet', function () { self.wb.setProp(s, 'hidden', false); }); self.activateSheet(self.wb.sheets.indexOf(s)); } };
        }) },
        { sep: true },
        { label: 'Select All Sheets', action: function () { self.cmd('sheets.selectAll'); } },
        { label: 'Ungroup Sheets', disabled: !(OX.SheetGroup && OX.SheetGroup.active(self)), action: function () { self.cmd('sheets.ungroup'); } },
        { sep: true },
        { label: 'Tab Color', submenu: ['#C00000', '#FF0000', '#FFC000', '#FFFF00', '#92D050', '#00B050', '#00B0F0', '#0070C0', '#002060', '#7030A0', null].map(function (c) {
          return { label: c ? '■' : 'No Color', color: c, action: function () { self.wb.tx('Tab color', function () { self.wb.setProp(sh, 'tabColor', c); }); } };
        }) }
      ], x, y);
    }

    // ----- keyboard -----
    bindKeys() {
      const self = this, ks = this.keysink;
      ks.addEventListener('keydown', function (e) { self.onGridKey(e); });
      ks.addEventListener('compositionstart', function () {
        if (!self.editor.active) self.editor.start('', 'enter');
      });
      ks.addEventListener('input', function () {
        // characters that reached the keysink (e.g. dead keys) start editing
        const v = ks.value.replace(/^ /, '');
        if (v && !self.editor.active) { self.editor.start(v, 'enter'); }
        ks.value = ' ';
      });
      document.addEventListener('keydown', function (e) {
        // global shortcuts that should work while focus is in ribbon controls
        const mod = e.ctrlKey || e.metaKey;
        if (e.target === ks || self.editor.active || e.target.closest && e.target.closest('.dialog')) return;
        if (mod && (e.key === 's' || e.key === 'S')) { e.preventDefault(); self.cmd(e.shiftKey ? 'saveAs' : 'save'); }
        if (mod && (e.key === 'o' || e.key === 'O')) { e.preventDefault(); self.cmd('open'); }
        if ((e.altKey && e.code === 'KeyQ' && !mod) || (OX.isMac && e.metaKey && e.shiftKey && e.code === 'KeyP')) { e.preventDefault(); OX.Palette.open(self); }
        if (e.key === 'F6') { e.preventDefault(); OX.cycleRegion(self, e.shiftKey); }
        if (mod && (e.key === 'z' || e.key === 'Z') && e.target.tagName !== 'INPUT') { e.preventDefault(); if (e.shiftKey) self.redo(); else self.undo(); }
      });
    }

    onGridKey(e) {
      const self = this;
      const mod = e.ctrlKey || e.metaKey;
      const sh = this.sheet;
      const k = e.key;
      if (this.charts.selected && (k === 'Delete' || k === 'Backspace')) { e.preventDefault(); this.charts.deleteSelected(); return; }
      const handled = function () { e.preventDefault(); e.stopPropagation(); };
      if (OX.Keymap && OX.Keymap.handle(this, e, 'grid')) return;
      if ((e.altKey && e.code === 'KeyQ' && !mod) || (OX.isMac && e.metaKey && e.shiftKey && e.code === 'KeyP')) { handled(); OX.Palette.open(this); return; }
      if (mod && !e.altKey) {
        switch (k.length === 1 ? k.toLowerCase() : k) {
          case 'z': handled(); if (e.shiftKey) this.redo(); else this.undo(); return;
          case 'y': handled(); this.redo(); return;
          case 'b': handled(); this.cmd('bold'); return;
          case 'i': handled(); this.cmd('italic'); return;
          case 'u': handled(); this.cmd('underline'); return;
          case '5': if (!e.shiftKey) { handled(); this.cmd('strike'); return; } break;
          case '1': if (!e.shiftKey) { handled(); this.cmd('formatCells'); return; } break;
          case 'f': handled(); this.cmd('find'); return;
          case 'h': if (!OX.isMac || e.ctrlKey) { handled(); this.cmd('replace'); return; } break;
          case 'g': handled(); this.cmd('goto'); return;
          case 'a': handled(); this.cmd('selectAll'); return;
          case 's': handled(); this.cmd(e.shiftKey ? 'saveAs' : 'save'); return;
          case 'o': handled(); this.cmd('open'); return;
          case 'p': handled(); this.cmd('print'); return;
          case 'd': handled(); this.cmd('fillDown'); return;
          case 'r': handled(); this.cmd('fillRight'); return;
          case 'k': handled(); this.cmd('insertNote'); return;
          case 'l': if (e.shiftKey) { handled(); this.cmd('filter'); return; } break;
          case 't': if (e.shiftKey && OX.isMac) { handled(); this.cmd('autosum'); return; } break;
          case ';': handled(); this.insertNow(e.shiftKey ? 'time' : 'date'); return;
          case ':': handled(); this.insertNow('time'); return;
          case '`': handled(); this.cmd('showFormulas'); return;
          case '9': handled(); this.cmd(e.shiftKey ? 'unhideRows' : 'hideRows'); return;
          case '(': handled(); this.cmd('unhideRows'); return;
          case '0': handled(); this.cmd(e.shiftKey ? 'unhideCols' : 'hideCols'); return;
          case '-': handled(); this.cmd('deleteDialog'); return;
          case '=': case '+': if (e.shiftKey || k === '+') { handled(); this.cmd('insertDialog'); return; } break;
          case '$': case '4': if (e.shiftKey) { handled(); this.cmd('currency'); return; } break;
          case '%': if (e.shiftKey) { handled(); this.cmd('percent'); return; } break;
          case '#': case '3': if (e.shiftKey) { handled(); this.setNumFmt('d-mmm-yy'); return; } break;
          case '!': if (e.shiftKey) { handled(); this.setNumFmt('#,##0.00'); return; } break;
          case '~': if (e.shiftKey) { handled(); this.setNumFmt('General'); return; } break;
          case '@': case '2': if (e.shiftKey) { handled(); this.setNumFmt('h:mm AM/PM'); return; } break;
          case ' ': handled(); { const r = this.range; this.grid.selectRect({ r1: 0, c1: r.c1, r2: OX.ROWS() - 1, c2: r.c2 }, this.sel.active); } return;
          case 'Home': handled(); this.grid.select(sh.freezeRows, sh.freezeCols, e.shiftKey); this.grid.scrollTo(0, 0); return;
          case 'End': { handled(); const ext = sh.usedExtent(); this.grid.select(Math.max(0, ext.r2), Math.max(0, ext.c2), e.shiftKey); this.grid.scrollTo(Math.max(0, ext.r2), Math.max(0, ext.c2)); return; }
          case 'PageDown': handled(); this.activateSheet(Math.min(this.wb.sheets.length - 1, this.wb.activeSheet + 1)); return;
          case 'PageUp': handled(); this.activateSheet(Math.max(0, this.wb.activeSheet - 1)); return;
          case 'Enter': handled(); return;
        }
        if (k === 'c' || k === 'x' || k === 'v' || k === 'C' || k === 'X' || k === 'V') {
          // let the native copy/cut/paste events fire on the keysink
          this.keysink.value = ' '; this.keysink.select();
          if ((k === 'v' || k === 'V') && e.shiftKey) { /* paste values via event too */ this._pasteValuesNext = true; }
          return;
        }
      }
      if (e.altKey && (k === '=' || e.code === 'Equal') && !mod) { handled(); this.cmd('autosum'); return; }
      if (mod && k === 'F1') { handled(); this.cmd('toggleRibbon'); return; }
      if (mod && (k === '/' || e.code === 'Slash')) { handled(); this.cmd('shortcuts'); return; }
      if (k === 'F6') { handled(); OX.cycleRegion(this, e.shiftKey); return; }
      if (k === 'F3' && e.shiftKey) { handled(); this.cmd('insertFunction'); return; }
      if (k === 'F3' && mod) { handled(); this.cmd('nameManager'); return; }
      if (e.altKey && e.key === 'ArrowDown') { handled(); this.openValidationPicker(); return; }
      switch (k) {
        case 'ArrowUp': handled(); this.moveSelection(-1, 0, e.shiftKey, mod); return;
        case 'ArrowDown': handled(); this.moveSelection(1, 0, e.shiftKey, mod); return;
        case 'ArrowLeft': handled(); this.moveSelection(0, -1, e.shiftKey, mod); return;
        case 'ArrowRight': handled(); this.moveSelection(0, 1, e.shiftKey, mod); return;
        case 'Enter': handled(); this.moveAfterEntry(e.shiftKey ? 'up' : 'down'); return;
        case 'Tab': handled(); this.moveAfterEntry(e.shiftKey ? 'left' : 'right'); return;
        case 'Home': handled(); if (e.shiftKey) this.grid.select(this.range.r1 === this.sel.anchor.r ? this.range.r2 : this.range.r1, 0, true); else this.grid.select(this.sel.active.r, 0); this.grid.scrollTo(this.sel.active.r, 0); return;
        case 'End': handled(); { const ext = sh.usedExtent(); const c = Math.max(0, ext.c2); this.grid.select(this.sel.active.r, c, e.shiftKey); this.grid.scrollTo(this.sel.active.r, c); } return;
        case 'PageDown': case 'PageUp': {
          handled();
          const n = this.grid.visibleRowCount() * (k === 'PageDown' ? 1 : -1);
          if (e.altKey) { this.moveSelection(0, Math.sign(n) * 10, e.shiftKey, false); return; }
          this.moveSelection(n, 0, e.shiftKey, false);
          this.grid.scrollY += n * this.grid.rowAxis.def;
          return;
        }
        case 'F2': handled(); if (e.shiftKey) { this.cmd('insertNote'); return; } this.editor.start(sh.getInput(this.sel.active.r, this.sel.active.c), 'edit'); return;
        case 'F4': handled(); return;
        case 'F5': handled(); this.cmd('goto'); return;
        case 'F9': handled(); this.cmd('calcNow'); return;
        case 'F11': if (e.shiftKey) { handled(); this.cmd('insertSheet'); return; } break;
        case 'Delete': handled(); this.cmd('clearContents'); return;
        case 'Backspace': handled(); if (OX.isMac) { this.cmd('clearContents'); this.editor.start('', 'enter'); } else this.editor.start('', 'enter'); return;
        case 'Escape': handled(); this.grid.copyRect = null; this.clip = this.clip && !this.clip.cut ? this.clip : null; this.grid.requestRender(); return;
        case ' ': if (e.shiftKey) { handled(); const r = this.range; this.grid.selectRect({ r1: r.r1, c1: 0, r2: r.r2, c2: OX.MAX_COLS - 1 }, this.sel.active); return; } break;
        case 'ContextMenu': handled(); { const rc = this.grid.cellRectScreen(this.sel.active.r, this.sel.active.c, this.sel.active.r, this.sel.active.c); const b = this.gridHost.getBoundingClientRect(); this.openContextMenu('cell', b.left + rc.x + rc.w / 2, b.top + rc.y + rc.h / 2); } return;
      }
      // printable character: start editing (the key lands in the editor textarea)
      if (k.length === 1 && !mod && !e.isComposing) {
        if (e.altKey && OX.isMac === false) return;
        this.editor.start('', 'enter');
        // the character will be inserted by the browser into the now-focused editor
      }
    }

    insertNow(kind) {
      const now = new Date();
      const t = kind === 'date' ? (now.getMonth() + 1) + '/' + now.getDate() + '/' + now.getFullYear() : now.getHours() + ':' + String(now.getMinutes()).padStart(2, '0');
      if (this.editor.active) { const el = this.editor.focusTarget; this.editor.replaceRange(el.selectionStart, el.selectionEnd, t); return; }
      this.editor.start(t, 'enter');
    }

    // ----- clipboard -----
    bindClipboard() {
      const self = this;
      document.addEventListener('copy', function (e) { if (self.isGridFocused(e)) { e.preventDefault(); if (OX.BigUI && OX.BigUI.isBig(self.sheet)) { OX.BigUI.copy(self); return; } self.doCopy(false, e.clipboardData); } });
      document.addEventListener('cut', function (e) { if (self.isGridFocused(e)) { e.preventDefault(); self.doCopy(true, e.clipboardData); } });
      document.addEventListener('paste', function (e) {
        if (!self.isGridFocused(e)) return;
        e.preventDefault();
        const text = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
        const html = e.clipboardData ? e.clipboardData.getData('text/html') : '';
        const data = e.clipboardData ? e.clipboardData.getData(CLIP_TYPE) : '';
        const values = self._pasteValuesNext; self._pasteValuesNext = false;
        if (OX.BigUI && OX.BigUI.isBig(self.sheet)) { OX.BigUI.paste(self, text); return; }
        self.doPaste(text, values ? 'values' : 'all', html, data);
      });
    }
    isGridFocused(e) { return document.activeElement === this.keysink && !this.editor.active && !(e.target && e.target.closest && e.target.closest('.dialog')); }

    doCopy(cut, cd) {
      if (this.sel.ranges.length > 1) { this.alert('This action won\'t work on multiple selections.'); return; }
      const r = this.range;
      const rect = Ops.isFullCols(r) || Ops.isFullRows(r) ? Ops.clipToUsed(this.sheet, r) : r;
      this.clip = Ops.copy(this.wb, this.sheet, rect, cut);
      const tsv = Ops.toTSV(this.wb, this.sheet, rect);
      this.lastCopyText = tsv;
      if (cd) {
        cd.setData('text/plain', tsv);
        try { cd.setData('text/html', Ops.toHTML(this.wb, this.sheet, rect)); } catch (e) { /* ignore */ }
        // the whole copy, for another workbook (another window or tab) to paste with its formulas
        if (!(OX.BigUI && OX.BigUI.isBig(this.sheet))) {
          try {
            const book = bookId(this.wb), id = book + '.' + (++clipSeq);
            const data = Ops.clipToData(this.clip, { id: id, book: book });
            if (data) { cd.setData(CLIP_TYPE, data); this.clip.dataId = id; }
          } catch (e) { console.error(e); }
        }
      }
      this.grid.copyRect = Object.assign({ sheetId: this.sheet.id }, rect);
      this.grid.requestRender();
    }

    /** Paste this workbook's own copy (app.clip, while the clipboard still holds it), another workbook's (data: the
     * clipboard's CLIP_TYPE, from another window or tab), or what another application put there (html, text). */
    doPaste(text, mode, html, data) {
      const self = this;
      const target = this.range;
      const norm = function (s) { return (s || '').replace(/\r\n/g, '\n').replace(/\n$/, ''); };
      const x = Ops.readClipData(data);
      const mine = !!(x && this.clip && x.id === this.clip.dataId);
      if (x && !mine && x.book !== bookId(this.wb)) {
        // another workbook's copy pastes as one within a workbook does (formulas with their relative references
        // moved, styles, merges and the rest), except that a cut there pastes as a copy (its cells stay there)
        const got = Ops.clipFromData(x, this.wb);
        this.grid.copyRect = null; this.clip = null;
        let out = null;
        this.run(function () {
          out = Ops.paste(self.wb, self.sheet, target, got.clip, mode || 'all');
          if (out) self.grid.selectRect(out, { r: out.r1, c: out.c1 });
        });
        if (out && got.missing.length && mode !== 'values') {
          const names = got.missing.map(function (n) { return '"' + n + '"'; }).join(', ');
          this.toast(got.missing.length === 1 ? 'This workbook has no sheet named ' + names + ', so references to it are #REF!.'
            : 'This workbook has no sheets named ' + names + ', so references to them are #REF!.');
        }
        return;
      }
      if (this.clip && (mine || text === undefined || text === null || norm(text) === norm(this.lastCopyText))) {
        const clip = this.clip;
        this.run(function () {
          const out = Ops.paste(self.wb, self.sheet, target, clip, mode || 'all');
          if (out) self.grid.selectRect(out, { r: out.r1, c: out.c1 });
          if (clip.cut) { self.clip = null; self.grid.copyRect = null; }
        });
        return;
      }
      // rich tables from Excel / Google Sheets / web pages, then large non-tab delimited text (import preview)
      if (html && mode !== 'values' && OX.Import && OX.Import.pasteHTML) {
        let done = false;
        this.run(function () { done = OX.Import.pasteHTML(self, html, text, target); });
        if (done) { this.grid.copyRect = null; this.clip = null; return; }
      }
      if (!text) return;
      if (mode !== 'values' && OX.Import && OX.Import.maybeImportPaste && OX.Import.maybeImportPaste(this, text, target)) { this.grid.copyRect = null; this.clip = null; return; }
      const rows = Ops.parseTSV(text);
      this.grid.copyRect = null; this.clip = null;
      this.run(function () {
        const out = Ops.pasteText(self.wb, self.sheet, target, rows);
        self.grid.selectRect(out, { r: out.r1, c: out.c1 });
      });
    }

    async pasteFromSystem(mode) {
      // used by ribbon Paste button (needs clipboard permission); falls back to internal clipboard
      if (this.clip && mode && mode !== 'all') { this.doPaste(null, mode); return; }
      try {
        const text = await navigator.clipboard.readText();
        this.doPaste(text, mode || 'all');
      } catch (e) {
        if (this.clip) this.doPaste(null, mode || 'all');
        else this.toast('Use ' + (OX.isMac ? '⌘V' : 'Ctrl+V') + ' to paste from other applications.');
      }
    }

    bindFormulaBar() {
      const self = this, nb = this.nameBox;
      nb.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          const v = nb.value.trim();
          if (!self.gotoRef(v)) {
            // define a name for the selection
            if (/^[A-Za-z_][A-Za-z0-9_.]*$/.test(v) && !OX.parseRange(v)) {
              const r = self.range;
              self.run(function () { self.wb.tx('Define name', function () { self.wb.defineName(v, OX.quoteSheetName(self.sheet.name) + '!' + OX.Formula.refToString({ kind: r.r1 === r.r2 && r.c1 === r.c2 ? 'cell' : 'range', r1: r.r1, c1: r.c1, r2: r.r2, c2: r.c2, a: [true, true, true, true] })); }); });
            } else self.alert('Reference isn\'t valid.');
          }
          self.focusGrid();
          self.onSelectionChange(); // the box shows the active cell (or the name) again
        } else if (e.key === 'Escape') { self.onSelectionChange(); self.focusGrid(); }
      });
      nb.addEventListener('focus', function () { nb.select(); });
      $('#namebox-drop') && $('#namebox-drop').addEventListener('click', function (e) {
        const items = [];
        self.wb.names.forEach(function (d) { items.push({ label: d.name, action: function () { self.gotoRef(d.name); } }); });
        if (!items.length) items.push({ label: '(no defined names)', disabled: true });
        const r = e.currentTarget.getBoundingClientRect();
        OX.Menu.open(items, r.left - 120, r.bottom);
      });
      $('#fx-cancel').addEventListener('click', function () { if (self.editor.active) self.editor.cancel(); });
      $('#fx-enter').addEventListener('click', function () { if (self.editor.active) self.editor.commit(); });
      $('#fx-insert').addEventListener('click', function () { self.cmd('insertFunction'); });
      $('#formula-expand') && $('#formula-expand').addEventListener('click', function () { document.body.classList.toggle('fb-expanded'); self.grid.resize(); });
    }

    bindDragDrop() {
      const self = this;
      window.addEventListener('dragover', function (e) { if (e.dataTransfer && Array.from(e.dataTransfer.types).indexOf('Files') >= 0) { e.preventDefault(); document.body.classList.add('drag-file'); } });
      window.addEventListener('dragleave', function (e) { if (!e.relatedTarget) document.body.classList.remove('drag-file'); });
      window.addEventListener('drop', function (e) {
        document.body.classList.remove('drag-file');
        if (!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
        e.preventDefault();
        self.openFile(e.dataTransfer.files[0]);
      });
    }

    // ----- selection helpers used by commands -----
    selRects() { return this.sel.ranges.map(function (r) { return Object.assign({}, r); }); }
    eachSelRect(fn) { this.sel.ranges.forEach(fn); }
    activeStyle() { return this.sheet.styleAt(this.sel.active.r, this.sel.active.c) || {}; }

    applyStyle(patch, label) {
      const self = this;
      this.run(function () {
        self.wb.tx(label || 'Format', function () { self.sel.ranges.forEach(function (r) { Ops.applyStyle(self.wb, self.sheet, r, patch, label); }); });
      });
    }
    toggleStyle(key) {
      const cur = this.activeStyle()[key];
      const p = {}; p[key] = cur ? null : true;
      this.applyStyle(p);
    }
    setNumFmt(code) { this.applyStyle({ nf: code === 'General' ? null : code }, 'Number format'); }
    changeDecimals(delta) {
      const st = this.activeStyle();
      let nf = st.nf || 'General';
      const v = this.sheet.getValue(this.sel.active.r, this.sel.active.c);
      if (nf === 'General') {
        if (typeof v === 'number') {
          const s = OX.formatGeneral(Math.abs(v));
          const dec = s.indexOf('.') >= 0 && !/E/.test(s) ? s.split('.')[1].length : 0;
          nf = dec + delta <= 0 ? '0' : '0.' + '0'.repeat(dec + delta);
        } else nf = delta > 0 ? '0.0' : '0';
      } else {
        nf = nf.split(';').map(function (sec) {
          if (/[dmyhs]/i.test(sec.replace(/"[^"]*"|\[[^\]]*\]/g, ''))) return sec;
          const m = /(0|#)(\.([0#]*))?(?!.*[0#])/.exec(sec);
          if (!m) return sec;
          const cur = m[3] ? m[3].length : 0;
          const n = Math.max(0, cur + delta);
          const rep = m[1] + (n ? '.' + '0'.repeat(n) : '');
          return sec.slice(0, m.index) + rep + sec.slice(m.index + m[0].length);
        }).join(';');
      }
      this.setNumFmt(nf);
    }

    autoFit(axis, index) {
      const self = this;
      let targets = [index];
      const sel = this.sel.ranges.find(function (x) { return axis === 'col' ? (Ops.isFullCols(x) && index >= x.c1 && index <= x.c2) : (Ops.isFullRows(x) && index >= x.r1 && index <= x.r2); });
      if (sel) { targets = []; for (let i = axis === 'col' ? sel.c1 : sel.r1; i <= (axis === 'col' ? sel.c2 : sel.r2); i++) targets.push(i); }
      this.wb.tx('AutoFit', function () {
        targets.forEach(function (i) {
          if (axis === 'col') self.wb.setMapValue(self.sheet.colWidths, i, Math.min(1500, self.grid.measureColumn(i)));
          else { const h = self.grid.measureRow(i); self.wb.setMapValue(self.sheet.rowHeights, i, h === self.sheet.defaultRowHeight ? null : h); }
        });
      });
    }

    fillDownToAdjacent() {
      const r = this.range, sh = this.sheet;
      // find the extent of the adjacent column's data
      let col = r.c1 - 1, last = -1;
      const probe = function (c) { let rr = r.r2 + 1; while (rr < OX.ROWS() && sh.getValue(rr, c) !== null) rr++; return rr - 1; };
      if (col >= 0 && sh.getValue(r.r2 + 1, col) !== null) last = probe(col);
      else if (sh.getValue(r.r2 + 1, r.c2 + 1) !== null) last = probe(r.c2 + 1);
      if (last <= r.r2) return;
      const self = this;
      const target = { r1: r.r1, c1: r.c1, r2: last, c2: r.c2 };
      this.run(function () { Ops.fill(self.wb, sh, r, target); });
      this.grid.selectRect(target, this.sel.active);
    }

    zoomBy(d) { this.setZoom(Math.round(((this.sheet.zoom || 1) + d) * 10) / 10); }
    setZoom(z) {
      z = Math.max(0.1, Math.min(4, z));
      this.sheet.zoom = z;
      this.grid.axisKey = null;
      this.grid.textCache.clear();
      this.grid.updateSpacer();
      this.grid.requestRender();
      const zl = $('#zoom-label'); if (zl) zl.textContent = Math.round(z * 100) + '%';
      const zs = $('#zoom-slider'); if (zs) zs.value = Math.round(z * 100);
      if (this.editor.active) this.editor.position();
      this.charts.render();
    }

    tickVolatile() {
      // recalc volatile functions (NOW/TODAY) once a minute when idle
      if (this.editor.active) return;
      let volatile = false;
      this.wb.sheets.forEach(function (sh) { if (volatile) return; sh.cells.forEach(function (c) { if (!volatile && c.f && OX.Formula.isVolatile(c.f)) volatile = true; }); });
      if (volatile && this.wb.calcMode !== 'manual') { this.wb.recalc(); this.grid.requestRender(); this.updateStatus(); }
    }

    // ----- autosave -----
    scheduleAutosave() {
      if (OX.Persistence) return;   // the journal listens to workbook changes itself
      const self = this;
      clearTimeout(this._asTimer);
      // big workbooks take longer to serialise: back off so autosave never makes editing sluggish
      const delay = Math.max(1500, (this._asCost || 0) * 30);
      this._asTimer = setTimeout(function () { self.autosaveNow(); }, delay);
    }
    autosaveNow() {
      if (OX.Persistence) { OX.Persistence.flush(); return; }
      if (!OX.Native) return;
      const self = this;
      try {
        const t0 = Date.now();
        const bytes = OX.Native.serializeBytes ? OX.Native.serializeBytes(this.wb) : OX.Native.serialize(this.wb);
        this._asCost = Date.now() - t0;
        OX.Store.set(AUTOSAVE_KEY, { json: bytes, fileName: this.fileName, fileFormat: this.fileFormat, dirty: this.dirty, t: Date.now() })
          .catch(function (e) { if (!self._asWarned) { self._asWarned = true; self.toast('Autosave unavailable (' + (e && e.name || 'storage error') + '). Save your file regularly.'); } });
      } catch (e) {
        // e.g. the browser's maximum string length for extremely large workbooks
        if (!this._asWarned) { this._asWarned = true; this.toast('This workbook is too large to autosave in the browser. Save to a file regularly.'); }
      }
    }
    clearAutosave() { if (OX.Persistence) OX.Persistence.discardCurrent(); OX.Store.del(AUTOSAVE_KEY).catch(function () { /* ignore */ }); }

    // ----- files -----
    newWorkbook() {
      const self = this;
      const go = function () {
        self.fileName = 'Book' + (++App.bookSeq);
        self.fileFormat = null; self.fileHandle = null;
        self.setWorkbook(OX.Workbook.create(1));
        self.dirty = false;
        self.clearAutosave();
        self.updateTitle();
      };
      if (this.dirty && this.hasContent()) OX.Dialogs.confirm('Discard changes to "' + this.fileName + '" and start a new workbook?', go, 'New workbook');
      else go();
    }
    hasContent() { return this.wb.sheets.some(function (s) { return s.cells.size > 0; }); }
    /** Close Workbook (Ctrl+W): a new blank workbook takes its place. The desktop app closes its window instead,
     *  unless it is the last one (native.js). */
    closeWorkbook() { this.newWorkbook(); }

    open() {
      const self = this;
      if (window.showOpenFilePicker) {
        window.showOpenFilePicker({ types: [{ description: 'Spreadsheets', accept: { 'application/octet-stream': ['.xlsx', '.xlsm', '.ods', '.csv', '.tsv', '.txt', '.json', '.osheet'] } }], multiple: false })
          .then(function (hs) { const h = hs[0]; return h.getFile().then(function (f) { self.openFile(f, h); }); })
          .catch(function (e) { if (e && e.name !== 'AbortError') self.fallbackOpen(); });
        return;
      }
      this.fallbackOpen();
    }
    fallbackOpen() {
      const self = this;
      const inp = $('#file-input');
      inp.value = '';
      inp.onchange = function () { if (inp.files && inp.files[0]) self.openFile(inp.files[0]); };
      inp.click();
    }

    openFile(file, handle) {
      const self = this;
      const name = file.name || 'Untitled';
      const ext = (name.split('.').pop() || '').toLowerCase();
      const reader = new FileReader();
      const done = function (wb, fmt) {
        self.fileName = name.replace(/\.[^.]+$/, '');
        self.fileFormat = fmt;
        self.fileHandle = fmt === 'xlsx' || fmt === 'osheet' || fmt === 'ods' ? (handle || null) : null;
        self.setWorkbook(wb);
        self.dirty = false;
        self.updateTitle();
        self.autosaveNow();
        const warn = wb.importWarnings && wb.importWarnings.length;
        if (warn) console.warn('Import warnings:', wb.importWarnings);
        if (warn && OX.Persistence) OX.Persistence.showNotes('Opened ' + name + '. Some content was skipped or changed:', wb.importWarnings, 'opening the file');
        self.toast('Opened ' + name + (warn ? ' — ' + warn + ' compatibility note(s); see the Compatibility Notes panel' : ''));
      };
      reader.onerror = function () { self.alert('Could not read the file.'); };
      // very large delimited files open as disk-backed data tables (no row limit)
      if ((ext === 'csv' || ext === 'tsv' || ext === 'txt') && OX.BigUI && ((OX.Import && OX.Import.shouldUseBigTable) ? OX.Import.shouldUseBigTable(file) : file.size > 64 * 1048576)) {
        OX.BigUI.importCSV(self, file);
        return;
      }
      // CSV/TSV/TXT (import preview), JSON and ODS are handled by import.js
      if (OX.Import && OX.Import.openFile && OX.Import.openFile(self, file, ext, done, handle)) return;
      if (ext === 'csv' || ext === 'tsv' || ext === 'txt') {
        reader.onload = function () {
          self.run(function () {
            const wb = OX.Workbook.create(1);
            wb.sheets[0].name = name.replace(/\.[^.]+$/, '').slice(0, 31).replace(/[\\/?*[\]:]/g, '_') || 'Sheet1';
            const rows = OX.CSV.parse(new Uint8Array(reader.result), ext === 'tsv' ? { delimiter: '\t' } : {});
            OX.CSV.loadIntoSheet(wb, wb.sheets[0], rows);
            wb.undoStack = []; wb.redoStack = [];
            done(wb, 'csv');
          });
        };
        reader.readAsArrayBuffer(file);
        return;
      }
      reader.onload = function () {
        self.run(function () {
          const bytes = new Uint8Array(reader.result);
          let wb;
          if (ext === 'osheet' || ext === 'json') { wb = OX.Native.deserialize(bytes); done(wb, 'osheet'); return; }
          if (bytes[0] !== 0x50 || bytes[1] !== 0x4B) throw new Error('This file is not a valid .xlsx workbook. (Legacy .xls files are not supported — save as .xlsx first.)');
          const res = OX.XLSX.read(bytes);
          if (res && typeof res.then === 'function') res.then(function (w) { done(w, 'xlsx'); }).catch(function (e) { self.alert('Could not open the file: ' + e.message); });
          else done(res, 'xlsx');
        });
      };
      reader.readAsArrayBuffer(file);
    }

    save(forceDialog) {
      if (this.editor.active && !this.editor.commit()) return;
      const fmt = this.fileFormat === 'osheet' || this.fileFormat === 'xlsx' || this.fileFormat === 'ods' ? this.fileFormat : null;
      if (!fmt || forceDialog) { OX.Dialogs.saveAs(this); return; }
      this.saveAs(fmt, this.fileName, !forceDialog);
    }

    /** Build file bytes for a format. */
    /** Build file bytes; data-table sheets are swapped for their materialized copies (or left out) when requested. */
    buildFile(fmt) {
      const swap = this._bigSwap;
      if (!swap) return this._buildFile(fmt);
      const wb = this.wb, orig = wb.sheets, origActive = wb.activeSheet, active = orig[origActive];
      wb.sheets = swap(orig);
      wb.activeSheet = Math.max(0, wb.sheets.indexOf(active));
      try { return this._buildFile(fmt); } finally { wb.sheets = orig; wb.activeSheet = origActive; }
    }
    _buildFile(fmt) {
      if (fmt === 'xlsx') return { data: OX.XLSX.write(this.wb), mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ext: 'xlsx' };
      if (fmt === 'osheet') return { data: OX.Native.serializeBytes(this.wb), mime: 'application/json', ext: 'osheet' };
      if (fmt === 'csv' || fmt === 'tsv') {
        const rows = OX.CSV.sheetToRows(this.sheet, {});
        if (OX.CSV.toBytes) return { data: OX.CSV.toBytes(rows, fmt === 'tsv' ? '\t' : ',', { bom: true }), mime: 'text/csv', ext: fmt };
        return { data: '﻿' + OX.CSV.stringify(rows, fmt === 'tsv' ? '\t' : ','), mime: 'text/csv', ext: fmt };
      }
      if (fmt === 'ods') return { data: OX.ODS.write(this.wb), mime: 'application/vnd.oasis.opendocument.spreadsheet', ext: 'ods' };
      if (fmt === 'json') return { data: OX.JSONIO.toBytes(this.sheet, {}), mime: 'application/json', ext: 'json' };
      if (fmt === 'html') return { data: OX.Print.toHTMLDocument(this), mime: 'text/html', ext: 'html' };
      throw new Error('Unknown format ' + fmt);
    }

    /** Saves as `fmt`. quiet (AutoSave): no toast and no dialogs; resolves true once written, false when the
     *  file needs a decision (data tables, a check that failed) or the write failed. */
    saveAs(fmt, name, reuseHandle, quiet) {
      const self = this;
      // workbooks containing data tables need a decision first (they don't fit inside the file formats)
      if (quiet && OX.BigUI && this.wb.sheets.some(function (s) { return OX.BigUI.isBig(s); })) return Promise.resolve(false);
      if (!quiet && OX.BigUI && OX.BigUI.interceptSave(this, fmt, name, reuseHandle)) { this._pickedHandle = null; return; }
      // edits made while the file is being written stay unsaved
      const version = this.wb.version;
      let out;
      try { out = this.buildFile(fmt); } catch (e) { console.error(e); if (quiet) return Promise.resolve(false); this.alert('Could not save: ' + e.message); return; }
      // read the produced file back and compare before writing it (never silently write a corrupt file)
      if (OX.Persistence && (fmt === 'xlsx' || fmt === 'ods') && !this._exportChecked) {
        // validate against exactly the sheets that went into the file (data tables may be materialized or left out)
        let check;
        const swap = this._bigSwap, origSheets = this.wb.sheets;
        if (swap) this.wb.sheets = swap(origSheets);
        try { check = OX.Persistence.validateExport(this.wb, fmt, out.data); } finally { this.wb.sheets = origSheets; }
        if (!check.ok && quiet) return Promise.resolve(false);
        if (!check.ok) { OX.Persistence.confirmExport(this, fmt, check, function () { self._exportChecked = true; try { self.saveAs(fmt, name, reuseHandle); } finally { self._exportChecked = false; } }); return; }
      }
      if (OX.Persistence) OX.Persistence.setStatus('saving');
      const filename = (name || this.fileName) + '.' + out.ext;
      const blob = new Blob([out.data], { type: out.mime });
      const finish = function () {
        if (fmt === 'xlsx' || fmt === 'osheet' || fmt === 'ods') { self.fileFormat = fmt; self.fileName = (name || self.fileName); self.dirty = self.wb.version !== version; self.updateTitle(); }
        if (OX.Persistence) { if (self.dirty) OX.Persistence.setStatus('unsaved'); else OX.Persistence.onSaved(self); }
        if (!quiet) self.toast('Saved ' + filename + (fmt === 'csv' || fmt === 'tsv' ? ' (active sheet only)' : ''));
        OX.events.emit('saved', { app: self, fmt: fmt, handle: self.fileHandle });
        return true;
      };
      if (reuseHandle && this.fileHandle && this.fileHandle.createWritable) {
        return this.fileHandle.createWritable().then(function (w) { return w.write(blob).then(function () { return w.close(); }); })
          .then(finish).catch(function (e) {
            if (OX.Persistence) OX.Persistence.setStatus('unsaved');
            if (quiet) { console.warn('AutoSave failed', e); return false; }
            self.alert('Could not save: ' + e.message);
            return false;
          });
      }
      if (quiet) return Promise.resolve(false);
      // a file already picked in Save As (the desktop's system dialog) is written without asking again
      const picked = this._pickedHandle;
      this._pickedHandle = null;
      if (picked || window.showSaveFilePicker) {
        const accept = {}; accept[out.mime] = ['.' + out.ext];
        (picked ? Promise.resolve(picked) : window.showSaveFilePicker({ suggestedName: filename, types: [{ description: out.ext.toUpperCase() + ' file', accept: accept }] }))
          .then(function (h) {
            return h.createWritable().then(function (w) { return w.write(blob).then(function () { return w.close(); }); }).then(function () {
              if (fmt === 'xlsx' || fmt === 'osheet' || fmt === 'ods') { self.fileHandle = h; name = (h.name || filename).replace(/\.[^.]+$/, ''); }
              finish();
            });
          })
          .catch(function (e) { if (e && e.name !== 'AbortError') { self.download(blob, filename); finish(); } else if (OX.Persistence) OX.Persistence.setStatus(self.dirty ? 'unsaved' : (self.fileFormat ? 'saved' : '')); });
        return;
      }
      this.download(blob, filename);
      finish();
    }

    download(blob, filename) {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
    }

    // ----- UI helpers -----
    alert(msg, title) { OX.Dialogs.alert(msg, title); }
    toast(msg) {
      // one message at a time: a new one replaces any still showing instead of covering it
      document.querySelectorAll('.toast').forEach(function (old) { old.remove(); });
      const t = document.createElement('div');
      t.className = 'toast';
      t.textContent = msg;
      document.body.appendChild(t);
      setTimeout(function () { t.classList.add('show'); }, 10);
      setTimeout(function () { t.classList.remove('show'); setTimeout(function () { t.remove(); }, 400); }, 3500);
    }

    showNoteHover(r, c, x, y) {
      const sh = this.sheet;
      const m = sh.mergeAt(r, c);
      const cell = m ? sh.getCell(m.r1, m.c1) : sh.getCell(r, c);
      let tip = this._noteTip;
      if (!cell || !cell.n || this.editor.active) { if (tip) tip.style.display = 'none'; return; }
      if (!tip) { tip = this._noteTip = document.createElement('div'); tip.className = 'note-tip'; document.body.appendChild(tip); }
      tip.textContent = cell.n;
      tip.style.left = (x + 14) + 'px'; tip.style.top = (y + 10) + 'px';
      tip.style.display = 'block';
    }

    openValidationPicker() {
      const a = this.sel.active, sh = this.sheet, self = this;
      const rule = Ops.validationAt(sh, a.r, a.c);
      let items;
      if (rule && rule.type === 'list') items = Ops.validationList(this.wb, sh, rule, a.r, a.c);
      else {
        // "Pick from drop-down list": distinct values in the column above/below
        const set = new Set();
        for (let r = Math.max(0, a.r - 500); r < a.r + 500; r++) { if (r === a.r) continue; const v = sh.getValue(r, a.c); if (typeof v === 'string') set.add(v); }
        items = Array.from(set).sort();
      }
      if (!items.length) return;
      const rc = this.grid.cellRectScreen(a.r, a.c, a.r, a.c);
      const b = this.gridHost.getBoundingClientRect();
      OX.Menu.open(items.map(function (v) { return { label: v, action: function () { self.run(function () { self.wb.tx('Typing', function () { self.wb.setInput(sh, a.r, a.c, v); }); }); } }; }), b.left + rc.x, b.top + rc.y + rc.h);
    }

    openContextMenu(area, x, y) {
      const self = this;
      const c = function (id) { return function () { self.cmd(id); }; };
      const hasNote = !!(this.sheet.getCell(this.sel.active.r, this.sel.active.c) || {}).n;
      const pasteSub = [
        { label: 'Paste', action: function () { self.pasteFromSystem('all'); } },
        { label: 'Paste Values', action: function () { self.pasteFromSystem('values'); }, disabled: !this.clip },
        { label: 'Paste Formulas', action: function () { self.pasteFromSystem('formulas'); }, disabled: !this.clip },
        { label: 'Paste Formatting', action: function () { self.pasteFromSystem('formats'); }, disabled: !this.clip },
        { label: 'Transpose', action: function () { self.pasteFromSystem('transpose'); }, disabled: !this.clip }
      ];
      let items = [
        { label: 'Cut', shortcut: OX.isMac ? '⌘X' : 'Ctrl+X', action: function () { self.doCopy(true, null); self.copyToSystem(); } },
        { label: 'Copy', shortcut: OX.isMac ? '⌘C' : 'Ctrl+C', action: function () { self.doCopy(false, null); self.copyToSystem(); } },
        { label: 'Paste', shortcut: OX.isMac ? '⌘V' : 'Ctrl+V', action: function () { self.pasteFromSystem('all'); } },
        { label: 'Paste Special…', shortcut: OX.isMac ? '⌃⌘V' : 'Ctrl+Alt+V', action: c('pasteSpecial') },
        { label: 'Paste Options', submenu: pasteSub },
        { sep: true }
      ];
      if (area === 'colhdr') {
        items = items.concat([
          { label: 'Insert Columns', action: c('insertCols') }, { label: 'Delete Columns', action: c('deleteCols') },
          { label: 'Clear Contents', action: c('clearContents') }, { sep: true },
          { label: 'Format Cells…', action: c('formatCells') }, { label: 'Column Width…', action: c('colWidth') },
          { label: 'AutoFit Column Width', action: c('autofitCols') },
          { label: 'Hide', action: c('hideCols') }, { label: 'Unhide', action: c('unhideCols') }
        ]);
      } else if (area === 'rowhdr') {
        items = items.concat([
          { label: 'Insert Rows', action: c('insertRows') }, { label: 'Delete Rows', action: c('deleteRows') },
          { label: 'Clear Contents', action: c('clearContents') }, { sep: true },
          { label: 'Format Cells…', action: c('formatCells') }, { label: 'Row Height…', action: c('rowHeight') },
          { label: 'AutoFit Row Height', action: c('autofitRows') },
          { label: 'Hide', action: c('hideRows') }, { label: 'Unhide', action: c('unhideRows') }
        ]);
      } else {
        items = items.concat([
          { label: 'Insert…', action: c('insertDialog') }, { label: 'Delete…', action: c('deleteDialog') },
          { label: 'Clear Contents', action: c('clearContents') }, { sep: true },
          { label: 'Filter', submenu: [
            { label: 'Filter by Selected Cell\'s Value', action: c('filterBySelection') },
            { label: 'Clear Filter', action: c('clearFilter'), disabled: !this.sheet.autoFilter },
            { label: 'Toggle AutoFilter', action: c('filter') }
          ] },
          { label: 'Sort', submenu: [
            { label: 'Sort A to Z', action: c('sortAsc') }, { label: 'Sort Z to A', action: c('sortDesc') }, { label: 'Custom Sort…', action: c('customSort') }
          ] },
          { sep: true },
          { label: hasNote ? 'Edit Note' : 'Insert Note', action: c('insertNote') },
          hasNote ? { label: 'Delete Note', action: c('deleteNote') } : null,
          { label: 'Format Cells…', shortcut: OX.isMac ? '⌘1' : 'Ctrl+1', action: c('formatCells') },
          { label: 'Pick From Drop-down List…', action: function () { self.openValidationPicker(); } },
          { label: 'Define Name…', action: c('defineName') }
        ].filter(Boolean));
      }
      (OX.contextMenuHooks || []).forEach(function (fn) { try { items = fn(items, area, self) || items; } catch (e) { console.error(e); } }); // feature modules add items
      OX.Menu.open(items, x, y);
    }

    copyToSystem() {
      // ribbon/context-menu copy: write TSV to the system clipboard when permitted
      if (navigator.clipboard && navigator.clipboard.writeText && this.lastCopyText !== null) navigator.clipboard.writeText(this.lastCopyText).catch(function () { /* ignore */ });
    }

    openFilterMenu(c, x, y) { if (OX.BigUI && OX.BigUI.isBig(this.sheet)) { OX.BigUI.filterMenu(this, c, x, y); return; } OX.Dialogs.filterMenu(this, c, x, y); }

    cmd(id, arg) { return OX.Commands.run(this, id, arg); }
  }
  App.bookSeq = 1;
  OX.App = App;
})(globalThis.OX = globalThis.OX || {});
