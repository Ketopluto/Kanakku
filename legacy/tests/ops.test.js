function R(a) { return OX.parseRange(a); }
T.suite('ops: fill series', function () {
  const wb = T.wb({ A1: '1', A2: '2', B1: 'Item 1', C1: 'Jan', D1: '1/31/2024', E1: '=A1*2', F1: '5', G1: 'Mon', H1: 'Mon', H2: 'Wed' });
  const sh = wb.sheets[0];
  OX.Ops.fill(wb, sh, R('A1:A2'), R('A1:A5'));
  T.eq(T.val(wb, 'A5'), 5);
  OX.Ops.fill(wb, sh, R('B1:G1'), R('B1:G4'));
  T.eq(T.val(wb, 'B4'), 'Item 4');
  T.eq(T.val(wb, 'C4'), 'Apr');
  T.eq(T.val(wb, 'D2'), OX.dateToSerial(2024, 2, 1));
  T.eq(sh.getInput(3, 4), '=A4*2');
  T.eq(T.val(wb, 'E4'), 8);
  T.eq(T.val(wb, 'F4'), 5);
  T.eq(T.val(wb, 'G4'), 'Thu');
  OX.Ops.fill(wb, sh, R('H1:H2'), R('H1:H4'));
  T.eq(T.val(wb, 'H4'), 'Sun');
  wb.undo();
  T.eq(T.val(wb, 'H4'), null);
  // months stepping
  const wb2 = T.wb({ A1: '1/31/2024', A2: '2/29/2024' });
  OX.Ops.fill(wb2, wb2.sheets[0], R('A1:A2'), R('A1:A3'));
  T.eq(T.val(wb2, 'A3'), OX.dateToSerial(2024, 3, 29)); // not same day -> linear step of 29 days
  const wb3 = T.wb({ A1: '1/15/2024', A2: '2/15/2024' });
  OX.Ops.fill(wb3, wb3.sheets[0], R('A1:A2'), R('A1:A4'));
  T.eq(T.val(wb3, 'A4'), OX.dateToSerial(2024, 4, 15));
  // upward fill
  const wb4 = T.wb({ A5: '10', A6: '20' });
  OX.Ops.fill(wb4, wb4.sheets[0], R('A5:A6'), R('A3:A6'));
  T.eq(T.val(wb4, 'A3'), -10);
  // quarters continue from two or more cells, stepping by their difference
  const wb5 = T.wb({ A1: 'Q1', A2: 'Q2', B1: 'q4', B2: 'Q2' });
  OX.Ops.fill(wb5, wb5.sheets[0], R('A1:B2'), R('A1:B4'));
  T.eq([T.val(wb5, 'A3'), T.val(wb5, 'A4'), T.val(wb5, 'B3'), T.val(wb5, 'B4')], ['Q3', 'Q4', 'q4', 'q2']);
});

T.suite('ops: copy/paste', function () {
  const wb = T.wb({ A1: '1', A2: '=A1+1', B1: '=$A$1*10' });
  const sh = wb.sheets[0];
  const clip = OX.Ops.copy(wb, sh, R('A1:B2'));
  OX.Ops.paste(wb, sh, R('D5'), clip);
  T.eq(sh.getInput(5, 3), '=D5+1');
  T.eq(sh.getInput(4, 4), '=$A$1*10');
  OX.Ops.paste(wb, sh, R('H1:I4'), clip); // tile 2x
  T.eq(sh.getInput(3, 7), '=H3+1');
  OX.Ops.paste(wb, sh, R('K1'), OX.Ops.copy(wb, sh, R('A2')), 'values');
  T.eq(sh.getInput(0, 10), '2');
  // cut moves references
  const wb2 = T.wb({ A1: '5', B1: '=A1*2', C1: '=SUM(A1:A1)' });
  const s2 = wb2.sheets[0];
  OX.Ops.paste(wb2, s2, R('A10'), OX.Ops.copy(wb2, s2, R('A1'), true));
  T.eq(s2.getInput(0, 1), '=A10*2');
  T.eq(T.val(wb2, 'B1'), 10);
  T.eq(T.val(wb2, 'A1'), null);
  wb2.undo();
  T.eq(s2.getInput(0, 1), '=A1*2');
  T.eq(T.val(wb2, 'A1'), 5);
  // TSV
  T.eq(JSON.stringify(OX.Ops.parseTSV('a\tb\r\n"x\ty"\t2\r\n')), JSON.stringify([['a', 'b'], ['x\ty', '2']]));
  const wb3 = T.wb({ A1: '1.5', B1: 'x' });
  T.eq(OX.Ops.toTSV(wb3, wb3.sheets[0], R('A1:B1')), '1.5\tx');
});

