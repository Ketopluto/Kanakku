/* Command implementations (ribbon buttons, menus and keyboard shortcuts all route through here). */
(function (OX) {
  'use strict';
  const Ops = OX.Ops;

  function selCols(app) {
    const out = new Set();
    app.sel.ranges.forEach(function (r) { for (let c = r.c1; c <= Math.min(r.c2, r.c1 + 16383); c++) out.add(c); });
    return Array.from(out).sort(function (a, b) { return a - b; });
  }
  function selRows(app) {
    const out = new Set();
    app.sel.ranges.forEach(function (r) { const end = Math.min(r.r2, OX.MAX_ROWS - 1); for (let i = r.r1; i <= end; i++) out.add(i); });
    return Array.from(out).sort(function (a, b) { return a - b; });
  }
  function dataRect(app) {
    // selection, or the current region if a single cell is selected
    const r = app.range;
    if (r.r1 === r.r2 && r.c1 === r.c2) return Ops.currentRegion(app.sheet, r.r1, r.c1);
    if (Ops.isFullCols(r) || Ops.isFullRows(r)) return Ops.clipToUsed(app.sheet, r);
    return Object.assign({}, r);
  }
  function guessHeader(sheet, rect) {
    if (rect.r2 <= rect.r1) return false;
    let textTop = 0, numBelow = 0;
    for (let c = rect.c1; c <= rect.c2; c++) {
      const a = sheet.getValue(rect.r1, c), b = sheet.getValue(rect.r1 + 1, c);
      if (typeof a === 'string') textTop++;
      if (typeof b === 'number') numBelow++;
    }
    return textTop === rect.c2 - rect.c1 + 1 || (textTop > 0 && numBelow > 0);
  }
  OX.guessHeader = guessHeader;
  OX.dataRect = dataRect;

  function autoSum(app, fn) {
    fn = fn || 'SUM';
    const sh = app.sheet, r = app.range;
    const isNum = function (rr, cc) { return typeof sh.getValue(rr, cc) === 'number'; };
    if (r.r1 === r.r2 && r.c1 === r.c2) {
      // look up for a numeric block, else left
      let rr = r.r1 - 1;
      while (rr >= 0 && sh.getValue(rr, r.c1) === null) rr--;
      let ref = null;
      if (rr >= 0 && isNum(rr, r.c1)) {
        const end = rr;
        while (rr >= 0 && (isNum(rr, r.c1) || sh.getValue(rr, r.c1) === null) && !(sh.getCell(rr, r.c1) && sh.getCell(rr, r.c1).f && /^(SUM|SUBTOTAL)\(/.test(OX.Formula.toString(sh.getCell(rr, r.c1).f)))) rr--;
        let start = rr + 1;
        while (start < end && sh.getValue(start, r.c1) === null) start++;
        ref = OX.rangeAddr(start, r.c1, end, r.c1);
      } else {
        let cc = r.c1 - 1;
        while (cc >= 0 && sh.getValue(r.r1, cc) === null) cc--;
        if (cc >= 0 && isNum(r.r1, cc)) {
          const end = cc;
          while (cc >= 0 && isNum(r.r1, cc)) cc--;
          ref = OX.rangeAddr(r.r1, cc + 1, r.r1, end);
        }
      }
      app.editor.start('=' + fn + '(' + (ref || '') + ')', 'enter');
      if (!ref) { const el = app.editor.focusTarget; el.setSelectionRange(el.value.length - 1, el.value.length - 1); }
      return;
    }
    // multi-cell: totals below each column (or right of rows when a single row is selected)
    app.run(function () {
      app.wb.tx('AutoSum', function () {
        if (r.r1 === r.r2) {
          app.wb.setInput(sh, r.r1, r.c2 + 1, '=' + fn + '(' + OX.rangeAddr(r.r1, r.c1, r.r2, r.c2) + ')');
        } else {
          for (let c = r.c1; c <= r.c2; c++) {
            let last = r.r2;
            const bottomEmpty = sh.getValue(r.r2, c) === null;
            const target = bottomEmpty ? r.r2 : r.r2 + 1;
            last = bottomEmpty ? r.r2 - 1 : r.r2;
            app.wb.setInput(sh, target, c, '=' + fn + '(' + OX.rangeAddr(r.r1, c, last, c) + ')');
          }
        }
      });
    });
  }

  function clearOrSet(app, what) {
    app.run(function () { app.wb.tx('Clear', function () { app.sel.ranges.forEach(function (r) { Ops.clear(app.wb, app.sheet, r, what); }); }); });
  }

  function insertShift(app, axis) {
    const r = app.range;
    app.run(function () {
      if (axis === 'row') Ops.insertRows(app.wb, app.sheet, r.r1, r.r2 - r.r1 + 1);
      else Ops.insertCols(app.wb, app.sheet, r.c1, Math.min(r.c2, OX.MAX_COLS - 1) - r.c1 + 1);
    });
  }
  function deleteShift(app, axis) {
    const r = app.range;
    app.run(function () {
      if (axis === 'row') Ops.deleteRows(app.wb, app.sheet, r.r1, Math.min(r.r2, OX.MAX_ROWS - 1) - r.r1 + 1);
      else Ops.deleteCols(app.wb, app.sheet, r.c1, Math.min(r.c2, OX.MAX_COLS - 1) - r.c1 + 1);
    });
    const a = app.sel.active;
    app.grid.select(a.r, a.c);
  }

  function sortQuick(app, asc) {
    const sh = app.sheet;
    const r = app.range;
    let rect, keyCol = app.sel.active.c, header;
    if (r.r1 === r.r2 && r.c1 === r.c2) { rect = Ops.currentRegion(sh, r.r1, r.c1); header = guessHeader(sh, rect); }
    else { rect = dataRect(app); header = guessHeader(sh, rect) && (sh.autoFilter ? sh.autoFilter.r1 === rect.r1 : false); }
    if (sh.autoFilter && keyCol >= sh.autoFilter.c1 && keyCol <= sh.autoFilter.c2) {
      rect = { r1: sh.autoFilter.r1, c1: sh.autoFilter.c1, r2: Math.min(sh.autoFilter.r2, Math.max(sh.usedExtent().r2, sh.autoFilter.r1)), c2: sh.autoFilter.c2 };
      header = true;
    }
    app.run(function () { Ops.sort(app.wb, sh, rect, [{ col: keyCol, asc: asc }], header); });
  }

  function toggleFilter(app) {
    const sh = app.sheet;
    if (sh.autoFilter) { app.run(function () { Ops.setAutoFilter(app.wb, sh, null); }); return; }
    const r = app.range;
    let rect = r.r1 === r.r2 && r.c1 === r.c2 ? Ops.currentRegion(sh, r.r1, r.c1) : dataRect(app);
    if (rect.r2 === rect.r1 && sh.getValue(rect.r1, rect.c1) === null) { app.alert('Select a cell in a range of data first.'); return; }
    if (Ops.isFullCols(r)) rect.r2 = OX.MAX_ROWS - 1;
    else rect.r2 = Math.max(rect.r2, rect.r1);
    app.run(function () { Ops.setAutoFilter(app.wb, sh, rect); });
  }

  function hideUnhide(app, axis, hide) {
    if (axis === 'row') {
      const rows = selRows(app);
      app.run(function () { app.wb.tx(hide ? 'Hide rows' : 'Unhide rows', function () { rows.forEach(function (r) { if (app.sheet.hiddenRows.has(r) !== hide) app.wb.setSetMember(app.sheet.hiddenRows, r, hide); }); }); });
    } else {
      const cols = selCols(app);
      app.run(function () { app.wb.tx(hide ? 'Hide columns' : 'Unhide columns', function () { cols.forEach(function (c) { if (app.sheet.hiddenCols.has(c) !== hide) app.wb.setSetMember(app.sheet.hiddenCols, c, hide); }); }); });
    }
  }

  function duplicateSheet(app) {
    const src = app.sheet, wb = app.wb;
    app.run(function () {
      wb.tx('Duplicate sheet', function () {
        let base = src.name.replace(/ \(\d+\)$/, '');
        const name = wb.uniqueSheetName(base);
        const sh = wb.addSheet(name, wb.sheets.indexOf(src) + 1);
        src.cells.forEach(function (cell, k) {
          const c = Object.assign({}, cell);
          delete c.val; delete c.arr; delete c._pass; delete c._st; delete c._deps;
          wb._put(sh, k, c);
        });
        ['colWidths', 'rowHeights', 'colStyles', 'rowStyles', 'rowLevels', 'colLevels'].forEach(function (p) { sh[p] = new Map(src[p]); });
        sh.autoRows = new Set(src.autoRows); sh.hiddenRows = new Set(src.hiddenRows); sh.hiddenCols = new Set(src.hiddenCols);
        sh.merges = OX.deepClone(src.merges); sh.condFormats = OX.deepClone(src.condFormats); sh.validations = OX.deepClone(src.validations);
        sh.freezeRows = src.freezeRows; sh.freezeCols = src.freezeCols; sh.defaultColWidth = src.defaultColWidth; sh.defaultRowHeight = src.defaultRowHeight;
        sh.charts = OX.deepClone(src.charts).map(function (c) { c.id = 'c' + Math.random().toString(36).slice(2); return c; });
        sh.autoFilter = OX.deepClone(src.autoFilter);
        if (OX.Tables) OX.Tables.copyTables(wb, src, sh); // copied tables get new names (Table1 -> Table2)
      });
    });
    app.activateSheet(wb.sheets.indexOf(src) + 1);
  }

  const C = {
    // file
    new: function (app) { app.newWorkbook(); },
    closeWorkbook: function (app) { app.closeWorkbook(); },
    open: function (app) { app.open(); },
    save: function (app) { app.save(); },
    saveAs: function (app) { OX.Dialogs.saveAs(app); },
    exportXlsx: function (app) { app.saveAs('xlsx'); },
    exportCsv: function (app) { app.saveAs('csv'); },
    exportOsheet: function (app) { app.saveAs('osheet'); },
    print: function (app) { OX.Print.print(app); },
    // edit
    undo: function (app) { app.undo(); },
    redo: function (app) { app.redo(); },
    cut: function (app) { app.doCopy(true, null); app.copyToSystem(); },
    copy: function (app) { app.doCopy(false, null); app.copyToSystem(); },
    paste: function (app) { app.pasteFromSystem('all'); },
    pasteValues: function (app) { app.pasteFromSystem('values'); },
    pasteFormulas: function (app) { app.pasteFromSystem('formulas'); },
    pasteFormats: function (app) { app.pasteFromSystem('formats'); },
    pasteTranspose: function (app) { app.pasteFromSystem('transpose'); },
    formatPainter: function (app) {
      const src = app.range;
      const clip = Ops.copy(app.wb, app.sheet, src, false);
      app.toast('Select the cells to apply the formatting to.');
      const once = function () {
        app.grid.scroller.removeEventListener('mouseup', once);
        setTimeout(function () { app.run(function () { Ops.paste(app.wb, app.sheet, app.range, clip, 'formats'); }); }, 0);
      };
      app.grid.scroller.addEventListener('mouseup', once);
    },
    clearAll: function (app) { clearOrSet(app, 'all'); },
    clearContents: function (app) {
      // Excel: Delete on spilled cells does nothing; editing an anchor removes the whole array
      clearOrSet(app, 'contents');
    },
    clearFormats: function (app) { clearOrSet(app, 'formats'); },
    clearNotes: function (app) { clearOrSet(app, 'notes'); },
    fillDown: function (app) {
      const r = app.range;
      app.run(function () {
        if (r.r1 === r.r2) { if (r.r1 === 0) return; Ops.fill(app.wb, app.sheet, { r1: r.r1 - 1, c1: r.c1, r2: r.r1 - 1, c2: r.c2 }, { r1: r.r1 - 1, c1: r.c1, r2: r.r2, c2: r.c2 }, true); }
        else Ops.fill(app.wb, app.sheet, { r1: r.r1, c1: r.c1, r2: r.r1, c2: r.c2 }, r, true);
      });
    },
    fillRight: function (app) {
      const r = app.range;
      app.run(function () {
        if (r.c1 === r.c2) { if (r.c1 === 0) return; Ops.fill(app.wb, app.sheet, { r1: r.r1, c1: r.c1 - 1, r2: r.r2, c2: r.c1 - 1 }, { r1: r.r1, c1: r.c1 - 1, r2: r.r2, c2: r.c2 }, true); }
        else Ops.fill(app.wb, app.sheet, { r1: r.r1, c1: r.c1, r2: r.r2, c2: r.c1 }, r, true);
      });
    },
    fillUp: function (app) { const r = app.range; if (r.r1 === r.r2) return; app.run(function () { Ops.fill(app.wb, app.sheet, { r1: r.r2, c1: r.c1, r2: r.r2, c2: r.c2 }, r, true); }); },
    fillLeft: function (app) { const r = app.range; if (r.c1 === r.c2) return; app.run(function () { Ops.fill(app.wb, app.sheet, { r1: r.r1, c1: r.c2, r2: r.r2, c2: r.c2 }, r, true); }); },
    fillSeries: function (app) { OX.Dialogs.series(app); },
    find: function (app) { OX.Dialogs.find(app, false); },
    replace: function (app) { OX.Dialogs.find(app, true); },
    goto: function (app) { OX.Dialogs.goto(app); },
    gotoSpecial: function (app) { OX.Dialogs.gotoSpecial(app); },
    selectAll: function (app) {
      const r = app.range, sh = app.sheet;
      const reg = Ops.currentRegion(sh, app.sel.active.r, app.sel.active.c);
      const isReg = r.r1 === reg.r1 && r.c1 === reg.c1 && r.r2 === reg.r2 && r.c2 === reg.c2;
      if (!isReg && (reg.r2 > reg.r1 || reg.c2 > reg.c1)) app.grid.selectRect(reg, app.sel.active);
      else app.grid.selectRect({ r1: 0, c1: 0, r2: OX.MAX_ROWS - 1, c2: OX.MAX_COLS - 1 }, app.sel.active);
    },
    // font
    bold: function (app) { app.toggleStyle('b'); },
    italic: function (app) { app.toggleStyle('i'); },
    underline: function (app) { app.toggleStyle('u'); },
    doubleUnderline: function (app) { app.applyStyle({ u: app.activeStyle().u === 'double' ? null : 'double' }); },
    strike: function (app) { app.toggleStyle('st'); },
    fontFamily: function (app, v) { app.applyStyle({ font: v === OX.DEFAULT_FONT ? null : v }); },
    fontSize: function (app, v) { const n = parseFloat(v); if (n > 0 && n <= 409) app.applyStyle({ sz: n === 11 ? null : n }); },
    growFont: function (app) { const s = app.activeStyle().sz || 11; const sizes = [8, 9, 10, 11, 12, 14, 16, 18, 20, 22, 24, 26, 28, 36, 48, 72]; const n = sizes.find(function (x) { return x > s; }) || s + 10; app.applyStyle({ sz: n }); },
    shrinkFont: function (app) { const s = app.activeStyle().sz || 11; const sizes = [8, 9, 10, 11, 12, 14, 16, 18, 20, 22, 24, 26, 28, 36, 48, 72]; const n = sizes.slice().reverse().find(function (x) { return x < s; }) || Math.max(1, s - 1); app.applyStyle({ sz: n === 11 ? null : n }); },
    fontColor: function (app, v) { app.applyStyle({ color: v || null }); },
    fillColor: function (app, v) { app.applyStyle({ fill: v || null }); },
    // alignment
    alignLeft: function (app) { app.applyStyle({ ha: app.activeStyle().ha === 'left' ? null : 'left' }); },
    alignCenter: function (app) { app.applyStyle({ ha: app.activeStyle().ha === 'center' ? null : 'center' }); },
    alignRight: function (app) { app.applyStyle({ ha: app.activeStyle().ha === 'right' ? null : 'right' }); },
    alignTop: function (app) { app.applyStyle({ va: 'top' }); },
    alignMiddle: function (app) { app.applyStyle({ va: 'middle' }); },
    alignBottom: function (app) { app.applyStyle({ va: null }); },
    wrap: function (app) { app.applyStyle({ wrap: app.activeStyle().wrap ? null : true }); },
    indentInc: function (app) { app.applyStyle({ ind: Math.min(15, (app.activeStyle().ind || 0) + 1) }); },
    indentDec: function (app) { const n = (app.activeStyle().ind || 0) - 1; app.applyStyle({ ind: n > 0 ? n : null }); },
    mergeCenter: function (app) {
      const r = app.range;
      if (app.sheet.mergeAt(r.r1, r.c1) && app.isMergeSel()) { app.run(function () { Ops.unmerge(app.wb, app.sheet, r); }); return; }
      const doIt = function () { app.run(function () { Ops.merge(app.wb, app.sheet, r, 'center'); }); };
      if (countValues(app.sheet, r) > 1) OX.Dialogs.confirm('Merging cells only keeps the upper-left value and discards other values.', doIt, 'Merge cells');
      else doIt();
    },
    mergeAcross: function (app) { const r = app.range; app.run(function () { Ops.merge(app.wb, app.sheet, r, 'across'); }); },
    mergeCells: function (app) { const r = app.range; const doIt = function () { app.run(function () { Ops.merge(app.wb, app.sheet, r, 'merge'); }); }; if (countValues(app.sheet, r) > 1) OX.Dialogs.confirm('Merging cells only keeps the upper-left value and discards other values.', doIt, 'Merge cells'); else doIt(); },
    unmerge: function (app) { const r = app.range; app.run(function () { Ops.unmerge(app.wb, app.sheet, r); }); },
    // number
    numberFormat: function (app, v) { app.setNumFmt(v); },
    currency: function (app) { app.setNumFmt('$#,##0.00'); },
    accounting: function (app) { app.setNumFmt(OX.NumFmt.PRESETS.accounting); },
    percent: function (app) { app.setNumFmt('0%'); },
    comma: function (app) { app.setNumFmt('_(* #,##0.00_);_(* (#,##0.00);_(* "-"??_);_(@_)'); },
    decInc: function (app) { app.changeDecimals(1); },
    decDec: function (app) { app.changeDecimals(-1); },
    formatCells: function (app, tab) { OX.Dialogs.formatCells(app, tab); },
    borders: function (app, preset) {
      app.run(function () { app.wb.tx('Borders', function () { app.sel.ranges.forEach(function (r) { Ops.applyBorders(app.wb, app.sheet, r, preset, app.borderColor || '#000000', app.borderStyle || 'thin'); }); }); });
    },
    // cells
    insertRows: function (app) { insertShift(app, 'row'); },
    insertCols: function (app) { insertShift(app, 'col'); },
    deleteRows: function (app) { deleteShift(app, 'row'); },
    deleteCols: function (app) { deleteShift(app, 'col'); },
    insertDialog: function (app) {
      const r = app.range;
      if (Ops.isFullRows(r)) return insertShift(app, 'row');
      if (Ops.isFullCols(r)) return insertShift(app, 'col');
      OX.Dialogs.insertDelete(app, true);
    },
    deleteDialog: function (app) {
      const r = app.range;
      if (Ops.isFullRows(r)) return deleteShift(app, 'row');
      if (Ops.isFullCols(r)) return deleteShift(app, 'col');
      OX.Dialogs.insertDelete(app, false);
    },
    rowHeight: function (app) { OX.Dialogs.sizeDialog(app, 'row'); },
    colWidth: function (app) { OX.Dialogs.sizeDialog(app, 'col'); },
    defaultWidth: function (app) { OX.Dialogs.prompt('Standard column width (pixels):', String(app.sheet.defaultColWidth), function (v) { const n = parseInt(v, 10); if (n > 0) app.run(function () { app.wb.tx('Default width', function () { app.wb.setProp(app.sheet, 'defaultColWidth', n); }); }); }, 'Standard Width'); },
    autofitCols: function (app) { const cols = selCols(app); app.wb.tx('AutoFit', function () { cols.forEach(function (c) { app.wb.setMapValue(app.sheet.colWidths, c, Math.min(1500, app.grid.measureColumn(c))); }); }); },
    autofitRows: function (app) { const rows = selRows(app).filter(function (r) { return r <= app.sheet.formattedExtent().r2; }); app.wb.tx('AutoFit', function () { rows.forEach(function (r) { const h = app.grid.measureRow(r); app.wb.setMapValue(app.sheet.rowHeights, r, h === app.sheet.defaultRowHeight ? null : h); }); }); },
    hideRows: function (app) { hideUnhide(app, 'row', true); },
    unhideRows: function (app) {
      const r = app.range;
      // include neighbours so selecting around hidden rows works
      const rows = []; for (let i = Math.max(0, r.r1 - (r.r1 === r.r2 ? 0 : 0)); i <= Math.min(r.r2, OX.MAX_ROWS - 1); i++) rows.push(i);
      app.run(function () { app.wb.tx('Unhide rows', function () { app.sheet.hiddenRows.forEach(function (x) { if (x >= r.r1 && x <= r.r2 || (r.r1 === r.r2 && (x === r.r1 - 1 || x === r.r1 + 1))) app.wb.setSetMember(app.sheet.hiddenRows, x, false); }); }); });
    },
    hideCols: function (app) { hideUnhide(app, 'col', true); },
    unhideCols: function (app) {
      const r = app.range;
      app.run(function () { app.wb.tx('Unhide columns', function () { Array.from(app.sheet.hiddenCols).forEach(function (x) { if (x >= r.c1 && x <= r.c2 || (r.c1 === r.c2 && (x === r.c1 - 1 || x === r.c1 + 1))) app.wb.setSetMember(app.sheet.hiddenCols, x, false); }); }); });
    },
    // sheets
    insertSheet: function (app) {
      app.run(function () { app.wb.tx('Insert sheet', function () { app.wb.addSheet(null, app.wb.activeSheet + 1); }); });
      app.activateSheet(app.wb.activeSheet + 1);
    },
    deleteSheet: function (app) {
      const sh = app.sheet;
      const go = function () { app.run(function () { app.wb.tx('Delete sheet', function () { app.wb.removeSheet(sh); }); }); app.activateSheet(Math.min(app.wb.activeSheet, app.wb.sheets.length - 1)); };
      if (sh.cells.size) OX.Dialogs.confirm('The sheet "' + sh.name + '" may contain data. Delete it? (You can undo this.)', go, 'Delete sheet'); else go();
    },
    renameSheet: function (app) { OX.Dialogs.prompt('Sheet name:', app.sheet.name, function (v) { app.run(function () { app.wb.tx('Rename sheet', function () { app.wb.renameSheet(app.sheet, v); }); }); }, 'Rename Sheet'); },
    duplicateSheet: duplicateSheet,
    // insert
    chart: function (app, type) { app.charts.insert(type || 'column'); },
    pivot: function (app) { OX.Dialogs.pivot(app); },
    insertFunction: function (app) { OX.Dialogs.insertFunction(app); },
    insertNote: function (app) {
      const a = app.sel.active;
      const cell = app.sheet.getCell(a.r, a.c);
      OX.Dialogs.prompt('Note for ' + OX.addr(a.r, a.c) + ':', cell && cell.n || '', function (v) { app.run(function () { app.wb.tx('Note', function () { app.wb.setNote(app.sheet, a.r, a.c, v || null); }); }); }, 'Note', true);
    },
    deleteNote: function (app) { const a = app.sel.active; app.run(function () { app.wb.tx('Delete note', function () { app.wb.setNote(app.sheet, a.r, a.c, null); }); }); },
    // formulas
    autosum: function (app, fn) { autoSum(app, fn); },
    nameManager: function (app) { OX.Dialogs.nameManager(app); },
    defineName: function (app) { OX.Dialogs.defineName(app); },
    showFormulas: function (app) { app.grid.showFormulas = !app.grid.showFormulas; app.grid.textCache.clear(); app.grid.requestRender(); OX.Ribbon.refresh(app); },
    calcNow: function (app) { app.wb._forceCalc = true; app.wb.recalc(); app.wb._forceCalc = false; app._needsCalc = false; app.grid.requestRender(); app.updateStatus(); },
    calcAuto: function (app) { app.wb.calcMode = 'auto'; app.wb.recalc(); app.grid.requestRender(); OX.Ribbon.refresh(app); },
    calcManual: function (app) { app.wb.calcMode = 'manual'; OX.Ribbon.refresh(app); },
    insertFn: function (app, name) {
      if (app.editor.active) { const el = app.editor.focusTarget; app.editor.replaceRange(el.selectionStart, el.selectionEnd, name + '('); return; }
      app.editor.start('=' + name + '(', 'enter');
    },
    // data
    sortAsc: function (app) { sortQuick(app, true); },
    sortDesc: function (app) { sortQuick(app, false); },
    customSort: function (app) { OX.Dialogs.sort(app); },
    filter: function (app) { toggleFilter(app); },
    clearFilter: function (app) {
      const sh = app.sheet;
      if (!sh.autoFilter) return;
      app.run(function () { app.wb.tx('Clear filter', function () { app.wb.setProp(sh, 'autoFilter', Object.assign({}, sh.autoFilter, { filters: {} })); Ops.applyFilter(app.wb, sh); }); });
    },
    reapplyFilter: function (app) { const sh = app.sheet; if (sh.autoFilter) app.run(function () { app.wb.tx('Reapply', function () { Ops.applyFilter(app.wb, sh); }); }); },
    filterBySelection: function (app) {
      const sh = app.sheet, a = app.sel.active;
      if (!sh.autoFilter) toggleFilter(app);
      const af = sh.autoFilter;
      if (!af || a.c < af.c1 || a.c > af.c2) return;
      app.run(function () { Ops.setColumnFilter(app.wb, sh, a.c - af.c1, [Ops.displayText(sh, a.r, a.c)]); });
    },
    textToColumns: function (app) { OX.Dialogs.textToColumns(app); },
    removeDuplicates: function (app) { OX.Dialogs.removeDuplicates(app); },
    validation: function (app) { OX.Dialogs.validation(app); },
    condFormat: function (app, kind) { OX.Dialogs.condFormat(app, kind); },
    clearCondSel: function (app) {
      const r = app.range, sh = app.sheet;
      app.run(function () { app.wb.tx('Clear rules', function () { app.wb.setProp(sh, 'condFormats', sh.condFormats.filter(function (cf) { return !cf.ranges.some(function (g) { return g.r1 <= r.r2 && g.r2 >= r.r1 && g.c1 <= r.c2 && g.c2 >= r.c1; }); })); }); });
    },
    clearCondSheet: function (app) { app.run(function () { app.wb.tx('Clear rules', function () { app.wb.setProp(app.sheet, 'condFormats', []); }); }); },
    manageCond: function (app) { OX.Dialogs.manageCond(app); },
    // view
    freezePanes: function (app) {
      const sh = app.sheet;
      if (sh.freezeRows || sh.freezeCols) { Ops.freeze(app.wb, sh, 0, 0); return; }
      const a = app.sel.active;
      const fr = app.grid.firstVisibleRow(), fc = app.grid.firstVisibleCol();
      app.grid.scrollY = 0; app.grid.scroller.scrollLeft = 0;
      void fr; void fc;
      Ops.freeze(app.wb, sh, a.r, a.c);
    },
    freezeTopRow: function (app) { app.grid.scrollY = 0; Ops.freeze(app.wb, app.sheet, 1, 0); },
    freezeFirstCol: function (app) { app.grid.scroller.scrollLeft = 0; Ops.freeze(app.wb, app.sheet, 0, 1); },
    unfreeze: function (app) { Ops.freeze(app.wb, app.sheet, 0, 0); },
    gridlines: function (app) { app.wb.tx('Gridlines', function () { app.wb.setProp(app.sheet, 'showGrid', app.sheet.showGrid === false); }); },
    headings: function (app) { app.grid.showHeaders = !app.grid.showHeaders; app.grid.axisKey = null; app.grid.updateSpacer(); app.grid.requestRender(); OX.Ribbon.refresh(app); },
    formulaBar: function (app) { document.body.classList.toggle('no-formula-bar'); app.grid.resize(); OX.Ribbon.refresh(app); },
    zoomIn: function (app) { app.zoomBy(0.1); },
    zoomOut: function (app) { app.zoomBy(-0.1); },
    zoom100: function (app) { app.setZoom(1); },
    zoomSelection: function (app) {
      const r = app.range, g = app.grid;
      const w = g.colX(Math.min(r.c2, OX.MAX_COLS - 1) + 1) - g.colX(r.c1), h = g.rowY(Math.min(r.r2, OX.MAX_ROWS - 1) + 1) - g.rowY(r.r1);
      const z = (app.sheet.zoom || 1) * Math.min((g.cssW - g.rowHeaderW - 30) / w, (g.cssH - g.headerH - 30) / h);
      app.setZoom(Math.max(0.1, Math.min(4, Math.floor(z * 10) / 10)));
      g.scrollTo(r.r1, r.c1);
    },
    accent: function (app, color) {
      OX.Settings.set('accent', color || '#217346');
      app.applyTheme(); app.grid.requestRender();
    },
    theme: function (app, mode) { try { localStorage.setItem('opensheet.theme', mode); } catch (e) { /* ignore */ } app.applyTheme(); app.grid.requestRender(); },
    // help
    shortcuts: function (app) { OX.Dialogs.shortcuts(app); },
    about: function (app) { OX.Dialogs.about(app); }
  };
  function countValues(sheet, r) {
    let n = 0;
    for (let i = r.r1; i <= r.r2 && n < 2; i++) for (let j = r.c1; j <= r.c2 && n < 2; j++) if (sheet.getValue(i, j) !== null) n++;
    return n;
  }

  OX.Commands = {
    list: C,
    run: function (app, id, arg) {
      if (OX.BigUI && OX.BigUI.route(app, id, arg)) return;   // data tables (large-data mode) handle their own commands
      const reg = OX.CommandRegistry && OX.CommandRegistry.get(id);
      const fn = (reg && reg.run) || C[id];
      if (reg && reg.enabled && !reg.enabled(app)) return;
      if (!fn) { console.warn('Unknown command', id); return; }
      // other commands finish the entry first; `whileEditing` ones work on the formula being typed (keymap.ts)
      if (app.editor && app.editor.active && !(reg && reg.whileEditing) && ['insertFn', 'bold', 'italic', 'underline'].indexOf(id) < 0) {
        if (id === 'insertFunction') { /* allowed while editing */ }
        else if (!app.editor.commit()) return;
      }
      try { return fn(app, arg); }
      catch (e) { console.error(e); app.alert(e.message || String(e)); }
      finally { if (!(app.editor && app.editor.active) && !document.querySelector('.dialog-backdrop') && !document.querySelector('.menu')) app.focusGrid(); }
    }
  };
})(globalThis.OX = globalThis.OX || {});
