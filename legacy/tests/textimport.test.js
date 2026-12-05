/* Text import engine: encodings, delimiters, qualifiers, type inference, integrity rules. */
(function () {
  'use strict';
  const TI = OX.TextImport;
  const bytes = function (a) { return new Uint8Array(a); };

  T.suite('textimport: encoding sniff/decode', function () {
    T.eq(TI.sniff(bytes([0xEF, 0xBB, 0xBF, 0x41])).encoding, 'utf-8', 'utf-8 BOM');
    T.eq(TI.sniff(bytes([0xFF, 0xFE, 0x41, 0])).encoding, 'utf-16le', 'utf-16le BOM');
    T.eq(TI.sniff(bytes([0xFE, 0xFF, 0, 0x41])).encoding, 'utf-16be', 'utf-16be BOM');
    T.eq(TI.sniff(bytes([0x61, 0, 0x2C, 0, 0x62, 0, 0x0A, 0])).encoding, 'utf-16le', 'utf-16le without BOM');
    T.eq(TI.sniff(OX.Utf8.encode('café,ü\n')).encoding, 'utf-8', 'valid utf-8');
    const latin = bytes([0x63, 0x61, 0x66, 0xE9, 0x2C, 0x80, 0x0A]);   // "café,€" in Windows-1252
    const sn = TI.sniff(latin);
    T.eq(sn.encoding, 'windows-1252', 'invalid utf-8 falls back to 1252');
    T.ok(!!sn.note, 'fallback is explained');
    T.eq(TI.decode(latin, 'windows-1252'), 'café,€\n', '1252 decode incl. euro');
    T.eq(TI.decode(bytes([0xE9, 0xA4]), 'iso-8859-1'), 'é¤', 'latin-1');
    T.eq(TI.decode(bytes([0xE9, 0xA4]), 'iso-8859-15'), 'é€', 'latin-9');
    T.eq(TI.decode(bytes([0xFF, 0xFE, 0x41, 0, 0xAC, 0x20]), 'utf-16le'), 'A€', 'utf-16le decode strips BOM');
    T.eq(TI.decode(bytes([0, 0x41, 0x20, 0xAC]), 'utf-16be'), 'A€', 'utf-16be decode');
    T.eq(TI.decode(bytes([0xEF, 0xBB, 0xBF, 0x41]), 'utf-8'), 'A', 'utf-8 BOM stripped');
    T.ok(TI.supported('utf-8') && TI.supported('windows-1252'), 'built-in encodings supported');
  });

  T.suite('textimport: parse', function () {
    const p = function (t, o) { return JSON.stringify(TI.parse(t, o).rows); };
    T.eq(p('a,b\n1,2\n'), '[["a","b"],["1","2"]]', 'basic + trailing newline');
    T.eq(p('a,b\r\n1,2'), '[["a","b"],["1","2"]]', 'CRLF, no trailing newline');
    T.eq(p('"x,y","he said ""hi"""\n'), '[["x,y","he said \\"hi\\""]]', 'qualifier with delimiter and escaped quotes');
    T.eq(p('"multi\nline",2'), '[["multi\\nline","2"]]', 'newline inside quotes');
    T.eq(p("'a;b';c", { delimiter: ';', qualifier: "'" }), '[["a;b","c"]]', 'single-quote qualifier');
    T.eq(p('"a","b"', { qualifier: '' }), '[["\\"a\\"","\\"b\\""]]', 'no qualifier keeps quotes');
    T.eq(p('a,,b,'), '[["a","","b",""]]', 'empty fields kept');
    T.eq(p('a,,b', { consecutive: true }), '[["a","b"]]', 'consecutive delimiters as one');
    T.eq(p('  1   2  3\n4 5 6', { delimiter: ' ', consecutive: true }), '[["1","2","3"],["4","5","6"]]', 'space aligned');
    T.eq(p('a||b||c', { delimiter: '||' }), '[["a","b","c"]]', 'multi-char custom delimiter');
    T.eq(p('skip me\nskip too\na,b\n1,2', { startRow: 2 }), '[["a","b"],["1","2"]]', 'start at row');
    const r = TI.parse('1\n2\n3\n4', { maxRows: 2 });
    T.eq(r.rows.length, 2, 'maxRows'); T.ok(r.more, 'more flag');
    T.eq(p('﻿a,b'), '[["a","b"]]', 'BOM char skipped');
  });

  T.suite('textimport: detect', function () {
    let d = TI.detect('name;amount;date\nAnn;1.234,50;31/12/2024\nBob;2,5;01/02/2024\n');
    T.eq(d.delimiter, ';', 'semicolon');
    T.eq(d.decimal, ',', 'decimal comma');
    T.eq(d.thousands, '.', 'thousands dot');
    T.eq(d.dateOrder, 'DMY', 'day-first date order');
    T.ok(d.hasHeader, 'header detected');
    T.eq(TI.detect('a;b\nx;1000,50\ny;12,25\n').decimal, ',', 'decimal comma without grouping');
    d = TI.detect('a\tb\n1\t2\n');
    T.eq(d.delimiter, '\t', 'tab');
    d = TI.detect('1,2,3\n4,5,6\n');
    T.ok(!d.hasHeader, 'numeric first row is not a header');
    d = TI.detect('id,when\n1,12/31/2024\n', { dateOrder: 'DMY' });
    T.eq(d.dateOrder, 'MDY', 'month-first evidence overrides locale');
    d = TI.detect('id,when\n1,01/02/2024\n', { dateOrder: 'DMY' });
    T.eq(d.dateOrder, 'DMY', 'ambiguous uses locale default');
  });

  T.suite('textimport: values', function () {
    const us = { decimal: '.', thousands: ',', dateOrder: 'MDY' };
    const eu = { decimal: ',', thousands: '.', dateOrder: 'DMY' };
    T.eq(TI.parseNumber('1,234.5', us).v, 1234.5, 'grouped');
    T.eq(TI.parseNumber('1.234,5', eu).v, 1234.5, 'eu grouped');
    T.eq(TI.parseNumber('(12.5)', us).v, -12.5, 'paren negative');
    T.eq(TI.parseNumber('12.5-', us).v, -12.5, 'trailing minus');
    T.eq(TI.parseNumber('45%', us).v, 0.45, 'percent');
    T.eq(TI.parseNumber('$1,000', us).v, 1000, 'currency');
    T.eq(TI.parseNumber('€ 3,50', eu).v, 3.5, 'euro');
    T.eq(TI.parseNumber('1e3', us).v, 1000, 'exponent');
    T.eq(TI.parseNumber('1,2,3', us), null, 'bad grouping is not a number');
    T.eq(TI.parseNumber('00123', us).flag, 'leadingZero', 'leading zero flagged');
    T.eq(TI.parseNumber('0.5', us).flag, null, '0.5 is fine');
    T.eq(TI.parseNumber('1234567890123456789', us).flag, 'precision', '>15 digits flagged');
    T.eq(TI.parseDate('2024-02-29', 'MDY').v, OX.dateToSerial(2024, 2, 29), 'ISO date');
    T.eq(TI.parseDate('2023-02-29', 'MDY'), null, 'invalid date rejected');
    T.eq(TI.parseDate('03/04/2024', 'MDY').v, OX.dateToSerial(2024, 3, 4), 'MDY');
    T.eq(TI.parseDate('03/04/2024', 'DMY').v, OX.dateToSerial(2024, 4, 3), 'DMY');
    T.eq(TI.parseDate('2024/04/03', 'DMY').v, OX.dateToSerial(2024, 4, 3), 'YMD by 4-digit year');
    T.eq(TI.parseDate('5-Jan-2024', 'MDY').v, OX.dateToSerial(2024, 1, 5), 'month name');
    T.eq(TI.parseDate('Jan 5, 2024', 'MDY').v, OX.dateToSerial(2024, 1, 5), 'month name first');
    T.eq(TI.parseDate('1-2', 'MDY'), null, 'two-part values are not dates');
    T.eq(TI.parseDate('2024-01-05T10:30:00Z', 'MDY'), null, 'zoned instant stays text');
    const dt = TI.parseDate('2024-01-05 10:30', 'MDY');
    T.eq(dt.v, OX.dateToSerial(2024, 1, 5) + 10.5 / 24, 'date + time');
    T.eq(TI.parseTime('1:30 PM').v, 13.5 / 24, 'time am/pm');
    T.eq(TI.convert('00123', 'general', us).v, '00123', 'general never strips leading zeros');
    T.eq(TI.convert('00123', 'number', us).v, 123, 'explicit Number converts');
    T.eq(TI.convert('=1+1', 'general', us).v, '=1+1', 'formula text stays text');
    T.eq(TI.convert('abc', 'number', us).ok, false, 'non-number in Number column flagged');
    T.eq(TI.convert(' x ', 'text', us).v, ' x ', 'text kept verbatim');
    T.eq(TI.convert('TRUE', 'general', us).v, true, 'boolean');
  });

  T.suite('textimport: analyze', function () {
    const rows = TI.parse('id,zip,amount,when,note,code\n1,02134,10.5,2024-01-01,hello,1/2/2024\n2,10001,3,2024-02-01,world,abc\n3,00501,7,2024-03-01,x,def\n').rows;
    const a = TI.analyze(rows, { hasHeader: true, decimal: '.', thousands: ',', dateOrder: 'MDY' });
    T.eq(a.map(function (c) { return c.type; }).join(','), 'number,text,number,date,general,text', 'column types');
    T.ok(/leading zeros/.test(a[1].notice), 'leading zero notice');
    T.ok(/mostly text/.test(a[5].notice), 'mixed column notice');
    const b = TI.analyze([['1234567890123456789'], ['1234567890123456790']], {});
    T.eq(b[0].type, 'text', 'long ids default to text');
  });

  T.suite('textimport: load', function () {
    const wb = OX.Workbook.create(1), sh = wb.sheets[0];
    const rows = TI.parse('id,zip,amount,when,skip,formula\n1,02134,"1,234.50",2024-01-01,x,=SUM(A1)\n2,x10,3,bad,y,ok\n').rows;
    const cols = TI.analyze(rows, { hasHeader: true });
    cols[4].type = 'skip';
    cols[2].type = 'number';
    cols[3].type = 'date';
    const res = TI.load(wb, sh, rows, { columns: cols, hasHeader: true, decimal: '.', thousands: ',', dateOrder: 'MDY' });
    wb.recalc();
    T.eq(res.cols, 5, 'skipped column collapses');
    T.eq(sh.getValue(0, 0), 'id', 'header');
    T.ok(sh.styleAt(0, 0).b, 'header bold');
    T.eq(sh.getValue(1, 1), '02134', 'leading zeros kept');
    T.eq(sh.styleAt(1, 1).nf, '@', 'text format');
    T.eq(sh.getValue(1, 2), 1234.5, 'number');
    T.eq(sh.getValue(1, 3), OX.dateToSerial(2024, 1, 1), 'date');
    T.eq(sh.getValue(2, 3), 'bad', 'bad date kept as text');
    T.eq(sh.getValue(1, 4), '=SUM(A1)', 'formula column (after skip) stays text');
    T.ok(!sh.getCell(1, 4).f, 'no formula created');
    T.ok(res.notes.some(function (n) { return /could not be read as dates/.test(n); }), 'failure counted');
    T.ok(wb.undoStack.length === 1, 'single undoable transaction');
    wb.undo();
    T.eq(sh.getValue(1, 2), null, 'undo removes import');
    // direct mode (new workbook) + offsets
    const wb2 = OX.Workbook.create(1), s2 = wb2.sheets[0];
    TI.load(wb2, s2, [['a', 'b'], ['1', '2']], { direct: true, r0: 2, c0: 1, columns: [], hasHeader: false });
    wb2.recalc();
    T.eq(s2.getValue(3, 2), 2, 'direct load with offsets');
    T.eq(s2.usedExtent().r2, 3, 'extents invalidated');
  });
})();
