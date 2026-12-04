/* Sheet and workbook protection.
 *  - Cell flags live in the style: `unlocked: true`, `hideFormula: true` (Excel defaults: locked, formula visible).
 *  - sheet.protection = {hash?, legacy?, allow: {selectLocked, selectUnlocked, formatCells, formatColumns, formatRows,
 *      insertColumns, insertRows, insertHyperlinks, deleteColumns, deleteRows, sort, autoFilter, pivotTables, objects}}
 *  - wb.protection = {structure: true, hash?, legacy?}
 * Enforcement is central: OX.Ops mutators and Workbook methods are wrapped so every path (commands, dialogs, drag/fill,
 * paste events, plugins) is checked before a transaction starts. Feature code asks OX.Protection.can(...) / require(...). */
(function (OX) {
  'use strict';
  const MSG = 'The cell is protected. Unprotect the sheet in Review › Unprotect Sheet.';
  const OBJ_MSG = 'Objects on this sheet are protected. Unprotect the sheet in Review › Unprotect Sheet.';
  const WB_MSG = 'The workbook structure is protected. Unprotect it in Review › Protect Workbook.';
  const ACTION_LABEL = {
    formatCells: 'Formatting cells', formatColumns: 'Formatting columns', formatRows: 'Formatting rows', insertColumns: 'Inserting columns',
    insertRows: 'Inserting rows', insertHyperlinks: 'Inserting hyperlinks', deleteColumns: 'Deleting columns', deleteRows: 'Deleting rows',
    sort: 'Sorting', autoFilter: 'Filtering', pivotTables: 'PivotTables', objects: 'Editing objects'
  };
  // Excel's "Allow all users of this worksheet to:" list
  const ALLOW_UI = [['selectLocked', 'Select locked cells'], ['selectUnlocked', 'Select unlocked cells'], ['formatCells', 'Format cells'], ['formatColumns', 'Format columns'],
    ['formatRows', 'Format rows'], ['insertColumns', 'Insert columns'], ['insertRows', 'Insert rows'], ['insertHyperlinks', 'Insert hyperlinks'],
    ['deleteColumns', 'Delete columns'], ['deleteRows', 'Delete rows'], ['sort', 'Sort'], ['autoFilter', 'Use AutoFilter'], ['pivotTables', 'Use PivotTable reports'], ['objects', 'Edit objects']];

  let bypass = 0;
  let lastNotice = 0, lastMsg = '';

  function protErr(msg) { const e = new Error(msg); e.oxProtected = true; return e; }
  function allowOf(sheet) { return Object.assign({}, OX.XLSXExtras.DEFAULT_ALLOW, (sheet.protection && sheet.protection.allow) || {}); }

  const P = OX.Protection = {
    MSG: MSG, WB_MSG: WB_MSG, OBJ_MSG: OBJ_MSG,
    isProtected: function (sheet) { return !!(sheet && sheet.protection) && !bypass; },
    structureLocked: function (wb) { return !!(wb && wb.protection && wb.protection.structure) && !bypass; },
    allowed: function (sheet, key) { return !P.isProtected(sheet) || !!allowOf(sheet)[key]; },
    /** Locked flag of a cell (merged cells use the anchor's style). */
    isLocked: function (sheet, r, c) {
      const m = sheet.mergeAt && sheet.merges.length ? sheet.mergeAt(r, c) : null;
      const s = m ? sheet.styleAt(m.r1, m.c1) : sheet.styleAt(r, c);
      return !(s && s.unlocked);
    },
    formulaHidden: function (sheet, r, c) { const s = sheet.styleAt(r, c); return P.isProtected(sheet) && !!(s && s.hideFormula); },
    /** Does the rect contain any locked cell? Large rects are answered from row/column styles + stored cells. */
    rectLocked: function (sheet, rect) {
      const r2 = Math.min(rect.r2, OX.MAX_ROWS - 1), c2 = Math.min(rect.c2, OX.MAX_COLS - 1);
      const area = (r2 - rect.r1 + 1) * (c2 - rect.c1 + 1);
      if (area <= 250000) {
        for (let r = rect.r1; r <= r2; r++) for (let c = rect.c1; c <= c2; c++) if (P.isLocked(sheet, r, c)) return true;
        return false;
      }
      const fullCols = rect.r1 === 0 && r2 === OX.MAX_ROWS - 1, fullRows = rect.c1 === 0 && c2 === OX.MAX_COLS - 1;
      if (!fullCols && !fullRows) return true; // conservative
      let locked = false;
      if (fullCols) for (let c = rect.c1; c <= c2 && !locked; c++) { const s = sheet.colStyles.get(c); if (!(s && s.unlocked)) locked = true; }
      if (fullRows) for (let r = rect.r1; r <= r2 && !locked; r++) { const s = sheet.rowStyles.get(r); if (!(s && s.unlocked)) locked = true; }
      if (locked) return true;
      sheet.rowStyles.forEach(function (s, r) { if (r >= rect.r1 && r <= r2 && !(s && s.unlocked)) locked = true; });
      if (locked) return true;
      sheet.cells.forEach(function (cell, k) {
        if (locked) return;
        const r = Math.floor(k / 16384), c = k % 16384;
        if (r >= rect.r1 && r <= r2 && c >= rect.c1 && c <= c2 && !(cell.s && cell.s.unlocked)) locked = true;
      });
      return locked;
    },
    /**
     * Can `action` run? action: 'edit' (rect must be unlocked), 'format' (formatCells or unlocked rect), an allow key
     * ('formatColumns', 'insertRows', 'sort' (+ unlocked rect), 'deleteRows' (+ unlocked rect), 'objects', ...),
     * 'never' (blocked while protected: merge, validation, ...) or 'structure' (workbook structure).
     */
    can: function (sheet, action, rect) {
      if (action === 'structure') return !P.structureLocked(sheet && sheet.wb ? sheet.wb : (OX.app && OX.app.wb));
      if (!P.isProtected(sheet)) return true;
      const allow = allowOf(sheet);
      switch (action) {
        case 'edit': return !rect || !P.rectLocked(sheet, rect);
        case 'format': return allow.formatCells || (!!rect && !P.rectLocked(sheet, rect));
        case 'insertHyperlinks': return allow.insertHyperlinks || (!!rect && !P.rectLocked(sheet, rect));
        case 'sort': case 'deleteRows': case 'deleteColumns': return !!allow[action] && (!rect || !P.rectLocked(sheet, rect));
        case 'never': return false;
        default: return !!allow[action];
      }
    },
    message: function (sheet, action) {
      if (action === 'structure') return WB_MSG;
      if (action === 'objects') return OBJ_MSG;
      if (ACTION_LABEL[action] && action !== 'formatCells') return ACTION_LABEL[action] + ' isn\'t allowed on this protected sheet. Unprotect the sheet in Review › Unprotect Sheet.';
      return MSG;
    },
    /** Show the (deduplicated, non-modal) protection notice. */
    notify: function (msg) {
      const now = Date.now();
      msg = msg || MSG;
      if (msg === lastMsg && now - lastNotice < 1500) return;
      lastNotice = now; lastMsg = msg;
      if (OX.app && OX.app.toast) OX.app.toast(msg);
      if (OX.announce) OX.announce(msg, true);
    },
    /** Throws (after notifying) when not allowed. */
    require: function (sheet, action, rect) {
      if (P.can(sheet, action, rect)) return;
      const msg = P.message(sheet, action);
      P.notify(msg);
      throw protErr(msg);
    },
    /** Returns false (after notifying) when not allowed. */
    check: function (sheet, action, rect) {
      if (P.can(sheet, action, rect)) return true;
      P.notify(P.message(sheet, action));
      return false;
    },
    /** Run fn with enforcement disabled (internal bookkeeping such as protecting itself). */
    bypass: function (fn) { bypass++; try { return fn(); } finally { bypass--; } },
    isError: function (e) { return !!(e && e.oxProtected); }
  };

  // ---------------------------------------------------------------------------------
  // Central enforcement: wrap OX.Ops mutators (checked before their transaction starts)
  // ---------------------------------------------------------------------------------
  function wrapOp(name, guard) {
    const orig = OX.Ops[name];
    if (typeof orig !== 'function' || orig._oxProt) return;
    const w = function () { guard.apply(null, arguments); return orig.apply(this, arguments); };
    w._oxProt = true;
    OX.Ops[name] = w;
  }
  function pasteRect(target, clip, mode) {
    const sh = clip.rows.length, sw = clip.rows[0] ? clip.rows[0].length : 1;
    const tr = mode === 'transpose';
    const bh = tr ? sw : sh, bw = tr ? sh : sw;
    const th = target.r2 - target.r1 + 1, tw = target.c2 - target.c1 + 1;
    const ny = clip.cut ? 1 : (th % bh === 0 ? th / bh : 1), nx = clip.cut ? 1 : (tw % bw === 0 ? tw / bw : 1);
    return { r1: target.r1, c1: target.c1, r2: target.r1 + bh * ny - 1, c2: target.c1 + bw * nx - 1 };
  }
  function installOpsGuards() {
    const R = P.require;
    wrapOp('applyStyle', function (wb, sheet, rect) { R(sheet, 'format', rect); });
    wrapOp('applyBorders', function (wb, sheet, rect) { R(sheet, 'format', rect); });
    wrapOp('clear', function (wb, sheet, rect, what) { R(sheet, what === 'formats' ? 'format' : what === 'notes' ? 'objects' : 'edit', rect); if (what === 'all') R(sheet, 'format', rect); });
    wrapOp('merge', function (wb, sheet) { R(sheet, 'never'); });
    wrapOp('unmerge', function (wb, sheet) { R(sheet, 'never'); });
    wrapOp('paste', function (wb, sheet, target, clip, mode) {
      R(sheet, mode === 'formats' ? 'format' : 'edit', pasteRect(target, clip, mode));
      if (clip.cut) { const src = wb.sheetById(clip.sheetId); if (src) R(src, 'edit', clip.rect); }
    });
    wrapOp('pasteText', function (wb, sheet, target, rows) {
      const w = Math.max.apply(null, rows.map(function (r) { return r.length; }).concat([1]));
      R(sheet, 'edit', { r1: target.r1, c1: target.c1, r2: Math.max(target.r2, target.r1 + rows.length - 1), c2: Math.max(target.c2, target.c1 + w - 1) });
    });
    wrapOp('fill', function (wb, sheet, src, target) { R(sheet, 'edit', target); });
    wrapOp('fillInput', function (wb, sheet, rect) { R(sheet, 'edit', rect); });
    wrapOp('shift', function (wb, sheet, axis, at, count) {
      const row = axis === 'row';
      if (count > 0) R(sheet, row ? 'insertRows' : 'insertColumns');
      else R(sheet, row ? 'deleteRows' : 'deleteColumns', row ? { r1: at, c1: 0, r2: at - count - 1, c2: OX.MAX_COLS - 1 } : { r1: 0, c1: at, r2: OX.MAX_ROWS - 1, c2: at - count - 1 });
    });
    wrapOp('shiftCells', function (wb, sheet) { R(sheet, 'never'); });
    wrapOp('sort', function (wb, sheet, rect) { R(sheet, 'sort', rect); });
    wrapOp('setAutoFilter', function (wb, sheet) { R(sheet, 'autoFilter'); });
    wrapOp('setColumnFilter', function (wb, sheet) { R(sheet, 'autoFilter'); });
    wrapOp('setColWidth', function (wb, sheet) { R(sheet, 'formatColumns'); });
    wrapOp('setRowHeight', function (wb, sheet) { R(sheet, 'formatRows'); });
    wrapOp('hide', function (wb, sheet, axis) { R(sheet, axis === 'row' ? 'formatRows' : 'formatColumns'); });
    wrapOp('removeDuplicates', function (wb, sheet, rect) { R(sheet, 'edit', rect); });
    wrapOp('textToColumns', function (wb, sheet, rect) { R(sheet, 'edit', rect); R(sheet, 'never'); });
  }

  // Workbook-level safety net (direct setInput callers, notes, sheet structure)
  function installWorkbookGuards() {
    const WP = OX.Workbook.prototype;
    if (WP._oxProt) return;
    WP._oxProt = true;
    const setInput = WP.setInput;
    WP.setInput = function (sheet, r, c, text) { P.require(sheet, 'edit', { r1: r, c1: c, r2: r, c2: c }); return setInput.apply(this, arguments); };
    const setNote = WP.setNote;
    WP.setNote = function (sheet) { P.require(sheet, 'objects'); return setNote.apply(this, arguments); };
    ['addSheet', 'removeSheet', 'renameSheet', 'moveSheet'].forEach(function (m) {
      const f = WP[m];
      WP[m] = function () { if (P.structureLocked(this)) P.require({ wb: this }, 'structure'); return f.apply(this, arguments); };
    });
    const setProp = WP.setProp;
    WP.setProp = function (obj, k) {
      if (k === 'hidden' && obj instanceof OX.Sheet && P.structureLocked(this)) P.require({ wb: this }, 'structure');
      return setProp.apply(this, arguments);
    };
  }
  installOpsGuards();
  installWorkbookGuards();

  // Commands that don't go through a guarded Ops/Workbook path
  const CMD_ACTIONS = {
    insertNote: 'objects', deleteNote: 'objects', clearNotes: 'objects', chart: 'objects',
    validation: 'never', condFormat: 'format', manageCond: 'never', clearCondSel: 'never', clearCondSheet: 'never', formatPainter: 'format',
    rowHeight: 'formatRows', autofitRows: 'formatRows', hideRows: 'formatRows', unhideRows: 'formatRows',
    colWidth: 'formatColumns', autofitCols: 'formatColumns', hideCols: 'formatColumns', unhideCols: 'formatColumns', defaultWidth: 'formatColumns',
    insertSheet: 'structure', deleteSheet: 'structure', renameSheet: 'structure', duplicateSheet: 'structure', pivot: 'structure',
    filter: 'autoFilter', clearFilter: 'autoFilter', reapplyFilter: 'autoFilter', filterBySelection: 'autoFilter',
    textToColumns: 'never', removeDuplicates: 'never', fillSeries: 'edit', replace: 'edit', autosum: 'edit'
  };
  P.commandAction = function (id) { return CMD_ACTIONS[id] || null; };
  P.registerCommandAction = function (id, action) { CMD_ACTIONS[id] = action; };
  function commandAllowed(app, id) {
    const action = CMD_ACTIONS[id];
    if (!action) return true;
    const sheet = app.sheet;
    if (action === 'structure') return P.check(sheet, 'structure');
    if (!P.isProtected(sheet)) return true;
    if (action === 'edit' || action === 'format') {
      const ok = app.sel.ranges.every(function (r) { return P.can(sheet, action, r); });
      if (!ok) P.notify(P.message(sheet, action));
      return ok;
    }
    return P.check(sheet, action);
  }

  // ---------------------------------------------------------------------------------
  // UI: protect / unprotect dialogs
  // ---------------------------------------------------------------------------------
  function h() { return OX.h.apply(null, arguments); }
  function pwField(label, id) { const i = h('input', { type: 'password', autocomplete: 'new-password', id: id, 'aria-label': label }); return { input: i, el: h('label.field', h('span.field-label', label), i) }; }

  function withPassword(title, prot, onOk) {
    if (!OX.Hash.hasPassword(prot)) { onOk(); return; }
    const f = pwField('Password', 'ox-unprot-pw');
    const err = h('div.prot-error', { role: 'alert' });
    OX.Dialogs.dialog({ title: title, width: 340, body: [f.el, err], buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
      if (!OX.Hash.verify(prot, f.input.value)) { err.textContent = 'The password you supplied is not correct.'; f.input.select(); return false; }
      onOk();
    } }] });
    setTimeout(function () { f.input.focus(); }, 0);
  }

  P.protectSheetDialog = function (app) {
    const sheet = app.sheet;
    if (sheet.protection) { P.unprotectSheet(app); return; }
    const pw = pwField('Password to unprotect sheet (optional)', 'ox-prot-pw');
    const allow = Object.assign({}, OX.XLSXExtras.DEFAULT_ALLOW);
    const list = h('div.prot-allow', { role: 'group', 'aria-label': 'Allow all users of this worksheet to' });
    const boxes = {};
    ALLOW_UI.forEach(function (a) {
      const cb = h('input', { type: 'checkbox', checked: !!allow[a[0]] });
      boxes[a[0]] = cb;
      list.appendChild(h('label.check', cb, ' ' + a[1]));
    });
    OX.Dialogs.dialog({ title: 'Protect Sheet', width: 380, body: [pw.el, h('div.field-label', 'Allow all users of this worksheet to:'), list,
      h('p.hint', 'Cells are locked by default. Unlock the cells people may edit first (Format Cells › Protection). Protecting clears the undo history.')],
    buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
      const a = {};
      ALLOW_UI.forEach(function (x) { a[x[0]] = !!boxes[x[0]].checked; });
      const finish = function (password) {
        const prot = { allow: a };
        if (password) { app.setStatus('Protecting…'); prot.hash = OX.Hash.makePassword(password); }
        applySheetProtection(app, sheet, prot);
      };
      if (!pw.input.value) { finish(''); return; }
      const val = pw.input.value;
      // confirm, like Excel
      const c = pwField('Reenter password to proceed', 'ox-prot-pw2');
      const err = h('div.prot-error', { role: 'alert' });
      setTimeout(function () {
        OX.Dialogs.dialog({ title: 'Confirm Password', width: 340, body: [c.el, h('p.hint', 'If you lose or forget the password, it can\'t be recovered.'), err], buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
          if (c.input.value !== val) { err.textContent = 'The confirmation password is not identical.'; c.input.select(); return false; }
          setTimeout(function () { finish(val); }, 20);
        } }] });
        setTimeout(function () { c.input.focus(); }, 0);
      }, 0);
    } }] });
    setTimeout(function () { pw.input.focus(); }, 0);
  };
  function applySheetProtection(app, sheet, prot) {
    // Not undoable (like Excel): otherwise Undo would remove a password-protected lock.
    app.wb.tx('Protect Sheet', function () { sheet.protection = prot; });
    clearUndo(app.wb);
    app.updateStatus();
    OX.announce(prot ? 'Sheet protected' : 'Sheet unprotected');
    app.toast(prot ? 'Sheet protected.' + (prot.hash ? ' A password is required to unprotect it.' : '') : 'Sheet unprotected.');
    refreshLabels(app);
  }
  function clearUndo(wb) { wb.undoStack = []; wb.redoStack = []; wb.undoWeight = 0; if (OX.Ribbon && OX.app) OX.Ribbon.refresh(OX.app); }
  P.unprotectSheet = function (app) {
    const sheet = app.sheet;
    if (!sheet.protection) return;
    withPassword('Unprotect Sheet', sheet.protection, function () {
      app.wb.tx('Unprotect Sheet', function () { sheet.protection = null; });
      app.updateStatus();
      OX.announce('Sheet unprotected');
      app.toast('Sheet unprotected.');
      refreshLabels(app);
    });
  };
  P.protectWorkbookDialog = function (app) {
    const wb = app.wb;
    if (wb.protection && wb.protection.structure) {
      withPassword('Unprotect Workbook', wb.protection, function () {
        wb.tx('Unprotect Workbook', function () { wb.protection = null; });
        app.toast('Workbook structure unprotected.'); refreshLabels(app);
      });
      return;
    }
    const st = h('input', { type: 'checkbox', checked: true });
    const pw = pwField('Password (optional)', 'ox-wbprot-pw');
    OX.Dialogs.dialog({ title: 'Protect Structure and Windows', width: 360, body: [h('div.field-label', 'Protect workbook for:'), h('label.check', st, ' Structure (add, delete, rename, move, hide sheets)'), pw.el],
      buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, action: function () {
        if (!st.checked) return;
        const prot = { structure: true };
        if (pw.input.value) prot.hash = OX.Hash.makePassword(pw.input.value);
        wb.tx('Protect Workbook', function () { wb.protection = prot; });
        clearUndo(wb);
        app.toast('Workbook structure protected.'); OX.announce('Workbook structure protected'); refreshLabels(app);
      } }] });
    setTimeout(function () { st.focus(); }, 0);
  };
  /** Toggle the Locked flag of the selection (Format › Lock Cell). */
  P.toggleLock = function (app) {
    const locked = P.isLocked(app.sheet, app.sel.active.r, app.sel.active.c);
    app.applyStyle({ unlocked: locked ? true : null }, locked ? 'Unlock cells' : 'Lock cells');
  };

  function refreshLabels(app) {
    const panel = document.querySelector('.rpanel[data-tab="review"]');
    if (!panel) return;
    panel.querySelectorAll('.rbtn').forEach(function (b) {
      const l = b.querySelector('.rlabel');
      if (!l) return;
      if (/^(Un)?[Pp]rotect Sheet$/.test(l.textContent)) { l.textContent = app.sheet.protection ? 'Unprotect Sheet' : 'Protect Sheet'; b.classList.toggle('on', !!app.sheet.protection); }
      if (/^Protect Workbook$/.test(l.textContent)) b.classList.toggle('on', !!(app.wb.protection && app.wb.protection.structure));
    });
  }
  P.refreshLabels = refreshLabels;

  // ---------------------------------------------------------------------------------
  // Wiring
  // ---------------------------------------------------------------------------------
  OX.events.on('init', function (app) {
    // editor start guard (editor.js calls app.sheetProtected())
    app.sheetProtected = function () {
      const a = app.grid.sel.active;
      if (P.can(app.sheet, 'edit', { r1: a.r, c1: a.c, r2: a.r, c2: a.c })) return false;
      P.notify(MSG);
      return true;
    };
    // protection errors become a short notice instead of a modal alert
    const alert0 = app.alert;
    app.alert = function (msg) {
      if (msg === MSG || msg === WB_MSG || msg === OBJ_MSG || /protected sheet\. Unprotect/.test(String(msg))) { P.notify(msg); return; }
      return alert0.apply(app, arguments);
    };
    // hidden formulas are not shown in the formula bar
    const ufb = app.updateFormulaBar;
    app.updateFormulaBar = function () {
      ufb.apply(app, arguments);
      if (app.editor && app.editor.active) return;
      const a = app.sel.active, sh = app.sheet;
      const cell = sh.getCell(a.r, a.c);
      if (cell && cell.f && P.formulaHidden(sh, a.r, a.c)) app.formulaInput.value = '';
    };
    // command guard
    const run0 = OX.Commands.run;
    OX.Commands.run = function (a, id, arg) {
      if (!commandAllowed(a, id)) return;
      return run0.apply(this, arguments);
    };
    // column/row resize drag
    const G = OX.Grid.prototype;
    if (!G._oxProt) {
      G._oxProt = true;
      const sr = G.startResize;
      G.startResize = function (rt) { if (!P.check(this.sheet, rt.axis === 'col' ? 'formatColumns' : 'formatRows')) return; return sr.apply(this, arguments); };
      const sel = G.select;
      G.select = function (r, c, extend) {
        const sh = this.sheet;
        if (P.isProtected(sh) && !extend) {
          const al = allowOf(sh);
          const lk = P.isLocked(sh, r, c);
          if ((lk && !al.selectLocked) || (!lk && !al.selectUnlocked)) return;
        }
        return sel.apply(this, arguments);
      };
    }
    // commands
    const reg = OX.CommandRegistry.register;
    reg({ id: 'protectSheet', label: 'Protect Sheet…', category: 'Review', keywords: 'lock password protect unprotect sheet worksheet security', icon: 'lock', run: function (a) { P.protectSheetDialog(a); }, checked: function (a) { return !!a.sheet.protection; } });
    reg({ id: 'unprotectSheet', label: 'Unprotect Sheet…', category: 'Review', keywords: 'unlock password remove protection', icon: 'lock', run: function (a) { P.unprotectSheet(a); }, enabled: function (a) { return !!a.sheet.protection; } });
    reg({ id: 'protectWorkbook', label: 'Protect Workbook…', category: 'Review', keywords: 'lock structure sheets password unprotect workbook', icon: 'lockBook', run: function (a) { P.protectWorkbookDialog(a); } });
    reg({ id: 'lockCell', label: 'Lock Cell (toggle)', category: 'Review', keywords: 'locked unlocked protection format cells', icon: 'lock', run: function (a) { P.toggleLock(a); } });
    reg({ id: 'formatProtection', label: 'Format Cells: Protection…', category: 'Review', keywords: 'locked hidden formula protection', run: function (a) { a.cmd('formatCells', 'protection'); } });
    OX.events.on('sheet', function () { refreshLabels(app); });
    OX.events.on('change', function () { refreshLabels(app); });
  });
})(globalThis.OX = globalThis.OX || {});
