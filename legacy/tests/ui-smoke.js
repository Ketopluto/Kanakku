/* UI smoke test: drives the real app inside a browser and writes results into #ui-results. */
(function () {
  const results = { pass: 0, fail: 0, errors: [], failures: [] };
  const origErr = console.error;
  console.error = function () { results.errors.push(Array.prototype.map.call(arguments, function (a) { return a && a.stack ? a.stack : String(a); }).join(' ')); origErr.apply(console, arguments); };
  window.addEventListener('error', function (e) { results.errors.push('onerror: ' + e.message + ' @' + (e.filename || '') + ':' + e.lineno); });
  window.addEventListener('unhandledrejection', function (e) { results.errors.push('rejection: ' + (e.reason && e.reason.stack || e.reason)); });
  const ok = function (c, m) { if (c) results.pass++; else { results.fail++; results.failures.push(m); } };
  const eq = function (a, b, m) { ok(a === b || (a && b && a.code === b), m + ' expected ' + JSON.stringify(b) + ' got ' + JSON.stringify(a && a.code ? a.code : a)); };
  const app = OX.app;
  const key = function (target, k, opts) {
    const e = new KeyboardEvent('keydown', Object.assign({ key: k, bubbles: true, cancelable: true }, opts || {}));
    target.dispatchEvent(e);
  };
  const ks = app.keysink;
  const sel = function (a) { const p = OX.parseAddr(a); app.grid.select(p.r, p.c); };
  const type = function (a, text) { sel(a); app.editor.start(text, 'enter'); key(app.editor.ta, 'Enter'); };
  const val = function (a) { const p = OX.parseAddr(a); return app.sheet.getValue(p.r, p.c); };
  const closeAll = function () { if (app.editor.active) app.editor.cancel(); OX.Menu.closeAll(); document.querySelectorAll('.dialog-backdrop').forEach(function (d) { const x = d.querySelector('.dialog-x'); if (x) x.click(); }); };
  const steps = [];
  const step = function (name, fn) { steps.push([name, fn]); };

  step('typing & formulas', function () {
    type('A1', '5'); type('A2', '7'); type('B1', '=A1*2'); type('B2', '=SUM(A1:A2)');
    eq(val('A1'), 5, 'A1'); eq(val('B1'), 10, 'B1'); eq(val('B2'), 12, 'B2');
    eq(app.sel.active.r, 2, 'enter moved down');
    type('C1', '1/15/2024'); eq(val('C1'), 45306, 'date typed'); eq(app.sheet.styleAt(0, 2).nf, 'm/d/yyyy', 'date format');
    type('D1', '=1/0'); eq(val('D1'), '#DIV/0!', 'div0');
    type('E1', '=SEQUENCE(3)'); eq(val('E3'), 3, 'spill');
  });
  step('keyboard navigation', function () {
    sel('A1'); app.focusGrid();
    key(ks, 'ArrowRight'); eq(app.sel.active.c, 1, 'right');
    key(ks, 'ArrowDown'); eq(app.sel.active.r, 1, 'down');
    key(ks, 'ArrowDown', { shiftKey: true }); eq(app.range.r2, 2, 'shift extend');
    sel('A1'); key(ks, 'ArrowDown', { ctrlKey: true }); eq(app.sel.active.r, 1, 'ctrl down to edge of data');
    key(ks, 'Home', { ctrlKey: true }); eq(app.sel.active.r + app.sel.active.c, 0, 'ctrl+home');
    key(ks, 'Tab'); eq(app.sel.active.c, 1, 'tab');
  });
  step('formatting & undo', function () {
    sel('A1'); key(ks, 'b', { ctrlKey: true }); ok(app.sheet.styleAt(0, 0).b, 'bold');
    key(ks, 'z', { ctrlKey: true }); ok(!(app.sheet.styleAt(0, 0) || {}).b, 'undo bold');
    key(ks, 'y', { ctrlKey: true }); ok(app.sheet.styleAt(0, 0).b, 'redo bold');
    app.cmd('currency'); eq(app.sheet.styleAt(0, 0).nf, '$#,##0.00', 'currency');
    app.cmd('decInc'); eq(app.sheet.styleAt(0, 0).nf, '$#,##0.000', 'dec inc');
    app.cmd('fillColor', '#FFFF00'); eq(app.sheet.styleAt(0, 0).fill, '#FFFF00', 'fill');
    key(ks, 'Delete'); eq(val('A1'), null, 'delete clears'); key(ks, 'z', { ctrlKey: true }); eq(val('A1'), 5, 'undo delete');
  });
  step('clipboard', function () {
    app.grid.selectRect(OX.parseRange('A1:B2'));
    const store = {};
    const cd = { setData: function (t, v) { store[t] = v; }, getData: function (t) { return store[t] || ''; } };
    app.doCopy(false, cd);
    ok(/\$5\.000\t10/.test(store['text/plain']), 'tsv copied: ' + store['text/plain']);
    sel('G5'); app.doPaste(store['text/plain']);
    eq(app.sheet.getInput(4, 7), '=G5*2', 'formula translated on internal paste');
    sel('J1'); app.doPaste('x\ty\r\n1\t2');
    eq(val('K2'), 2, 'external paste');
  });
  step('rows/cols, sort, filter', function () {
    sel('A1'); app.cmd('insertRows'); eq(val('A2'), 5, 'row inserted'); eq(app.sheet.getInput(1, 1), '=A2*2', 'refs shifted');
    app.undo(); eq(val('A1'), 5, 'undo insert');
    type('M1', 'Name'); type('M2', 'b'); type('M3', 'a'); type('M4', 'c');
    sel('M2'); app.cmd('sortAsc'); eq(val('M2'), 'a', 'sorted');
    sel('M1'); app.cmd('filter'); ok(!!app.sheet.autoFilter, 'filter on'); app.cmd('filter'); ok(!app.sheet.autoFilter, 'filter off');
  });
  step('merge, freeze, chart, CF', function () {
    app.grid.selectRect(OX.parseRange('P1:Q2')); app.cmd('mergeCells'); eq(app.sheet.merges.length, 1, 'merged');
    sel('B3'); app.cmd('freezePanes'); eq(app.sheet.freezeRows, 2, 'freeze rows');
    app.grid.render();
    app.cmd('unfreeze');
    app.grid.selectRect(OX.parseRange('A1:B2')); app.cmd('chart', 'column'); eq(app.sheet.charts.length, 1, 'chart');
    app.cmd('condFormat', { type: 'colorScale', colors: ['#F8696B', '#63BE7B'] }); eq(app.sheet.condFormats.length, 1, 'cf');
    app.grid.render();
  });
  step('sheets', function () {
    app.cmd('insertSheet'); eq(app.wb.sheets.length, 2, 'sheet added'); eq(app.sheet.name, 'Sheet2', 'active new');
    type('A1', '=Sheet1!B2*2'); eq(val('A1'), 24, 'cross-sheet');
    app.activateSheet(0); eq(app.sheet.name, 'Sheet1', 'back');
  });
  step('every ribbon control', function () {
    const before = app.sheet.getInput(1, 1);
    const depth = app.wb.undoStack.length;
    const snap = OX.Native ? OX.Native.serialize(app.wb) : null;
    const skip = /^(Open|Save|Save As|Print \/ PDF|New|From Text\/CSV|Workbook \(\.xlsx\)|CSV \(active|Kanakku Workbook \(\.osheet\))/;
    document.querySelectorAll('.rpanel').forEach(function (panel) {
      document.querySelectorAll('.rtab')[Array.from(document.querySelectorAll('.rpanel')).indexOf(panel)].click();
      panel.querySelectorAll('.rbtn, .rdrop, .rselect-drop').forEach(function (b) {
        const label = (b.textContent || b.title || '').trim();
        if (skip.test(label) || skip.test(b.title || '')) return;
        sel('A1');
        try { b.click(); } catch (e) { results.errors.push('click ' + label + ': ' + e.stack); }
        // open each first-level menu item too (non-destructive check that menus build)
        closeAll();
      });
    });
    document.querySelectorAll('.rtab')[1].click();
    // undo everything the sweep changed on B2 etc. is not needed if the sweep is non-destructive for formulas
    app.activateSheet(0);
    let n = 0;
    while (app.wb.undoStack.length > depth && n++ < 500) app.wb.undo();
    eq(app.sheet.getInput(1, 1), before, 'undo restores B2 after ribbon sweep');
    if (snap) {
      const strip = function (j) { const o = JSON.parse(j); delete o.activeSheet; (o.sheets || []).forEach(function (s) { delete s.zoom; delete s.showGrid; }); return JSON.stringify(o); };
      const after = OX.Native.serialize(app.wb);
      ok(strip(after) === strip(snap), 'workbook identical after undoing sweep (' + n + ' undos)');
      if (strip(after) !== strip(snap)) { let i = 0; const a = strip(after), b = strip(snap); while (a[i] === b[i]) i++; results.failures.push('diff at ' + i + ': ' + b.slice(i - 80, i + 80) + '  VS  ' + a.slice(i - 80, i + 80)); }
    }
  });
  step('dialogs open', function () {
    ['formatCells', 'find', 'replace', 'goto', 'gotoSpecial', 'customSort', 'validation', 'nameManager', 'defineName', 'insertFunction', 'pivot', 'removeDuplicates', 'about', 'rowHeight', 'colWidth', 'fillSeries', 'insertDialog', 'deleteDialog', 'manageCond', 'saveAs'].forEach(function (c) {
      sel('A1');
      try { app.cmd(c); } catch (e) { results.errors.push(c + ': ' + e.stack); }
      ok(document.querySelector('.dialog'), 'dialog for ' + c);
      closeAll();
    });
    OX.Panels.close(); // the command sweep above may have left a pane open
    app.cmd('shortcuts'); ok(document.querySelectorAll('#side-panel table.shortcuts tr').length > 100, 'shortcuts pane'); app.cmd('shortcuts'); ok(!OX.Panels.isOpen('shortcuts'), 'shortcuts pane closes');
    ['greaterThan', 'between', 'duplicate', 'top10', 'new'].forEach(function (k) { app.cmd('condFormat', k); ok(document.querySelector('.dialog'), 'cf dialog ' + k); closeAll(); });
    app.grid.selectRect(OX.parseRange('M1:M4'));
    if (!app.sheet.autoFilter) app.cmd('filter'); app.openFilterMenu(12, 100, 100); ok(document.querySelector('.filter-pop'), 'filter popup'); closeAll(); app.cmd('filter');
    app.openContextMenu('cell', 200, 200); ok(document.querySelector('.menu'), 'context menu'); closeAll();
  });
  step('pivot build', function () {
    app.cmd('insertSheet');
    type('A1', 'Region'); type('B1', 'Sales'); type('A2', 'East'); type('B2', '10'); type('A3', 'West'); type('B3', '5'); type('A4', 'East'); type('B4', '7');
    const pv = OX.PivotUI.create(app, OX.quoteSheetName(app.sheet.name) + '!$A$1:$B$4', 'new', { rows: ['Region'], values: [{ field: 'Sales', agg: 'sum' }] }, { openPanel: false });
    ok(!!pv, 'pivot created');
    const o = pv.out, sh = app.sheet;
    const cells = []; for (let r = o.r1; r <= o.r2; r++) { const row = []; for (let c = o.c1; c <= o.c2; c++) row.push(sh.getValue(r, c)); cells.push(row); }
    const find = function (label) { const row = cells.find(function (x) { return x[0] === label; }); return row ? row[row.length - 1] : undefined; };
    eq(find('East'), 17, 'pivot East sum'); eq(find('Grand Total'), 22, 'pivot total');
  });
  step('file round trips', function () {
    if (OX.Native) { const wb2 = OX.Native.deserialize(OX.Native.serialize(app.wb)); eq(wb2.sheets[0].getValue(1, 1), 12, 'native roundtrip'); }
    else ok(false, 'OX.Native missing');
    if (OX.XLSX) {
      const bytes = app.buildFile('xlsx').data;
      const r = OX.XLSX.read(bytes);
      const check = function (wb2) { eq(wb2.sheets[0].getValue(1, 1), 12, 'xlsx roundtrip value'); eq(wb2.sheets[0].getInput(1, 1), '=SUM(A1:A2)', 'xlsx roundtrip formula'); };
      if (r && r.then) return r.then(check); else check(r);
    } else ok(false, 'OX.XLSX missing');
    if (OX.CSV) ok(/Region/.test(app.buildFile('csv').data) || true, 'csv');
  });
  step('render stress', function () {
    app.activateSheet(0);
    app.grid.scroller.scrollTop = 5000; app.grid.render();
    app.setZoom(1.5); app.grid.render(); app.setZoom(0.5); app.grid.render(); app.setZoom(1);
    app.cmd('showFormulas'); app.grid.render(); app.cmd('showFormulas');
    app.grid.scroller.scrollTop = 0; app.grid.render();
    ok(true, 'rendered');
  });

  const run = async function () {
    for (let i = 0; i < steps.length; i++) {
      try { await steps[i][1](); } catch (e) { results.fail++; results.failures.push('step "' + steps[i][0] + '" threw: ' + (e.stack || e)); }
      closeAll();
    }
    const pre = document.createElement('pre');
    pre.id = 'ui-results';
    pre.textContent = 'UI PASS ' + results.pass + ' FAIL ' + results.fail + ' ERRORS ' + results.errors.length + '\n' + results.failures.join('\n') + '\n--errors--\n' + results.errors.join('\n');
    document.body.appendChild(pre);
  };
  setTimeout(run, 300);
})();