T.suite('ops: insert/delete rows & cols', function () {
  const wb = T.wb({ A1: '1', A2: '2', A3: '3', A4: '=SUM(A1:A3)', B1: '=A3', 'Sheet2!A1': '=Sheet1!A3' }, ['Sheet1', 'Sheet2']);
  const sh = wb.sheets[0];
  OX.Ops.insertRows(wb, sh, 1, 2);
  T.eq(sh.getInput(5, 0), '=SUM(A1:A5)');
  T.eq(T.val(wb, 'A6'), 6);
  T.eq(sh.getInput(0, 1), '=A5');
  T.eq(wb.sheets[1].getInput(0, 0), '=Sheet1!A5');
  wb.undo();
  T.eq(sh.getInput(3, 0), '=SUM(A1:A3)');
  T.eq(T.val(wb, 'A4'), 6);
  OX.Ops.deleteRows(wb, sh, 2, 1);
  T.eq(sh.getInput(2, 0), '=SUM(A1:A2)');
  T.eq(sh.getInput(0, 1), '=#REF!');
  T.eq(T.val(wb, 'B1'), '#REF!');
  wb.undo();
  T.eq(T.val(wb, 'B1'), 3);
  OX.Ops.insertCols(wb, sh, 0, 1);
  T.eq(sh.getInput(0, 2), '=B3');
  T.eq(T.val(wb, 'C1'), 3);
  OX.Ops.deleteCols(wb, sh, 0, 1);
  T.eq(sh.getInput(0, 1), '=A3');
});

T.suite('ops: sort & filter', function () {
  const wb = T.wb({ A1: 'Name', B1: 'Score', A2: 'bob', B2: '30', A3: 'Al', B3: '10', A4: 'cy', B4: '20', A5: '', B5: '5', C2: '=B2*2', C3: '=B3*2', C4: '=B4*2' });
  const sh = wb.sheets[0];
  OX.Ops.sort(wb, sh, R('A1:C5'), [{ col: 0, asc: true }], true);
  T.eq([T.val(wb, 'A2'), T.val(wb, 'A3'), T.val(wb, 'A4'), T.val(wb, 'B5')], ['Al', 'bob', 'cy', 5]);
  T.eq(T.val(wb, 'C2'), 20);
  T.eq(sh.getInput(1, 2), '=B2*2');
  OX.Ops.sort(wb, sh, R('A1:C5'), [{ col: 1, asc: false }], true);
  T.eq(T.val(wb, 'B2'), 30);
  OX.Ops.setAutoFilter(wb, sh, R('A1:C5'));
  OX.Ops.setColumnFilter(wb, sh, 1, null, { op: 'gt', v: '15' });
  T.ok(!sh.isRowHidden(1) && !sh.isRowHidden(2) && sh.isRowHidden(3) && sh.isRowHidden(4), 'filter hides rows <=15');
  wb.tx('x', function () { wb.setInput(sh, 9, 0, '=SUBTOTAL(9,B2:B5)'); });
  OX.Ops.setAutoFilter(wb, sh, null);
  T.ok(!sh.isRowHidden(4), 'filter removed');
});

