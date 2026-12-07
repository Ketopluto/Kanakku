T.suite('addressing', function () {
  T.eq(OX.colToName(0), 'A'); T.eq(OX.colToName(25), 'Z'); T.eq(OX.colToName(26), 'AA'); T.eq(OX.colToName(16383), 'XFD');
  T.eq(OX.nameToCol('XFD'), 16383); T.eq(OX.nameToCol('AA'), 26);
  T.eq(JSON.stringify(OX.parseRange('B3:A1')), JSON.stringify({ r1: 0, c1: 0, r2: 2, c2: 1 }));
  T.eq(OX.parseAddr('XFE1'), null);
});

T.suite('parser roundtrip', function () {
  ['=SUM(A1:B2)', '=$A$1+A$2*$B3', "='My Sheet'!A1&Sheet2!$B:$B", '=-2^2', '=IF(A1>0,"yes","no")', '={1,2;3,4}', '=A:A', '=1:3',
   '=IF(A1,,2)', '=(1+2)*3', '=50%', '="a""b"', '=#N/A', '=Sheet1!#REF!', '=SUM(A1:INDEX(B:B,3))', '=1E+20', '=TRUE', '=LOG10(100)']
    .forEach(function (f) {
      try { T.eq('=' + OX.Formula.toString(OX.Formula.parse(f)), f, 'roundtrip'); } catch (e) { T.fail(f + ' threw ' + e.message); }
    });
  T.eq('=' + OX.Formula.toString(OX.Formula.parse('=sum( a1 : b2 )')), '=SUM(A1:B2)');
  T.eq('=' + OX.Formula.toString(OX.Formula.parse('=_xlfn.XLOOKUP(1,A:A,B:B)')), '=XLOOKUP(1,A:A,B:B)');
  ['=1+', '=SUM(1', '=(1', '="abc', '=1 2', '={1,2;3}'].forEach(function (f) {
    let threw = false; try { OX.Formula.parse(f); } catch (e) { threw = true; }
    T.ok(threw, 'should not parse: ' + f);
  });
});

T.suite('operators & quirks', function () {
  T.f('=-2^2', 4);
  T.f('=2^3^2', 64);
  T.f('=2^-1', 0.5);
  T.f('=1+2*3', 7);
  T.f('=(1+2)*3', 9);
  T.f('=10%', 0.1);
  T.f('=50%*4', 2);
  T.f('="1"+1', 2);
  T.f('=TRUE+1', 2);
  T.f('="a"+1', '#VALUE!');
  T.f('=1/0', '#DIV/0!');
  T.f('=0^0', '#NUM!');
  T.f('=(-8)^(1/3)', -2);
  T.f('="a"&1&TRUE', 'a1TRUE');
  T.f('=0.1+0.2=0.3', true);
  T.f('=0.1+0.2-0.3', 0);
  T.f('="abc"="ABC"', true);
  T.f('="a"<"B"', true);
  T.f('=1<"a"', true);
  T.f('="z"<TRUE', true);
  T.f('=A1=0', true);
  T.f('=A1=""', true);
  T.f('=A1+1', 1);
  T.f('=A1', 0);
  T.f('=A1&"x"', 'x');
  T.f('=#N/A+1', '#N/A');
  T.f('=1/3&""', '0.333333333333333');
  T.f('=1E+21&""', '1E+21');
  T.f('=123456789012&""', '123456789012');
  T.f('=0.0000001&""', '0.0000001');
  T.f('=FOO(1)', '#NAME?');
  T.f('=foo', '#NAME?');
  T.f('={1,2,3}*2', [[2, 4, 6]]);
  T.f('={1;2}+{10,20}', [[11, 21], [12, 22]]);
  T.f('=A1:A3*2', [[2], [4], [6]], { A1: '1', A2: '2', A3: '3' });
});

T.suite('dates', function () {
  T.eq(OX.dateToSerial(1900, 1, 1), 1);
  T.eq(OX.dateToSerial(1900, 2, 28), 59);
  T.eq(OX.dateToSerial(1900, 2, 29), 60);
  T.eq(OX.dateToSerial(1900, 3, 1), 61);
  T.eq(OX.dateToSerial(2024, 1, 1), 45292);
  T.eq(OX.dateToSerial(2020, 13, 1), OX.dateToSerial(2021, 1, 1));
  T.eq(OX.dateToSerial(2020, 3, 0), OX.dateToSerial(2020, 2, 29));
  T.eq(OX.dateToSerial(1900, 3, 0), 60);
  const d = OX.serialToDate(45292.75);
  T.eq([d.y, d.m, d.d, d.H, d.M], [2024, 1, 1, 18, 0]);
  T.eq(OX.serialToDate(60).d, 29);
  T.eq(OX.serialToDate(61).m, 3);
  T.eq(OX.serialToDate(1).dow, 0);
});

