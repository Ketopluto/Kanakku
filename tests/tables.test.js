/* Excel tables: structured references, table model operations, filters, styles, xlsx round trip. */
(function () {
  const F = OX.Formula, TB = OX.Tables, Ops = OX.Ops;
  function sales() {
    // A1:C5  Region | Qty | Price
    return T.wb({ A1: 'Region', B1: 'Qty', C1: 'Price', A2: 'East', B2: '2', C2: '10', A3: 'West', B3: '3', C3: '20', A4: 'East', B4: '5', C4: '1', A5: 'North', B5: '1', C5: '100' });
  }
  function mk(wb, rect, hasHeaders) { return TB.create(wb, wb.sheets[0], rect || { r1: 0, c1: 0, r2: 4, c2: 2 }, { hasHeaders: hasHeaders !== false }); }
  function put(wb, a, text) { const p = OX.parseAddr(a); return wb.tx('Typing', function () { return wb.setInput(wb.sheets[0], p.r, p.c, text); }); }
  function typed(wb, a, text) { put(wb, a, text); const p = OX.parseAddr(a); return TB.afterTyping(wb, wb.sheets[0], p.r, p.c); }
  function inp(wb, a) { const p = OX.parseAddr(a); return wb.sheets[0].getInput(p.r, p.c); }

  T.suite('structured refs: parse & serialize', function () {
    const rt = function (src, out) { T.eq('=' + F.toString(F.parse(src)), out || src, src); };
    rt('=Table1[Qty]');
    rt('=Table1[[Sales Amount]]', '=Table1[Sales Amount]');
    rt('=Table1[Sales Amount]');
    rt('=Table1[[#Headers],[Qty]]');
    rt('=Table1[#All]');
    rt('=Table1[#Totals]');
    rt('=Table1[[#Headers],[#Data],[Qty]]');
    rt('=Table1[[Qty]:[Price]]');
    rt('=[@Qty]*[@Price]');
    rt('=[@[Unit Price]]*2');
    rt('=Table1[@[Qty]:[Price]]');
    rt('=SUM(Table1[[#This Row],[Qty]:[Price]])', '=SUM(Table1[@[Qty]:[Price]])');
    rt('=Table1[[#This Row],[Qty]]', '=Table1[@Qty]');
    rt("=T[[Col'#1]]");
    rt("=T[[a'[b']]]");
    rt('=Table1[]');
    rt('=Table1[@]');
    rt('=SUBTOTAL(109,[Qty])');
    rt('=COUNTA(Table1[[#Data],[#Totals],[Qty]])');
    // file form never uses '@'
    const n = F.parse('=[@Qty]');
    T.eq(F.srefToString(Object.assign({}, n, { table: 'Table1' }), true), 'Table1[[#This Row],[Qty]]');
    T.eq(F.srefToString(F.parse('=Table1[[Unit Price]]'), true), 'Table1[Unit Price]');
    T.eq(F.srefToString(F.parse('=Table1[[a,b]]'), true), 'Table1[[a,b]]');
    let bad = 0;
    ['=Table1[[#Headers],[#Totals]]', '=Table1[Qty', '=[1]Sheet1!A1', '=Table1[#Bogus]'].forEach(function (s) { try { F.parse(s); } catch (e) { bad++; } });
    T.eq(bad, 4, 'invalid structured refs rejected');
    // A1 refs and names are unaffected
    rt('=A1+B2');
    T.eq(F.parse('=Table1').t, 'name');
  });

  T.suite('tables: create', function () {
    const wb = sales(), sh = wb.sheets[0];
    const t = mk(wb);
    T.eq(t.name, 'Table1');
    T.eq(t.columns.map(function (c) { return c.name; }).join(','), 'Region,Qty,Price');
    T.eq(TB.at(sh, 2, 1).name, 'Table1');
    T.ok(!TB.at(sh, 5, 0), 'outside');
    T.eq(TB.uniqueName(wb), 'Table2');
    T.ok(TB.guessHeaders(sh, { r1: 0, c1: 0, r2: 4, c2: 2 }), 'header guess');
    // overlap rejected
    let err = null; try { TB.create(wb, sh, { r1: 3, c1: 2, r2: 6, c2: 4 }, { hasHeaders: true }); } catch (e) { err = e; }
    T.ok(err && /overlap/.test(err.message), 'no overlap');
    // undo removes table
    wb.undo();
    T.eq(sh.tables.length, 0, 'undo create');
    wb.redo();
    T.eq(sh.tables.length, 1, 'redo create');
    // no headers: data moves down, headers Column1..
    const wb2 = T.wb({ A1: '1', B1: '2', A2: '3', B2: '4' });
    const t2 = TB.create(wb2, wb2.sheets[0], { r1: 0, c1: 0, r2: 1, c2: 1 }, { hasHeaders: false });
    T.eq(T.val(wb2, 'A1'), 'Column1'); T.eq(T.val(wb2, 'B1'), 'Column2'); T.eq(T.val(wb2, 'A2'), 1); T.eq(T.val(wb2, 'B3'), 4);
    T.eq(t2.ref.r2, 2);
    wb2.undo();
    T.eq(T.val(wb2, 'A1'), 1, 'undo no-header create'); T.eq(T.val(wb2, 'B2'), 4);
    T.ok(!TB.guessHeaders(wb2.sheets[0], { r1: 0, c1: 0, r2: 1, c2: 1 }), 'numbers are not headers');
    // duplicate / blank / numeric headers
    const wb3 = T.wb({ A1: 'x', B1: 'X', D1: '2024', A2: '1', B2: '2', C2: '3', D2: '4' });
    const t3 = TB.create(wb3, wb3.sheets[0], { r1: 0, c1: 0, r2: 1, c2: 3 }, { hasHeaders: true });
    T.eq(t3.columns.map(function (c) { return c.name; }).join(','), 'x,X2,Column1,2024');
    T.eq(T.val(wb3, 'D1'), '2024', 'numeric header becomes text');
  });

  T.suite('structured refs: evaluation', function () {
    const wb = sales(), sh = wb.sheets[0];
    mk(wb);
    wb.tx('t', function () {
      wb.setInput(sh, 0, 5, '=SUM(Table1[Qty])');
      wb.setInput(sh, 1, 5, '=ROWS(Table1)');
      wb.setInput(sh, 2, 5, '=COUNTA(Table1[#All])');
      wb.setInput(sh, 3, 5, '=Table1[[#Headers],[Price]]');
      wb.setInput(sh, 4, 5, '=SUMPRODUCT(Table1[Qty],Table1[Price])');
      wb.setInput(sh, 5, 5, '=COLUMNS(Table1[[Qty]:[Price]])');
      wb.setInput(sh, 6, 5, '=Table1[#Totals]');
      wb.setInput(sh, 7, 5, '=Table1[Nope]');
      wb.setInput(sh, 8, 5, '=SUM(Table1[[#Headers],[#Data],[Qty]])');
      wb.setInput(sh, 9, 5, '=Nope[Qty]');
      wb.setInput(sh, 2, 3, '=[@Qty]*[@Price]');  // D3 (outside table, same row): intersection works
      wb.setInput(sh, 10, 5, '=Table1[@Qty]');      // F11: row outside the table
    });
    T.eq(T.val(wb, 'F1'), 11); T.eq(T.val(wb, 'F2'), 4); T.eq(T.val(wb, 'F3'), 15); T.eq(T.val(wb, 'F4'), 'Price');
    T.eq(T.val(wb, 'F5'), 2 * 10 + 3 * 20 + 5 * 1 + 100); T.eq(T.val(wb, 'F6'), 2);
    T.eq(T.val(wb, 'F7'), '#REF!'); T.eq(T.val(wb, 'F8'), '#REF!'); T.eq(T.val(wb, 'F9'), 11); T.eq(T.val(wb, 'F10'), '#REF!');
    T.eq(T.val(wb, 'D3'), '#REF!', 'unqualified ref outside a table');
    T.eq(T.val(wb, 'F11'), '#VALUE!', 'this row outside table');
    // incremental: editing a table cell updates dependents
    put(wb, 'B3', '30');
    T.eq(T.val(wb, 'F1'), 38, 'incremental via structured ref');
  });

  T.suite('tables: calculated columns', function () {
    const wb = sales(), sh = wb.sheets[0];
    mk(wb, { r1: 0, c1: 0, r2: 4, c2: 3 });   // D is an empty column -> header Column1
    T.eq(T.val(wb, 'D1'), 'Column1');
    const res = typed(wb, 'D2', '=[@Qty]*[@Price]');
    T.ok(res.calc, 'calculated column created');
    T.eq(T.val(wb, 'D2'), 20); T.eq(T.val(wb, 'D3'), 60); T.eq(T.val(wb, 'D5'), 100);
    T.eq(inp(wb, 'D4'), '=[@Qty]*[@Price]');
    T.eq(TB.at(sh, 1, 3).columns[3].calcFormula, '=[@Qty]*[@Price]');
    // precise dependency tracking for [@...]
    put(wb, 'B4', '7');
    T.eq(T.val(wb, 'D4'), 7, 'this-row dependency');
    T.eq(T.val(wb, 'D3'), 60);
    // undo removes the fill but keeps the typed formula
    wb.undo(); wb.undo();
    T.eq(inp(wb, 'D3'), '', 'undo calculated column');
    T.eq(inp(wb, 'D2'), '=[@Qty]*[@Price]', 'typed formula kept');
    wb.redo();
    T.eq(T.val(wb, 'D3'), 60, 'redo calc column');
    // relative A1 refs translate per row
    const wb2 = sales();
    mk(wb2, { r1: 0, c1: 0, r2: 4, c2: 3 });
    typed(wb2, 'D2', '=B2+C2');
    T.eq(inp(wb2, 'D5'), '=B5+C5'); T.eq(T.val(wb2, 'D5'), 101);
    // a column with existing values doesn't become calculated
    const wb3 = sales();
    mk(wb3);
    T.ok(!typed(wb3, 'C2', '=B2*3').calc, 'no fill over data');
    T.eq(T.val(wb3, 'C3'), 20);
  });

  T.suite('tables: auto-expansion', function () {
    const wb = sales(), sh = wb.sheets[0];
    mk(wb, { r1: 0, c1: 0, r2: 4, c2: 3 });
    typed(wb, 'D2', '=[@Qty]*[@Price]');
    wb.tx('t', function () { wb.setInput(sh, 0, 6, '=SUM(Table1[Qty])'); });
    const r = typed(wb, 'A6', 'South');
    T.ok(r.expanded, 'expanded down');
    const t = TB.at(sh, 5, 0);
    T.eq(t && t.ref.r2, 5);
    T.eq(inp(wb, 'D6'), '=[@Qty]*[@Price]', 'new row inherits calculated column');
    put(wb, 'B6', '4'); put(wb, 'C6', '5');
    T.eq(T.val(wb, 'D6'), 20); T.eq(T.val(wb, 'G1'), 15, 'SUM follows expansion');
    // undo order: values, then expansion, then the typed text
    wb.undo(); wb.undo();
    T.eq(T.val(wb, 'G1'), 11);
    wb.undo();
    T.eq(TB.at(sh, 0, 0).ref.r2, 4, 'undo expansion only');
    T.eq(T.val(wb, 'A6'), 'South', 'typed value kept');
    T.eq(inp(wb, 'D6'), '');
    wb.redo();
    T.eq(TB.at(sh, 0, 0).ref.r2, 5, 'redo expansion');
    put(wb, 'B6', '9');
    T.eq(T.val(wb, 'G1'), 20, 'deps refreshed after redo (names version)');
    // expand right: typing a header next to the table adds a column
    const r2 = typed(wb, 'E1', 'Note');
    T.ok(r2.expanded, 'expanded right');
    const t2 = TB.at(sh, 0, 4);
    T.eq(t2.columns[4].name, 'Note'); T.eq(t2.ref.c2, 4);
    // typing in a data row right of the table names the column ColumnN
    typed(wb, 'F3', 'x');
    T.eq(TB.at(sh, 0, 5).columns[5].name, 'Column2');
    T.eq(T.val(wb, 'F1'), 'Column2');
    // not adjacent: no expansion
    T.ok(!typed(wb, 'A9', 'far').expanded, 'gap row');
  });

  T.suite('tables: header edits rename columns', function () {
    const wb = sales(), sh = wb.sheets[0];
    mk(wb, { r1: 0, c1: 0, r2: 4, c2: 3 });
    typed(wb, 'D2', '=[@Qty]*[@Price]');
    wb.tx('t', function () { wb.setInput(sh, 0, 6, '=SUM(Table1[Qty])'); wb.setInput(sh, 1, 6, '=Table1[[#Headers],[Qty]]'); });
    put(wb, 'B1', 'Units');
    T.eq(inp(wb, 'G1'), '=SUM(Table1[Units])', 'qualified ref renamed');
    T.eq(inp(wb, 'D3'), '=[@Units]*[@Price]', 'unqualified ref renamed');
    T.eq(TB.at(sh, 0, 0).columns[3].calcFormula, '=[@Units]*[@Price]');
    T.eq(T.val(wb, 'G1'), 11); T.eq(T.val(wb, 'G2'), 'Units');
    wb.undo();
    T.eq(inp(wb, 'G1'), '=SUM(Table1[Qty])', 'undo rename (one step)');
    T.eq(T.val(wb, 'B1'), 'Qty');
    // clearing a header -> ColumnN ; duplicate -> suffix
    put(wb, 'B1', '');
    T.eq(T.val(wb, 'B1'), 'Column2');
    put(wb, 'C1', 'region');
    T.eq(T.val(wb, 'C1'), 'region2');
    // rename table
    TB.rename(wb, sh, TB.at(sh, 0, 0), 'Sales');
    T.eq(inp(wb, 'G1'), '=SUM(Sales[Column2])');
    let err = null; try { TB.rename(wb, sh, TB.at(sh, 0, 0), 'A1'); } catch (e) { err = e; }
    T.ok(!!err, 'cell-like names rejected');
    wb.undo();
    T.eq(inp(wb, 'G1'), '=SUM(Table1[Column2])', 'undo table rename');
  });

  T.suite('tables: totals row', function () {
    const wb = sales(), sh = wb.sheets[0];
    let t = mk(wb);
    t = TB.setTotalsRow(wb, sh, t, true);
    T.eq(t.ref.r2, 5); T.eq(T.val(wb, 'A6'), 'Total'); T.eq(inp(wb, 'C6'), '=SUBTOTAL(109,[Price])'); T.eq(T.val(wb, 'C6'), 131);
    TB.setTotalsFn(wb, sh, TB.at(sh, 0, 0), 1, 'average');
    T.eq(inp(wb, 'B6'), '=SUBTOTAL(101,[Qty])'); T.eq(T.val(wb, 'B6'), 2.75);
    TB.setTotalsFn(wb, sh, TB.at(sh, 0, 0), 1, 'countNums'); T.eq(T.val(wb, 'B6'), 4);
    TB.setTotalsFn(wb, sh, TB.at(sh, 0, 0), 1, 'max'); T.eq(T.val(wb, 'B6'), 5);
    TB.setTotalsFn(wb, sh, TB.at(sh, 0, 0), 1, 'stdDev'); T.eq(T.val(wb, 'B6'), Math.sqrt(((2 - 2.75) ** 2 + (3 - 2.75) ** 2 + (5 - 2.75) ** 2 + (1 - 2.75) ** 2) / 3), '', 1e-12);
    TB.setTotalsFn(wb, sh, TB.at(sh, 0, 0), 1, 'none'); T.eq(inp(wb, 'B6'), '');
    T.eq(TB.at(sh, 0, 0).columns[1].totalsFn, null);
    // [#Totals] resolves; [Qty] excludes the totals row
    wb.tx('t', function () { wb.setInput(sh, 0, 6, '=Table1[[#Totals],[Price]]'); wb.setInput(sh, 1, 6, '=ROWS(Table1[Qty])'); });
    T.eq(T.val(wb, 'G1'), 131); T.eq(T.val(wb, 'G2'), 4);
    // totals ignore filtered rows (SUBTOTAL 109)
    TB.setFilter(wb, sh, TB.at(sh, 0, 0), 0, { values: ['East'] });
    T.eq(T.val(wb, 'C6'), 11, 'subtotal skips filtered rows');
    T.ok(!sh.isRowHidden(5), 'totals row never filtered');
    // the typed-below row doesn't auto-expand when a totals row exists
    T.ok(!typed(wb, 'A7', 'x').expanded);
    // off: row cleared; on again remembers
    TB.setTotalsRow(wb, sh, TB.at(sh, 0, 0), false);
    T.eq(TB.at(sh, 0, 0).ref.r2, 4); T.eq(inp(wb, 'C6'), '');
    wb.undo();
    T.eq(inp(wb, 'C6'), '=SUBTOTAL(109,[Price])', 'undo totals off');
    // totals row on with data below: content moves down
    const wb2 = sales(); const sh2 = wb2.sheets[0];
    put(wb2, 'B6', 'below');
    TB.setTotalsRow(wb2, sh2, mk(wb2), true);
    T.eq(T.val(wb2, 'B7'), 'below', 'content below moved down');
  });

  T.suite('tables: filters & sort', function () {
    const wb = sales(), sh = wb.sheets[0];
    const t = mk(wb);
    // a second, independent table
    wb.tx('t', function () { [['K', 'V'], ['a', 1], ['b', 2], ['c', 3]].forEach(function (row, i) { row.forEach(function (v, j) { wb.setInput(sh, i, 5 + j, String(v)); }); }); });
    const t2 = TB.create(wb, sh, { r1: 0, c1: 5, r2: 3, c2: 6 }, { hasHeaders: true });
    T.eq(t2.name, 'Table2');
    TB.setFilter(wb, sh, t, 0, { values: ['East'] });
    T.ok(sh.isRowHidden(2) && sh.isRowHidden(4) && !sh.isRowHidden(1) && !sh.isRowHidden(3), 'values filter');
    TB.setFilter(wb, sh, TB.at(sh, 0, 5), 1, { cond: { op: 'ge', v: '3' } });
    T.ok(sh.isRowHidden(1) && sh.isRowHidden(2) && sh.isRowHidden(3) === false && sh.isRowHidden(4), 'filters combine across tables');
    Ops.applyFilter(wb, sh);
    T.ok(sh.isRowHidden(1), 'reapply keeps table filters');
    TB.clearFilters(wb, sh, TB.at(sh, 0, 0));
    TB.clearFilters(wb, sh, TB.at(sh, 0, 5));
    T.eq(sh.filterHidden.size, 0, 'cleared');
    // number filters with and/or
    TB.setFilter(wb, sh, TB.at(sh, 0, 0), 1, { cond: { op: 'lt', v: '2' }, cond2: { op: 'gt', v: '4' }, join: 'or' });
    T.ok(!sh.isRowHidden(3) && !sh.isRowHidden(4) && sh.isRowHidden(1) && sh.isRowHidden(2), 'or');
    TB.setFilter(wb, sh, TB.at(sh, 0, 0), 1, { top: { n: 2 } });
    T.ok(!sh.isRowHidden(2) && !sh.isRowHidden(3) && sh.isRowHidden(1) && sh.isRowHidden(4), 'top 2');
    TB.setFilter(wb, sh, TB.at(sh, 0, 0), 1, { dyn: 'aboveAverage' });
    T.ok(!sh.isRowHidden(3) && sh.isRowHidden(1), 'above average');
    TB.setFilter(wb, sh, TB.at(sh, 0, 0), 1, null);
    // text filters with wildcards
    TB.setFilter(wb, sh, TB.at(sh, 0, 0), 0, { cond: { op: 'eq', v: '?est' } });
    T.ok(sh.isRowHidden(1) && !sh.isRowHidden(2), 'wildcard ? ');
    TB.setFilter(wb, sh, TB.at(sh, 0, 0), 0, { cond: { op: 'begins', v: 'no' } });
    T.ok(!sh.isRowHidden(4) && sh.isRowHidden(1), 'begins with');
    wb.undo();
    T.ok(sh.isRowHidden(1) && !sh.isRowHidden(2), 'undo filter');
    TB.clearFilters(wb, sh, TB.at(sh, 0, 0));
    // sort the data body only
    TB.sort(wb, sh, TB.at(sh, 0, 0), [{ col: 1, asc: false }]);
    T.eq(T.val(wb, 'A1'), 'Region'); T.eq(T.val(wb, 'B2'), 5); T.eq(T.val(wb, 'B5'), 1);
    T.eq(T.val(wb, 'G2'), 1, 'other table untouched');
    // sort by fill color
    Ops.applyStyle(wb, sh, { r1: 3, c1: 0, r2: 3, c2: 0 }, { fill: '#FFC7CE' });
    TB.sort(wb, sh, TB.at(sh, 0, 0), [{ col: 0, asc: true, by: 'fill', color: '#FFC7CE' }]);
    T.eq(Ops.cellColor(sh, 1, 0, 'fill'), '#FFC7CE', 'colored row first');
  });

  T.suite('tables: date filters', function () {
    const today = TB.todaySerial();
    const d = OX.serialToDate(today);
    T.ok(TB.dynTest(today, 'today', today) && TB.dynTest(today + 0.5, 'today', today), 'today');
    T.ok(TB.dynTest(today - 1, 'yesterday', today) && !TB.dynTest(today, 'yesterday', today));
    T.ok(TB.dynTest(today, 'thisMonth', today) && TB.dynTest(OX.dateToSerial(d.y, d.m, 1) - 1, 'lastMonth', today));
    T.ok(TB.dynTest(OX.dateToSerial(d.y - 1, 6, 1), 'lastYear', today) && !TB.dynTest(today, 'lastYear', today));
    T.ok(TB.dynTest(today, 'thisYear', today) && TB.dynTest(today, 'yearToDate', today) && !TB.dynTest(today + 1, 'yearToDate', today));
    T.ok(TB.dynTest(OX.dateToSerial(2020, 5, 3), 'Q2', today) && TB.dynTest(OX.dateToSerial(2020, 5, 3), 'M5', today));
    T.ok(TB.dynTest(today, 'thisWeek', today) && TB.dynTest(today, 'thisQuarter', today));
    T.ok(!TB.dynTest('x', 'today', today), 'text never matches');
    // before / after / between with typed dates
    const v = OX.dateToSerial(2024, 3, 15);
    T.ok(TB.testCond(v, '', { op: 'lt', v: '4/1/2024', date: true }), 'before');
    T.ok(!TB.testCond(v, '', { op: 'gt', v: '4/1/2024', date: true }), 'after');
    T.ok(TB.testCond(v + 0.3, '', { op: 'eq', v: '3/15/2024', date: true }), 'equals ignores time');
  });

  T.suite('tables: structural changes', function () {
    const wb = sales(), sh = wb.sheets[0];
    mk(wb, { r1: 0, c1: 0, r2: 4, c2: 3 });
    typed(wb, 'D2', '=[@Qty]*[@Price]');
    wb.tx('t', function () { wb.setInput(sh, 0, 8, '=SUM(Table1[Column1])'); wb.setInput(sh, 1, 8, '=SUM(Table1[Price])'); });
    T.eq(T.val(wb, 'I1'), 20 + 60 + 5 + 100);
    // insert sheet rows inside the table: table grows, new rows get calculated column
    Ops.insertRows(wb, sh, 2, 2);
    let t = TB.at(sh, 0, 0);
    T.eq(t.ref.r2, 6); T.eq(inp(wb, 'D3'), '=[@Qty]*[@Price]'); T.eq(inp(wb, 'D4'), '=[@Qty]*[@Price]');
    put(wb, 'B3', '2'); put(wb, 'C3', '2');
    T.eq(T.val(wb, 'D3'), 4); T.eq(T.val(wb, 'I1'), 189);
    wb.undo(); wb.undo(); wb.undo();
    T.eq(TB.at(sh, 0, 0).ref.r2, 4, 'undo insert rows'); T.eq(T.val(wb, 'I1'), 185);
    // rows inserted above move the table
    Ops.insertRows(wb, sh, 0, 1);
    T.eq(TB.at(sh, 1, 0).ref.r1, 1); T.eq(T.val(wb, 'B3'), 2); T.eq(T.val(wb, 'I2'), 185, 'refs still resolve');
    wb.undo();
    // deleting the header row (only) is refused
    let err = null; try { Ops.deleteRows(wb, sh, 0, 1); } catch (e) { err = e; }
    T.ok(err && /header/.test(err.message), 'header delete refused');
    // delete a data row
    Ops.deleteRows(wb, sh, 2, 1);
    T.eq(TB.at(sh, 0, 0).ref.r2, 3); T.eq(T.val(wb, 'I1'), 20 + 5 + 100);
    wb.undo();
    // insert a column inside: new column name, header written
    Ops.insertCols(wb, sh, 1, 1);
    t = TB.at(sh, 0, 0);
    T.eq(t.columns.length, 5); T.eq(T.val(wb, 'B1'), 'Column2'); T.eq(t.columns[2].name, 'Qty');
    T.eq(T.val(wb, 'J2'), 131, 'refs follow column insert');
    T.eq(T.val(wb, 'E3'), 60);
    wb.undo();
    T.eq(TB.at(sh, 0, 0).columns.length, 4, 'undo insert col');
    // delete a referenced column -> #REF!
    Ops.deleteCols(wb, sh, 2, 1);
    T.eq(TB.at(sh, 0, 0).columns.map(function (c) { return c.name; }).join(','), 'Region,Qty,Column1');
    T.eq(T.val(wb, 'H2'), '#REF!', 'deleted column ref');
    wb.undo();
    T.eq(T.val(wb, 'I2'), 131, 'undo delete col');
    // table rows/cols via table-only insert (cells shift within table columns)
    put(wb, 'B8', 'below');
    TB.insertRows(wb, sh, TB.at(sh, 0, 0), 3, 1);
    T.eq(TB.at(sh, 0, 0).ref.r2, 5); T.eq(inp(wb, 'D4'), '=[@Qty]*[@Price]'); T.eq(T.val(wb, 'B9'), 'below');
    wb.undo();
    T.eq(TB.at(sh, 0, 0).ref.r2, 4); T.eq(T.val(wb, 'B8'), 'below');
    TB.deleteRows(wb, sh, TB.at(sh, 0, 0), 2, 3);
    T.eq(TB.at(sh, 0, 0).ref.r2, 2); T.eq(T.val(wb, 'A3'), 'North'); T.eq(T.val(wb, 'B6'), 'below');
    wb.undo();
    TB.insertCols(wb, sh, TB.at(sh, 0, 0), 1, 1);
    T.eq(TB.at(sh, 0, 0).columns[1].name, 'Column2');
    wb.undo();
    // partial shifts that would split the table are refused
    err = null; try { Ops.shiftCells(wb, sh, { r1: 2, c1: 0, r2: 2, c2: 1 }, 'down'); } catch (e) { err = e; }
    T.ok(err && /not allowed/.test(err.message), 'partial shift refused');
    // resize
    TB.resize(wb, sh, TB.at(sh, 0, 0), { r1: 0, c1: 0, r2: 6, c2: 4 });
    t = TB.at(sh, 0, 0);
    T.eq(t.ref.r2, 6); T.eq(t.columns.length, 5); T.eq(inp(wb, 'D7'), '=[@Qty]*[@Price]');
    wb.undo();
    err = null; try { TB.resize(wb, sh, TB.at(sh, 0, 0), { r1: 1, c1: 0, r2: 4, c2: 3 }); } catch (e) { err = e; }
    T.ok(!!err, 'header row must stay');
  });

  T.suite('tables: convert to range, remove duplicates, duplicate sheet', function () {
    const wb = sales(), sh = wb.sheets[0];
    mk(wb, { r1: 0, c1: 0, r2: 4, c2: 3 });
    typed(wb, 'D2', '=[@Qty]*[@Price]');
    wb.tx('t', function () { wb.setInput(sh, 0, 6, '=SUM(Table1[Qty])'); wb.setInput(sh, 1, 6, '=SUM(Table1)'); });
    const hdrStyle = sh.displayStyle(0, 0);
    TB.convertToRange(wb, sh, TB.at(sh, 0, 0));
    T.eq(sh.tables.length, 0);
    T.eq(inp(wb, 'G1'), '=SUM($B$2:$B$5)'); T.eq(inp(wb, 'D3'), '=$B3*$C3'); T.eq(T.val(wb, 'D3'), 60);
    T.eq(sh.styleAt(0, 0).fill, hdrStyle.fill, 'style baked into cells');
    wb.undo();
    T.eq(sh.tables.length, 1); T.eq(inp(wb, 'G1'), '=SUM(Table1[Qty])', 'undo convert');
    // remove duplicates (by Region): table shrinks
    const n = TB.removeDuplicates(wb, sh, TB.at(sh, 0, 0), [0]);
    T.eq(n, 1); T.eq(TB.at(sh, 0, 0).ref.r2, 3); T.eq(T.val(wb, 'A4'), 'North'); T.eq(T.val(wb, 'G1'), 6);
    wb.undo();
    T.eq(TB.at(sh, 0, 0).ref.r2, 4);
    // copyTables renames
    const dst = wb.addSheet('Copy');
    sh.cells.forEach(function (cell, k) { dst.cells.set(k, Object.assign({}, cell, { _deps: null, val: undefined, _pass: undefined })); });
    wb.tx('dup', function () { TB.copyTables(wb, sh, dst); });
    T.eq(dst.tables[0].name, 'Table2');
    T.eq(dst.getInput(0, 6), '=SUM(Table2[Qty])');
    T.eq(dst.getValue(2, 3), 60, 'calculated column works on the copy');
    wb.undo();
    T.eq(dst.tables.length, 0, 'undo copyTables');
    wb.redo();
    T.eq(dst.tables[0].name, 'Table2'); T.eq(dst.getInput(0, 6), '=SUM(Table2[Qty])', 'redo keeps renamed refs');
    // two tables copied -> distinct sequential names
    const w2 = T.wb({ A1: 'a', A2: '1', C1: 'b', C2: '2' }), s2 = w2.sheets[0];
    TB.create(w2, s2, { r1: 0, c1: 0, r2: 1, c2: 0 }, { hasHeaders: true }); TB.create(w2, s2, { r1: 0, c1: 2, r2: 1, c2: 2 }, { hasHeaders: true });
    const d2 = w2.addSheet('D');
    w2.tx('dup', function () { TB.copyTables(w2, s2, d2); });
    T.eq(d2.tables.map(function (t) { return t.name; }).join(','), 'Table3,Table4', 'sequential names');
  });

  T.suite('tables: styles', function () {
    const wb = sales(), sh = wb.sheets[0];
    mk(wb);
    const h = sh.displayStyle(0, 1), d1 = sh.displayStyle(1, 1), d2 = sh.displayStyle(2, 1);
    T.eq(h.fill, '#4472C4'); T.eq(h.color, '#FFFFFF'); T.ok(h.b, 'header bold');
    T.ok(d1.fill && !d2.fill, 'banded rows');
    // explicit formatting wins
    Ops.applyStyle(wb, sh, { r1: 2, c1: 1, r2: 2, c2: 1 }, { fill: '#FF0000' });
    T.eq(sh.displayStyle(2, 1).fill, '#FF0000');
    T.eq(sh.displayStyle(6, 6), null, 'outside');
    // banding follows visible rows when filtered
    TB.setFilter(wb, sh, TB.at(sh, 0, 0), 0, { values: ['West', 'North'] });
    T.ok(!!sh.displayStyle(2, 0).fill && !sh.displayStyle(4, 0).fill, 'rebanded');
    TB.setOption(wb, sh, TB.at(sh, 0, 0), 'showBandedRows', false);
    T.ok(!sh.displayStyle(2, 0).fill);
    wb.undo();
    TB.GALLERY.forEach(function (name) {
      const s = TB.styleSpec(name);
      T.ok(!!s, name);
      const hp = TB.rolePatch(name, { k: 'h', top: true });
      T.ok(hp && (hp.b || hp.fill), name + ' header distinct');
      if (hp && hp.fill && hp.color) T.ok(hp.color === '#FFFFFF' || hp.color === '#000000', name + ' readable');
    });
    T.eq(TB.textOn('#FFC000'), '#000000', 'dark text on gold'); T.eq(TB.textOn('#4472C4'), '#FFFFFF');
    T.ok(TB.styleSpec('TableStyleLight21').pat === 'L3' && TB.styleSpec('TableStyleDark10').pat === 'D2', 'any built-in name renders');
    T.eq(TB.styleSpec('None'), null);
  });

  T.suite('tables: xlsx round trip', function () {
    const wb = sales(), sh = wb.sheets[0];
    mk(wb, { r1: 0, c1: 0, r2: 4, c2: 3 });
    typed(wb, 'D2', '=[@Qty]*[@Price]');
    put(wb, 'D1', 'Line Total');
    TB.setTotalsRow(wb, sh, TB.at(sh, 0, 0), true);
    TB.setOption(wb, sh, TB.at(sh, 0, 0), 'style', 'TableStyleMedium9');
    TB.setFilter(wb, sh, TB.at(sh, 0, 0), 0, { values: ['East', 'West'] });
    wb.tx('t', function () { wb.setInput(sh, 0, 6, '=SUM(Table1[Line Total])'); });
    const bytes = OX.XLSX.write(wb);
    const files = OX.Zip.read(bytes);
    const names = Object.keys(files);
    T.ok(names.indexOf('xl/tables/table1.xml') >= 0, 'table part written');
    const dec = function (n) { const b = files[n]; return typeof b === 'string' ? b : OX.Utf8.decode(b instanceof Uint8Array ? b : new Uint8Array(b)); };
    const tx = dec('xl/tables/table1.xml');
    T.ok(/ref="A1:D6"/.test(tx) && /totalsRowCount="1"/.test(tx) && /name="Table1"/.test(tx), 'table attrs');
    T.ok(/<calculatedColumnFormula>Table1\[\[#This Row\],\[Qty\]\]\*Table1\[\[#This Row\],\[Price\]\]<\/calculatedColumnFormula>/.test(tx), 'calc formula in file form');
    T.ok(/totalsRowFunction="sum"/.test(tx) && /totalsRowLabel="Total"/.test(tx), 'totals');
    T.ok(/TableStyleMedium9/.test(tx) && /<filter val="East"\/>/.test(tx), 'style + filter');
    T.ok(/tableParts count="1"/.test(dec('xl/worksheets/sheet1.xml')), 'tableParts');
    T.ok(/SUM\(Table1\[\[Line Total\]\]\)|SUM\(Table1\[Line Total\]\)/.test(dec('xl/worksheets/sheet1.xml')), 'qualified formula text');
    T.ok(/tables\/table1\.xml/.test(dec('[Content_Types].xml')), 'content type');
    const wb2 = OX.XLSX.read(bytes);
    const s2 = wb2.sheets[0], t2 = s2.tables[0];
    T.eq(t2.name, 'Table1'); T.eq(t2.ref.r2, 5); T.ok(t2.totalsRow, 'totals'); T.eq(t2.style, 'TableStyleMedium9');
    T.eq(t2.columns[3].name, 'Line Total'); T.eq(t2.columns[3].calcFormula, '=[@Qty]*[@Price]');
    T.eq(t2.columns[3].totalsFn, 'sum'); T.eq(t2.columns[0].totalsLabel, 'Total');
    T.eq(t2.filters[0].values.join(','), 'East,West');
    T.eq(s2.getInput(2, 3), '=[@Qty]*[@Price]', 'own-table refs shown unqualified');
    T.eq(s2.getValue(2, 3), 60); T.eq(s2.getValue(0, 6), 20 + 60 + 5 + 100);
    T.ok(s2.isRowHidden(4), 'filter state restored');
    // native format keeps tables and structured refs
    const wb3 = OX.Native.deserialize(OX.Native.serialize(wb));
    T.eq(wb3.sheets[0].tables[0].name, 'Table1'); T.eq(wb3.sheets[0].getInput(2, 3), '=[@Qty]*[@Price]'); T.eq(wb3.sheets[0].getValue(2, 3), 60);
  });
})();