T.suite('ops: merge/style/clear', function () {
  const wb = T.wb({ A1: 'x', B1: 'y' });
  const sh = wb.sheets[0];
  OX.Ops.merge(wb, sh, R('A1:B2'), 'center');
  T.eq(sh.merges.length, 1);
  T.eq(T.val(wb, 'B1'), null);
  T.eq(sh.styleAt(0, 0).ha, 'center');
  wb.undo();
  T.eq(T.val(wb, 'B1'), 'y');
  OX.Ops.applyStyle(wb, sh, R('A:A'), { b: true });
  T.ok(sh.styleAt(500, 0).b, 'column style');
  T.ok(sh.styleAt(0, 0).b, 'existing cell bold');
  wb.tx('t', function () { wb.setInput(sh, 10, 0, 'new'); });
  T.ok(sh.getCell(10, 0).s.b, 'new cell inherits column style');
  OX.Ops.clear(wb, sh, R('A1:B1'), 'contents');
  T.eq(T.val(wb, 'A1'), null);
  T.ok(sh.styleAt(0, 0).b, 'format kept');
});

T.suite('ops: conditional formatting & validation', function () {
  const wb = T.wb({ A1: '5', A2: '15', A3: '25', B1: 'apple', B2: 'Apple', B3: 'pear' });
  const sh = wb.sheets[0];
  sh.condFormats.push({ ranges: [R('A1:A3')], type: 'cellIs', op: 'greaterThan', f1: '10', style: { fill: '#FF0000' } });
  sh.condFormats.push({ ranges: [R('B1:B3')], type: 'duplicate', style: { b: true } });
  sh.condFormats.push({ ranges: [R('A1:A3')], type: 'expression', f1: 'A1>20', style: { i: true } });
  wb.version++;
  const cf = OX.Ops.condFormatEvaluator(wb, sh);
  T.eq(cf(0, 0), null);
  T.eq(cf(1, 0).style.fill, '#FF0000');
  T.eq(cf(2, 0).style.fill, '#FF0000');
  T.ok(cf(0, 1) && cf(0, 1).style.b, 'duplicate apple');
  T.eq(cf(2, 1), null);
  sh.validations.push({ ranges: [R('C1:C10')], type: 'list', f1: '"Yes,No"' });
  sh.validations.push({ ranges: [R('D1:D10')], type: 'whole', op: 'between', f1: '1', f2: '10' });
  T.eq(OX.Ops.validate(wb, sh, 0, 2, 'yes'), null);
  T.ok(OX.Ops.validate(wb, sh, 0, 2, 'maybe') !== null, 'list invalid');
  T.eq(OX.Ops.validate(wb, sh, 0, 3, '5'), null);
  T.ok(OX.Ops.validate(wb, sh, 0, 3, '5.5') !== null, 'whole invalid');
  T.ok(OX.Ops.validate(wb, sh, 0, 3, '11') !== null, 'range invalid');
  // icon sets: the low icon is 0 and is kept (found by the Rust workbook differential)
  sh.condFormats.length = 0;
  sh.condFormats.push({ ranges: [R('A1:A3')], type: 'iconSet' });
  wb.version++;
  const ic = OX.Ops.condFormatEvaluator(wb, sh);
  T.eq([ic(0, 0).icon, ic(1, 0).icon, ic(2, 0).icon], [0, 1, 2]);
});