T.suite('number formats', function () {
  const f = function (v, code) { return OX.NumFmt.format(v, code).text; };
  T.eq(f(1234.567, '#,##0.00'), '1,234.57');
  T.eq(f(-1234.567, '#,##0.00'), '-1,234.57');
  T.eq(f(1.005, '0.00'), '1.01');
  T.eq(f(2.5, '0'), '3');
  T.eq(f(-2.5, '0'), '-3');
  T.eq(f(0.5, '0%'), '50%');
  T.eq(f(0.12345, '0.00%'), '12.35%');
  T.eq(f(1234.5, '$#,##0.00'), '$1,234.50');
  T.eq(f(-5, '#,##0;(#,##0)'), '(5)');
  T.eq(f(0, '#,##0;(#,##0);"zero"'), 'zero');
  T.eq(f(12345.678, '0.00E+00'), '1.23E+04');
  T.eq(f(0.00012, '0.0E+00'), '1.2E-04');
  T.eq(f(5, '000'), '005');
  T.eq(f(0.5, '#.##'), '.5');
  T.eq(f(1.5, '0.0#'), '1.5');
  T.eq(f(1.555, '0.0#'), '1.56');
  T.eq(f(1234567, '#,##0,'), '1,235');
  T.eq(f(1234567, '0.0,,"M"'), '1.2M');
  T.eq(f(123456789, '000-00-0000'), '123-45-6789');
  T.eq(f(45292, 'm/d/yyyy'), '1/1/2024');
  T.eq(f(45292, 'yyyy-mm-dd'), '2024-01-01');
  T.eq(f(45292, 'dddd, mmmm d, yyyy'), 'Monday, January 1, 2024');
  T.eq(f(45292, 'mmm-yy'), 'Jan-24');
  T.eq(f(45292.5625, 'h:mm AM/PM'), '1:30 PM');
  T.eq(f(45292.5625, 'hh:mm:ss'), '13:30:00');
  T.eq(f(1.5, '[h]:mm'), '36:00');
  T.eq(f(0.000694444444, 'mm:ss'), '01:00');
  T.eq(f(1.5, '# ?/?'), '1 1/2');
  T.eq(f(0.75, '?/?'), '3/4');
  T.eq(f(-3, '0;[Red]-0').toString(), '-3');
  T.eq(OX.NumFmt.format(-3, '0;[Red]-0').color, '#FF0000');
  T.eq(f('abc', '@'), 'abc');
  T.eq(f('abc', '0;0;0;"<"@">"'), '<abc>');
  T.eq(f(1, '"Total: "0'), 'Total: 1');
  T.eq(f(1234.5, '_($* #,##0.00_);_($* (#,##0.00);_($* "-"??_);_(@_)'), ' $1,234.50 ');
  T.eq(f(-1234.5, '_($* #,##0.00_);_($* (#,##0.00);_($* "-"??_);_(@_)'), ' $(1,234.50)');
  T.eq(f(0, '_($* #,##0.00_);_($* (#,##0.00);_($* "-"??_);_(@_)'), ' $-   ');
  // General
  T.eq(f(1 / 3, 'General'), '0.333333333');
  T.eq(f(2 / 3, 'General'), '0.666666667');
  T.eq(f(123456.789123, 'General'), '123456.7891');
  T.eq(f(1e11, 'General'), '1E+11');
  T.eq(f(123456789012, 'General'), '1.23457E+11');
  T.eq(f(12345678901, 'General'), '12345678901');
  T.eq(f(0.0000001234, 'General'), '1.234E-07');
  T.eq(f(-0.5, 'General'), '-0.5');
  T.eq(f(0.1 + 0.2, 'General'), '0.3');
  T.eq(f(100, 'General'), '100');
});

T.suite('input parsing', function () {
  const p = OX.NumFmt.parseInput;
  T.eq(p('123').value, 123);
  T.eq(p('1,234.5').value, 1234.5); T.eq(p('1,234.5').fmt, '#,##0.00');
  T.eq(p('50%').value, 0.5);
  T.eq(p('$1,000').value, 1000); T.eq(p('$1,000').fmt, '$#,##0');
  T.eq(p('(100)').value, -100);
  T.eq(p('1/15/2024').value, 45306);
  T.eq(p('2024-01-15').value, 45306);
  T.eq(p('13:30').value, 0.5625);
  T.eq(p('1:30 PM').value, 0.5625);
  T.eq(p('TRUE').value, true);
  T.eq(p("'123").value, '123');
  T.eq(p('#N/A').value.code, '#N/A');
  T.eq(p('hello').value, 'hello');
  T.eq(p('1 1/2').value, 1.5);
  T.eq(p('2/30/2024').value, '2/30/2024');
  T.eq(p('=A1').formula, '=A1');
  T.eq(p('1e3').value, 1000);
  T.eq(p('12abc').value, '12abc');
});