T.suite('ops: rule formulas follow inserts, deletes and sheet renames', function () {
  const wb = T.wb({ A1: '1' }, ['Sheet1', 'Sheet2']);
  const s1 = wb.sheets[0], s2 = wb.sheets[1];
  wb.tx('rules', function () {
    wb.setProp(s1, 'condFormats', [{ ranges: [R('A1:A10')], type: 'expression', f1: '=A1>2', style: { b: true } },
      { ranges: [R('B1:B3')], type: 'cellIs', op: 'between', f1: 4, f2: 'Sheet2!$B$2', style: { i: true } }]);
    wb.setProp(s1, 'validations', [{ ranges: [R('C1:C5')], type: 'list', f1: 'A1,B2' },
      { ranges: [R('D1:D5')], type: 'whole', op: 'greaterThan', f1: '=Sheet2!B1' }]);
  });
  const f = function (list, i, k) { return list[i][k]; };
  // a row inserted above: the rule's area and its formula move together (still "this cell > 2")
  OX.Ops.insertRows(wb, s1, 0, 1);
  T.eq([s1.condFormats[0].ranges[0].r1, f(s1.condFormats, 0, 'f1')], [1, '=A2>2']);
  T.eq(f(s1.condFormats, 1, 'f1'), 4, 'a number stays a number');
  T.eq(f(s1.validations, 0, 'f1'), 'A1,B2', 'a literal list is not a formula');
  // rows deleted on another sheet: references there follow (or become #REF!), and undo restores them
  OX.Ops.deleteRows(wb, s2, 0, 1);
  T.eq([f(s1.condFormats, 1, 'f2'), f(s1.validations, 1, 'f1')], ['Sheet2!$B$1', '=Sheet2!#REF!']);
  wb.undo();
  T.eq([f(s1.condFormats, 1, 'f2'), f(s1.validations, 1, 'f1')], ['Sheet2!$B$2', '=Sheet2!B1']);
  // renaming and deleting the sheet
  wb.tx('rename', function () { wb.renameSheet(s2, 'Data'); });
  T.eq(f(s1.validations, 1, 'f1'), '=Data!B1');
  wb.undo();
  T.eq(f(s1.validations, 1, 'f1'), '=Sheet2!B1');
  wb.tx('delete', function () { wb.removeSheet(s2); });
  T.eq(f(s1.validations, 1, 'f1'), '=#REF!');
  wb.undo();
  T.eq(f(s1.validations, 1, 'f1'), '=Sheet2!B1');
});

T.suite('ops: rules follow inserted and deleted cells, and cut cells', function () {
  const wb = T.wb({ B4: '7', E1: '1' }, ['Sheet1', 'Sheet2']);
  const s1 = wb.sheets[0], s2 = wb.sheets[1];
  const areas = function (x) { return x.ranges.map(function (g) { return OX.rangeAddr(g.r1, g.c1, g.r2, g.c2); }).join(' '); };
  wb.tx('rules', function () {
    wb.setProp(s1, 'condFormats', [{ ranges: [R('A1:C5')], type: 'expression', f1: '=B4>0', style: { b: true } },
      { ranges: [R('A1:A3')], type: 'blanks', style: { i: true } }, { ranges: [R('E1:E2')], type: 'expression', f1: '=E1=1', style: { b: true } }]);
    wb.setProp(s2, 'validations', [{ ranges: [R('A1')], type: 'custom', f1: '=Sheet1!B4>0' }]);
  });
  // cells inserted in B2:B3, shifting down: column B of the area moves down two rows and stretches; A and C stay
  OX.Ops.shiftCells(wb, s1, R('B2:B3'), 'down');
  T.eq([areas(s1.condFormats[0]), s1.condFormats[0].f1, s2.validations[0].f1], ['A1:A5 B1:B7 C1:C5', '=B6>0', '=Sheet1!B6>0']);
  wb.undo();
  T.eq([areas(s1.condFormats[0]), s1.condFormats[0].f1, s2.validations[0].f1], ['A1:C5', '=B4>0', '=Sheet1!B4>0']);
  // cells deleted in A1:A2, shifting up: what was A3 is A1
  OX.Ops.shiftCells(wb, s1, R('A1:A2'), 'up');
  T.eq(areas(s1.condFormats[1]), 'A1');
  wb.undo();
  // a cut cell takes the references of rule formulas with it
  const clip = OX.Ops.copy(wb, s1, R('E1'), true);
  OX.Ops.paste(wb, s1, R('G5'), clip);
  // ...and its rule moves with it; what stays behind (E2) keeps reading its own cell
  T.eq([areas(s1.condFormats[2]), s1.condFormats[2].f1, areas(s1.condFormats[3]), s1.condFormats[3].f1], ['E2', '=E2=1', 'G5', '=G5=1']);
  wb.undo();
  T.eq([s1.condFormats.length, areas(s1.condFormats[2]), s1.condFormats[2].f1], [3, 'E1:E2', '=E1=1']);
});