T.suite('engine: dependencies & recalc', function () {
  const wb = T.wb({ A1: '1', A2: '=A1+1', A3: '=A2*2', B1: '=SUM(A1:A3)' });
  T.eq(T.val(wb, 'A3'), 4); T.eq(T.val(wb, 'B1'), 7);
  wb.tx('edit', function () { wb.setInput(wb.sheets[0], 0, 0, '10'); });
  T.eq(T.val(wb, 'A3'), 22); T.eq(T.val(wb, 'B1'), 43);
  wb.undo();
  T.eq(T.val(wb, 'B1'), 7);
  wb.redo();
  T.eq(T.val(wb, 'B1'), 43);
  // reverse order formulas
  const wb2 = T.wb({ A1: '=A2+1', A2: '=A3+1', A3: '5' });
  T.eq(T.val(wb2, 'A1'), 7);
  // long chain (no stack overflow)
  const cells = { A1: '1' };
  for (let i = 2; i <= 5000; i++) cells['A' + i] = '=A' + (i - 1) + '+1';
  const wb3 = T.wb(cells);
  T.eq(T.val(wb3, 'A5000'), 5000);
  // cross sheet
  const wb4 = T.wb({ 'S1!A1': '5', 'S2!A1': "=S1!A1*2", 'S1!B1': "='S2'!A1+1" }, ['S1', 'S2']);
  T.eq(T.val(wb4, 'S2!A1'), 10); T.eq(T.val(wb4, 'S1!B1'), 11);
  T.f('=Nope!A1', '#REF!');
});

T.suite('engine: circular', function () {
  const wb = T.wb({ A1: '=B1+1', B1: '=A1+1' });
  T.ok(wb.circular.length > 0, 'circular detected');
  T.ok(typeof T.val(wb, 'A1') === 'number', 'circular gives number');
});

T.suite('engine: spill', function () {
  const wb = T.wb({ A1: '={1;2;3}', B1: '=A2*10', C1: '=SUM(A1:A3)' });
  T.eq(T.val(wb, 'A2'), 2); T.eq(T.val(wb, 'A3'), 3);
  T.eq(T.val(wb, 'B1'), 20); T.eq(T.val(wb, 'C1'), 6);
  const wb2 = T.wb({ A1: '={1;2;3}', A2: 'x' });
  T.eq(T.val(wb2, 'A1'), '#SPILL!');
  // readers placed before the anchor in calc order
  const wb3 = T.wb({ A1: '=SUM(C1:C3)', C1: '=B1:B3*2', B1: '1', B2: '2', B3: '3' });
  T.eq(T.val(wb3, 'A1'), 12);
});

T.suite('engine: names', function () {
  const wb = T.wb({ A1: '2', A2: '3' });
  wb.tx('n', function () { wb.defineName('Rate', '=Sheet1!$A$1'); wb.setInput(wb.sheets[0], 2, 0, '=Rate*A2'); });
  T.eq(T.val(wb, 'A3'), 6);
  wb.tx('n', function () { wb.defineName('Things', '=Sheet1!$A$1:$A$2'); wb.setInput(wb.sheets[0], 3, 0, '=SUM(Things)'); });
  T.eq(T.val(wb, 'A4'), 5);
});

T.suite('engine: sheet rename/delete', function () {
  const wb = T.wb({ 'Data!A1': '5', 'Calc!A1': '=Data!A1*2' }, ['Data', 'Calc']);
  wb.tx('r', function () { wb.renameSheet(wb.getSheet('Data'), 'My Data'); });
  T.eq(wb.getSheet('Calc').getInput(0, 0), "='My Data'!A1*2");
  T.eq(T.val(wb, 'Calc!A1'), 10);
  wb.undo();
  T.eq(wb.getSheet('Calc').getInput(0, 0), '=Data!A1*2');
  wb.tx('d', function () { wb.removeSheet(wb.getSheet('Data')); });
  T.eq(wb.getSheet('Calc').getInput(0, 0), '=#REF!*2');
  wb.undo();
  T.eq(T.val(wb, 'Calc!A1'), 10);
});