T.suite('ops: copied cells take their conditional formats and validations', function () {
  const wb = T.wb({ B1: 'a', B2: 'b', B3: 'c' });
  const sh = wb.sheets[0];
  const areas = function (x) { return x.ranges.map(function (g) { return OX.rangeAddr(g.r1, g.c1, g.r2, g.c2); }).join(' '); };
  wb.tx('rules', function () {
    wb.setProp(sh, 'condFormats', [{ ranges: [R('A1:A3')], type: 'expression', f1: '=A1>2', style: { b: true } }]);
    wb.setProp(sh, 'validations', [{ ranges: [R('A1:A3')], type: 'list', f1: '=B1:B1' }]);
  });
  // a relative list source reads from each cell's own row
  const dv = sh.validations[0];
  T.eq([OX.Ops.validationList(wb, sh, dv, 0, 0), OX.Ops.validationList(wb, sh, dv, 2, 0)], [['a'], ['c']]);
  T.eq([OX.Ops.validate(wb, sh, 2, 0, 'c'), typeof OX.Ops.validate(wb, sh, 2, 0, 'a')], [null, 'string']);
  // copy A2:A3 to D6: the rules come along, their formulas shifted as copied formulas are
  OX.Ops.paste(wb, sh, R('D6'), OX.Ops.copy(wb, sh, R('A2:A3')));
  T.eq([areas(sh.condFormats[1]), sh.condFormats[1].f1, areas(sh.validations[1]), sh.validations[1].f1], ['D6:D7', '=D6>2', 'D6:D7', '=E6:E6']);
  // tiled: one rule over every copy
  OX.Ops.paste(wb, sh, R('F1:F4'), OX.Ops.copy(wb, sh, R('A1:A2')));
  T.eq(areas(sh.condFormats[2]), 'F1:F2 F3:F4');
  wb.undo();
  // Paste Formats takes the conditional format only, replacing the one in the target
  OX.Ops.paste(wb, sh, R('D6'), OX.Ops.copy(wb, sh, R('A1')), 'formats');
  T.eq([sh.condFormats.length, areas(sh.condFormats[1]), sh.condFormats[1].f1, areas(sh.condFormats[2]), sh.condFormats[2].f1, sh.validations.length],
    [3, 'D7', '=D7>2', 'D6', '=D6>2', 2]);
  // Paste Values leaves rules alone
  OX.Ops.paste(wb, sh, R('H1'), OX.Ops.copy(wb, sh, R('A1')), 'values');
  T.eq([sh.condFormats.length, sh.validations.length], [3, 2]);
  // undo takes the rules back
  wb.undo(); wb.undo(); wb.undo();
  T.eq([sh.condFormats.length, sh.validations.length], [1, 1]);
});

T.suite('ops: a rule over several areas reads relative to its first area', function () {
  // =A1>5 on A1:A3 and C1:C3: C2 reads C2 (two columns right of the first area's corner), not A2
  const wb = T.wb({ A1: '9', A2: '1', C1: '1', C2: '9' });
  const sh = wb.sheets[0];
  sh.condFormats.push({ ranges: [R('A1:A3'), R('C1:C3')], type: 'expression', f1: '=A1>5', style: { b: true } });
  wb.version++;
  const cf = OX.Ops.condFormatEvaluator(wb, sh);
  T.eq([!!cf(0, 0), !!cf(1, 0), !!cf(0, 2), !!cf(1, 2)], [true, false, false, true]);
});

T.suite('ops: find/replace', function () {
  const wb = T.wb({ A1: 'hello world', A2: 'Hello', B1: '=1+1' });
  const sh = wb.sheets[0];
  T.eq(OX.Ops.findAll(wb, sh, 'hello').length, 2);
  T.eq(OX.Ops.findAll(wb, sh, 'hello', { matchCase: true }).length, 1);
  T.eq(OX.Ops.findAll(wb, sh, 'hello', { wholeCell: true }).length, 1);
  T.eq(OX.Ops.findAll(wb, sh, '2', { lookIn: 'values' }).length, 1);
  T.eq(OX.Ops.replaceAll(wb, sh, 'hello', 'bye', {}), 2);
  T.eq(T.val(wb, 'A1'), 'bye world');
});