T.suite('engine: names follow sheet rename/delete', function () {
  const wb = T.wb({ 'Data!A1': '5', 'Calc!A1': '7' }, ['Data', 'Calc']);
  const data = wb.getSheet('Data');
  wb.tx('n', function () {
    wb.defineName('Local', '=Data!$A$1*2', 'Data'); wb.defineName('Other', '=Calc!$A$1');
    wb.setInput(data, 1, 0, '=Local'); wb.setInput(data, 2, 0, '=Other');
  });
  T.eq(T.val(wb, 'Data!A2'), 10);
  // a name local to a renamed sheet still works there
  wb.tx('r', function () { wb.renameSheet(data, 'Numbers'); });
  T.eq(T.val(wb, 'Numbers!A2'), 10, 'local name found after rename');
  wb.undo();
  T.eq(T.val(wb, 'Data!A2'), 10);
  // deleting a sheet takes its local names; references to it in other names become #REF!
  wb.tx('d', function () { wb.removeSheet(wb.getSheet('Calc')); });
  T.eq(T.val(wb, 'Data!A3').code, '#REF!');
  T.eq(OX.Formula.toString(wb.names.get('OTHER').ast), '#REF!');
  wb.undo();
  T.eq(T.val(wb, 'Data!A3'), 7);
  wb.tx('d', function () { wb.removeSheet(data); wb.addSheet('Data'); });
  T.eq(wb.names.has('data!LOCAL'), false, 'local name gone with its sheet');
  wb.undo();
  T.eq(wb.names.has('data!LOCAL'), true);
});

T.suite('formula transforms', function () {
  const tr = function (f, dr, dc) { return '=' + OX.Formula.toString(OX.Formula.translate(OX.Formula.parse(f), dr, dc)); };
  T.eq(tr('=A1+$B$1+B$2+$C3', 1, 1), '=B2+$B$1+C$2+$C4');
  T.eq(tr('=SUM(A1:A10)', 2, 0), '=SUM(A3:A12)');
  T.eq(tr('=A1', -1, 0), '=#REF!');
  T.eq(tr('=SUM(A:A)', 5, 1), '=SUM(B:B)');
  const st = function (f, spec) { return '=' + OX.Formula.toString(OX.Formula.adjustForStructure(OX.Formula.parse(f), Object.assign({ sheet: 'Sheet1', hostSheet: 'Sheet1' }, spec)).ast); };
  T.eq(st('=A5+SUM(A1:A10)', { axis: 'row', at: 2, count: 2 }), '=A7+SUM(A1:A12)');
  T.eq(st('=A5+SUM(A1:A10)', { axis: 'row', at: 4, count: -1 }), '=#REF!+SUM(A1:A9)');
  T.eq(st('=SUM(A3:A5)', { axis: 'row', at: 2, count: -3 }), '=SUM(#REF!)');
  T.eq(st('=SUM(A3:A6)', { axis: 'row', at: 1, count: -3 }), '=SUM(A2:A3)');
  T.eq(st('=C1', { axis: 'col', at: 0, count: 1 }), '=D1');
  T.eq(st('=Other!C1', { axis: 'col', at: 0, count: 1 }), '=Other!C1');
});

T.suite('spill reference operator A1#', function () {
  T.eq('=' + OX.Formula.toString(OX.Formula.parse('=SUM(A1#)')), '=SUM(A1#)');
  T.eq('=' + OX.Formula.toString(OX.Formula.parse("='My Sheet'!$B$2#*2")), "='My Sheet'!$B$2#*2");
  T.eq('=' + OX.Formula.toString(OX.Formula.parse('=_xlfn.ANCHORARRAY(C3)')), '=C3#');
  T.eq('=' + OX.Formula.toString(OX.Formula.parse('=IF(A1=#N/A,1,2)')), '=IF(A1=#N/A,1,2)');
  const wb = T.wb({ A1: '=SEQUENCE(4)', C1: '=SUM(A1#)', D1: '=ROWS(A1#)', E1: '=A1#*10', F1: '=SUM(B1#)', B1: '5' });
  T.eq(T.val(wb, 'C1'), 10); T.eq(T.val(wb, 'D1'), 4); T.eq(T.val(wb, 'E4'), 40); T.eq(T.val(wb, 'F1'), '#REF!');
  wb.tx('e', function () { wb.setInput(wb.sheets[0], 0, 0, '=SEQUENCE(6)'); });
  T.eq(T.val(wb, 'C1'), 21); T.eq(T.val(wb, 'E6'), 60);
  T.eq(OX.Formula.toString(OX.Formula.translate(OX.Formula.parse('=SUM(A1#)'), 1, 1)), 'SUM(B2#)');
});