T.suite('ops: current region has no size cap', function () {
  const wb = OX.Workbook.create(1), sh = wb.sheets[0];
  for (let r = 0; r < 25000; r++) { sh.cells.set(r * 16384, { v: r }); sh.cells.set(r * 16384 + 1, { v: 'x' }); }
  sh.cells.set(3 * 16384 + 2, { v: 'side' });
  const reg = OX.Ops.currentRegion(sh, 5, 0);
  T.eq([reg.r1, reg.c1, reg.r2, reg.c2], [0, 0, 24999, 2]);
  const lone = OX.Ops.currentRegion(sh, 30000, 5);
  T.eq([lone.r1, lone.c1, lone.r2, lone.c2], [30000, 5, 30000, 5]);
});

T.suite('ops: Paste Values over a spilled area pastes the shown values', function () {
  const wb = T.wb({ A1: '=SEQUENCE(3)' });
  const sh = wb.sheets[0];
  const clip = OX.Ops.copy(wb, sh, { r1: 0, c1: 0, r2: 2, c2: 0 });
  OX.Ops.paste(wb, sh, { r1: 0, c1: 2, r2: 0, c2: 2 }, clip, 'values');
  T.eq([T.val(wb, 'C1'), T.val(wb, 'C2'), T.val(wb, 'C3')], [1, 2, 3]);
});

T.suite('ops: a copy through the clipboard into another workbook', function () {
  const a = T.wb({ A1: '5', A2: '=A1*2', B1: '=Data!$A$1+A1', B2: '=Other!A1', C1: 'x' });
  const sa = a.sheets[0];
  a.addSheet('Data'); a.addSheet('Other');
  a.setInput(a.getSheet('Data'), 0, 0, '100');
  a.recalc(); // B1 was entered before its sheet existed
  OX.Ops.applyStyle(a, sa, R('C1'), { b: true });
  const json = OX.Ops.clipToData(OX.Ops.copy(a, sa, R('A1:C2')), { id: 'a.1', book: 'a' });
  const d = OX.Ops.readClipData(json);
  T.eq([d.id, d.book], ['a.1', 'a']);
  // workbook b has Data (other data) but no Other
  const b = OX.Workbook.create(1);
  b.addSheet('Data'); b.setInput(b.getSheet('Data'), 0, 0, '1');
  const got = OX.Ops.clipFromData(d, b);
  T.eq(got.clip.cut, false);
  T.eq(got.missing, ['Other']);
  const sb = b.sheets[0];
  OX.Ops.paste(b, sb, R('B3'), got.clip, 'all');
  T.eq(sb.getInput(2, 1), '5');
  T.eq(sb.getInput(3, 1), '=B3*2');
  T.eq(sb.getInput(2, 2), '=Data!$A$1+B3');
  T.eq(T.val(b, 'C3'), 6);
  T.eq(sb.getInput(3, 2), '=#REF!');
  T.ok(sb.styleAt(2, 3).b, 'style');
  // Paste Values: what workbook a showed
  OX.Ops.paste(b, sb, R('B10'), got.clip, 'values');
  T.eq([T.val(b, 'B11'), T.val(b, 'C10'), sb.getInput(9, 2)], [10, 105, '105']);
  // what isn't a copy of this version
  T.eq(OX.Ops.readClipData('{"kanakku":2,"rows":[[{}]]}'), null);
  T.eq(OX.Ops.readClipData('not json'), null);
  T.eq(OX.Ops.readClipData(JSON.stringify({ kanakku: 1, rect: { r1: 0, c1: 0, r2: 1, c2: 0 }, rows: [[{}]] })), null);
});
