/* ODS (OpenDocument Spreadsheet) import/export tests. Run: ./tests/run.sh tests/ods.test.js */
(function () {
  'use strict';
  const NSDECL = 'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" ' +
    'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" ' +
    'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" xmlns:number="urn:oasis:names:tc:opendocument:xmlns:datastyle:1.0" ' +
    'xmlns:of="urn:oasis:names:tc:opendocument:xmlns:of:1.2" xmlns:calcext="urn:org:documentfoundation:names:experimental:calc:xmlns:calcext:1.0" ' +
    'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:dc="http://purl.org/dc/elements/1.1/" ' +
    'xmlns:config="urn:oasis:names:tc:opendocument:xmlns:config:1.0"';
  function pkg(content, extra) {
    const files = [{ name: 'mimetype', data: 'application/vnd.oasis.opendocument.spreadsheet', store: true },
      { name: 'content.xml', data: '<?xml version="1.0" encoding="UTF-8"?>\n<office:document-content ' + NSDECL + ' office:version="1.2">' + content + '</office:document-content>' }];
    (extra || []).forEach(function (f) { files.push(f); });
    return OX.Zip.write(files);
  }
  function cellAt(wb, si, a) { const p = OX.parseAddr(a); return wb.sheets[si].getCell(p.r, p.c); }
  function valAt(wb, si, a) { const p = OX.parseAddr(a); return wb.sheets[si].getValue(p.r, p.c); }
  function inputAt(wb, si, a) { const p = OX.parseAddr(a); return wb.sheets[si].getInput(p.r, p.c); }
  function u16(b, o) { return b[o] | (b[o + 1] << 8); }

  T.suite('ods: OpenFormula translation', function () {
    const F = OX.ODS.fromOpenFormula, TO = OX.ODS.toOpenFormula;
    T.eq(F('of:=SUM([.A1:.B2])'), 'SUM(A1:B2)', 'simple range');
    T.eq(F('of:=[$Sheet2.A1]+[.$B$3]'), 'Sheet2!A1+$B$3', 'sheet ref + absolute');
    T.eq(F("of:=SUM(['My Sheet'.$A$1:.$B$5])"), "SUM('My Sheet'!$A$1:$B$5)", 'quoted sheet range');
    T.eq(F("of:=['It''s'.A1]"), "'It''s'!A1", 'escaped quote in sheet name');
    T.eq(F('of:=SUM([.A:.A])'), 'SUM(A:A)', 'column range');
    T.eq(F('of:=SUM([.1:.3])'), 'SUM(1:3)', 'row range');
    T.eq(F('of:=IF([.A1]>0;"a;b,[c]";"x")'), 'IF(A1>0,"a;b,[c]","x")', 'string literal untouched');
    T.eq(F('of:=SUM({1;2|3;4})'), 'SUM({1,2;3,4})', 'inline array separators');
    T.eq(F('of:=ORG.OPENOFFICE.ERRORTYPE([.A1])'), 'ERRORTYPE(A1)', 'function prefix stripped');
    T.eq(F('of:=COM.MICROSOFT.XLOOKUP([.A1];[.B1:.B3];[.C1:.C3])'), 'XLOOKUP(A1,B1:B3,C1:C3)', 'COM.MICROSOFT prefix');
    T.eq(F('msoxl:=A1+1'), 'A1+1', 'msoxl prefix');
    T.eq(F('of:=[$Sheet1.A1:$Sheet1.B2]'), 'Sheet1!A1:B2', 'same sheet on both ends');
    T.eq(F('of:=[.#REF!]+1'), '#REF!+1', '#REF');
    let threw = false;
    try { F('of:=SUM([$S1.A1:$S2.B2])'); } catch (e) { threw = true; }
    T.ok(threw, '3D ref throws');
    threw = false;
    try { F('of:=SUM([.A1]~[.B1])'); } catch (e) { threw = true; }
    T.ok(threw, 'union throws');
    T.eq(TO('SUM(A1:B2,2)'), 'of:=SUM([.A1:.B2];2)', 'to OF');
    T.eq(TO("'My Sheet'!$A$1+Sheet2!B2:C3"), "of:=[$'My Sheet'.$A$1]+[$Sheet2.B2:$Sheet2.C3]", 'to OF sheets');
    T.eq(TO('IF(A1,"a,b;c","x")'), 'of:=IF([.A1];"a,b;c";"x")', 'to OF keeps strings');
    T.eq(TO('SUM({1,2;3,4})'), 'of:=SUM({1;2|3;4})', 'to OF arrays');
    T.eq(TO('SUM(A:A)+SUM(2:3)'), 'of:=SUM([.A:.A])+SUM([.2:.3])', 'to OF cols/rows');
    // round trip through both directions
    ['SUM(A1:B2,C3)', "IF('My Sheet'!A1>=2,\"x;y\",-B$2%)", 'INDEX({1,2;3,4},2,1)', 'AVERAGE(Sheet2!A:A)*2^3', 'CONCAT("[a]","b")'].forEach(function (f) {
      T.eq(OX.Formula.toString(OX.Formula.parse(F(TO(f)))), OX.Formula.toString(OX.Formula.parse(f)), 'roundtrip ' + f);
    });
  });

  T.suite('ods: write structure', function () {
    const wb = T.wb({ A1: '1' });
    const bytes = OX.ODS.write(wb);
    T.eq(bytes[0], 0x50, 'zip signature'); T.eq(bytes[1], 0x4B);
    const nlen = u16(bytes, 26), xlen = u16(bytes, 28);
    T.eq(OX.Utf8.decode(bytes.subarray(30, 30 + nlen)), 'mimetype', 'first entry is mimetype');
    T.eq(u16(bytes, 8), 0, 'mimetype stored (method 0)');
    T.eq(xlen, 0, 'no extra field on mimetype');
    T.eq(OX.Utf8.decode(bytes.subarray(30 + nlen, 30 + nlen + 46)), 'application/vnd.oasis.opendocument.spreadsheet', 'mimetype content at fixed offset');
    const files = OX.Zip.read(bytes);
    T.ok(!!files['META-INF/manifest.xml'], 'manifest present');
    T.ok(/manifest:full-path="\/"[^>]*opendocument\.spreadsheet/.test(OX.Utf8.decode(files['META-INF/manifest.xml'])), 'manifest root entry');
    ['content.xml', 'styles.xml', 'meta.xml', 'settings.xml'].forEach(function (n) { T.ok(!!files[n], n + ' present'); });
    T.ok(/office:version="1.2"/.test(OX.Utf8.decode(files['content.xml'])), 'office version');
    // store flag in zip
    const z = OX.Zip.write([{ name: 'a.txt', data: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', store: true }, { name: 'b.txt', data: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }]);
    T.eq(u16(z, 8), 0, 'store flag honored');
    const z2 = OX.Zip.read(z);
    T.eq(OX.Utf8.decode(z2['b.txt']), 'b'.repeat(40), 'compressed entry ok');
  });

  T.suite('ods: round trip values, formulas, layout', function () {
    const wb = T.wb({
      A1: '42', A2: '3.25', A3: '12%', A4: '$1,234.50', A5: '1/15/2024', A6: '13:45:30', A7: 'TRUE', A8: 'FALSE',
      B1: 'hello', B2: '  two  spaces  inside', B3: '<tag> & "quotes"', B4: 'ünïcödé ✓ 𝄞', B5: "'00123",
      C1: '=SUM(A1:A2)', C2: "='My Sheet'!A1*2", C3: '=IF(A1>1,"a,b;c[d]","no")', C4: '=SUM({1,2;3,4})', C5: '=CONCATENATE(B1," ",B1)', C6: '=1/0',
      D1: '=ROUND(A2,1)', D2: '=TEXT(A5,"yyyy")', 'My Sheet!A1': '7', 'My Sheet!B2': '=A1+Sheet1!A1'
    }, ['Sheet1', 'My Sheet']);
    const sh = wb.sheets[0];
    wb.tx('setup', function () {
      wb.putCell(sh, 9, 0, { v: 'line1\nline2\n\nline4' });
      wb.setNote(sh, 0, 1, 'A note\nsecond line');
      wb.setStyle(sh, 0, 0, OX.Style.intern({ b: true, i: true, color: '#FF0000', fill: '#FFFF00', ha: 'center', va: 'middle', wrap: true, sz: 14, font: 'Arial', bb: { s: 'medium', c: '#0000FF' }, bl: { s: 'thin', c: '#000000' } }));
      wb.setStyle(sh, 1, 0, OX.Style.intern({ nf: '0.00', u: true, st: true }));
      wb.setStyle(sh, 10, 2, OX.Style.intern({ nf: '#,##0.000' }));
      wb.putCell(sh, 10, 2, { v: 1234567.891 });
      wb.setProp(sh, 'merges', [{ r1: 11, c1: 0, r2: 12, c2: 2 }]);
      wb.putCell(sh, 11, 0, { v: 'merged' });
      wb.setMapValue(sh.colWidths, 1, 150);
      wb.setMapValue(sh.colWidths, 3, 30);
      wb.setMapValue(sh.rowHeights, 2, 40);
      wb.setSetMember(sh.hiddenRows, 4, true);
      wb.setSetMember(sh.hiddenCols, 5, true);
      wb.putCell(sh, 3, 5, { v: 'in hidden col' });
      wb.setProp(sh, 'freezeRows', 1); wb.setProp(sh, 'freezeCols', 2);
      wb.setProp(wb.sheets[1], 'showGrid', false);
      wb.setProp(wb.sheets[1], 'tabColor', '#00B050');
      wb.defineName('Rates', 'Sheet1!$A$1:$A$3');
      wb.defineName('Local', "'My Sheet'!$A$1", 'My Sheet');
      wb.defineName('TaxRate', '0.07');
    });
    wb.activeSheet = 1;
    const bytes = OX.ODS.write(wb);
    const rb = OX.ODS.read(bytes);
    T.eq(rb.sheets.length, 2, 'sheet count');
    T.eq(rb.sheets[1].name, 'My Sheet', 'sheet name');
    T.eq(rb.activeSheet, 1, 'active sheet');
    T.eq(valAt(rb, 0, 'A1'), 42, 'number');
    T.eq(valAt(rb, 0, 'A2'), 3.25);
    T.eq(valAt(rb, 0, 'A3'), 0.12, 'percent value');
    T.ok(/%/.test(cellAt(rb, 0, 'A3').s.nf), 'percent format');
    T.eq(valAt(rb, 0, 'A4'), 1234.5, 'currency value');
    T.ok(/\$/.test(cellAt(rb, 0, 'A4').s.nf), 'currency format ' + cellAt(rb, 0, 'A4').s.nf);
    T.eq(valAt(rb, 0, 'A5'), OX.dateToSerial(2024, 1, 15), 'date');
    T.ok(OX.NumFmt.isDateFormat(cellAt(rb, 0, 'A5').s.nf), 'date format');
    T.eq(valAt(rb, 0, 'A6'), OX.timeToSerial(13, 45, 30), 'time', 1e-9);
    T.eq(valAt(rb, 0, 'A7'), true, 'bool true');
    T.eq(valAt(rb, 0, 'A8'), false, 'bool false');
    T.eq(valAt(rb, 0, 'B1'), 'hello');
    T.eq(valAt(rb, 0, 'B2'), '  two  spaces  inside', 'spaces preserved');
    T.eq(valAt(rb, 0, 'B3'), '<tag> & "quotes"', 'xml specials');
    T.eq(valAt(rb, 0, 'B4'), 'ünïcödé ✓ 𝄞', 'unicode');
    T.eq(valAt(rb, 0, 'B5'), '00123', 'leading zeros text');
    T.eq(valAt(rb, 0, 'A10'), 'line1\nline2\n\nline4', 'multi-line text');
    T.eq(cellAt(rb, 0, 'B1').n, 'A note\nsecond line', 'note');
    T.eq(inputAt(rb, 0, 'C1'), '=SUM(A1:A2)', 'formula');
    T.eq(valAt(rb, 0, 'C1'), 45.25, 'formula recalculated');
    T.eq(inputAt(rb, 0, 'C2'), "='My Sheet'!A1*2", 'cross-sheet formula');
    T.eq(valAt(rb, 0, 'C2'), 14);
    T.eq(inputAt(rb, 0, 'C3'), '=IF(A1>1,"a,b;c[d]","no")', 'string literal formula');
    T.eq(valAt(rb, 0, 'C3'), 'a,b;c[d]');
    T.eq(inputAt(rb, 0, 'C4'), '=SUM({1,2;3,4})', 'array constant');
    T.eq(valAt(rb, 0, 'C4'), 10);
    T.eq(valAt(rb, 0, 'C5'), 'hello hello', 'multi-arg function');
    T.eq(valAt(rb, 0, 'C6'), '#DIV/0!', 'error formula');
    T.eq(valAt(rb, 0, 'D2'), '2024');
    T.eq(valAt(rb, 1, 'B2'), 49, 'sheet 2 formula');
    const s1 = cellAt(rb, 0, 'A1').s;
    T.ok(s1.b && s1.i, 'bold italic');
    T.eq(s1.color, '#FF0000', 'font color');
    T.eq(s1.fill, '#FFFF00', 'fill');
    T.eq(s1.ha, 'center', 'h align');
    T.eq(s1.va, 'middle', 'v align');
    T.ok(s1.wrap, 'wrap');
    T.eq(s1.sz, 14, 'size');
    T.eq(s1.font, 'Arial', 'font');
    T.eq(s1.bb && s1.bb.s, 'medium', 'bottom border style');
    T.eq(s1.bb && s1.bb.c, '#0000FF', 'bottom border color');
    T.eq(s1.bl && s1.bl.s, 'thin', 'left border');
    const s2 = cellAt(rb, 0, 'A2').s;
    T.eq(s2.nf, '0.00', 'number format 0.00');
    T.ok(s2.u && s2.st, 'underline + strike');
    T.eq(cellAt(rb, 0, 'C11').s.nf, '#,##0.000', 'grouped format');
    T.eq(JSON.stringify(rb.sheets[0].merges), JSON.stringify([{ r1: 11, c1: 0, r2: 12, c2: 2 }]), 'merge');
    T.eq(valAt(rb, 0, 'A12'), 'merged');
    T.eq(rb.sheets[0].colWidths.get(1), 150, 'col width');
    T.eq(rb.sheets[0].colWidths.get(3), 30, 'narrow col');
    T.ok(!rb.sheets[0].colWidths.has(0), 'default width not stored');
    T.eq(rb.sheets[0].rowHeights.get(2), 40, 'row height');
    T.ok(rb.sheets[0].hiddenRows.has(4), 'hidden row');
    T.ok(rb.sheets[0].hiddenCols.has(5), 'hidden col');
    T.eq(valAt(rb, 0, 'F4'), 'in hidden col');
    T.eq(rb.sheets[0].freezeRows, 1, 'freeze rows');
    T.eq(rb.sheets[0].freezeCols, 2, 'freeze cols');
    T.eq(rb.sheets[1].showGrid, false, 'gridlines off');
    T.eq(rb.sheets[1].tabColor, '#00B050', 'tab color');
    T.eq(OX.Formula.toString(rb.lookupName('Rates').ast), 'Sheet1!$A$1:$A$3', 'named range');
    T.eq(OX.Formula.toString(rb.lookupName('TaxRate').ast), '0.07', 'named expression');
    T.ok(rb.names.has('my sheet!LOCAL'), 'sheet-scoped name');
    T.eq(rb.importWarnings.length, 0, 'no warnings on own output: ' + rb.importWarnings.join('; '));
  });

  T.suite('ods: page setup round trip', function () {
    const wb = T.wb({ A1: '1', D40: '2' });
    wb.sheets[0].pageSetup = { orientation: 'landscape', paper: 'a4', margins: { top: 1, bottom: 1, left: 0.5, right: 0.5, header: 0.4, footer: 0.4 },
      scale: 80, gridlines: true, headings: true, centerH: true, printArea: [{ r1: 0, c1: 0, r2: 39, c2: 3 }], rowBreaks: [20], colBreaks: [2],
      header: { left: 'Left', center: '&[Tab]', right: '' }, footer: { left: '', center: 'Page &[Page] of &[Pages]', right: '&[Date]' } };
    const rb = OX.ODS.read(OX.ODS.write(wb));
    const ps = rb.sheets[0].pageSetup || {};
    T.eq(ps.orientation, 'landscape', 'orientation');
    T.eq(ps.paper, 'a4', 'paper');
    T.eq(ps.scale, 80, 'scale');
    T.ok(ps.gridlines && ps.headings && ps.centerH && !ps.centerV, 'print flags');
    T.eq(JSON.stringify(ps.printArea), JSON.stringify([{ r1: 0, c1: 0, r2: 39, c2: 3 }]), 'print area');
    T.eq(JSON.stringify(ps.rowBreaks), '[20]', 'row breaks');
    T.eq(JSON.stringify(ps.colBreaks), '[2]', 'col breaks');
    T.eq(ps.margins && ps.margins.left, 0.5, 'left margin');
    T.eq(ps.margins && ps.margins.top, 1, 'top margin');
    T.eq(ps.margins && ps.margins.header, 0.4, 'header margin');
    T.eq(ps.footer && ps.footer.center, 'Page &[Page] of &[Pages]', 'footer codes');
    T.eq(ps.footer && ps.footer.right, '&[Date]', 'footer date');
    T.eq(ps.header && ps.header.left, 'Left', 'header left');
    const wb2 = T.wb({ A1: '1' });
    wb2.sheets[0].pageSetup = { fitToPage: true, fitWidth: 1, fitHeight: 0 };
    const p2 = OX.ODS.read(OX.ODS.write(wb2)).sheets[0].pageSetup || {};
    T.ok(p2.fitToPage && p2.fitWidth === 1 && p2.fitHeight === 0, 'fit to 1 page wide');
    T.ok(!OX.ODS.read(OX.ODS.write(T.wb({ A1: '1' }))).sheets[0].pageSetup, 'no pageSetup when default');
  });

  T.suite('ods: LibreOffice-style file (repeats, covered cells, null date)', function () {
    const content =
      '<office:automatic-styles>' +
      '<style:style style:name="co1" style:family="table-column"><style:table-column-properties style:column-width="2.258cm"/></style:style>' +
      '<style:style style:name="co2" style:family="table-column"><style:table-column-properties style:column-width="1in"/></style:style>' +
      '<style:style style:name="ro1" style:family="table-row"><style:table-row-properties style:row-height="0.178in" style:use-optimal-row-height="true"/></style:style>' +
      '<style:style style:name="ro2" style:family="table-row"><style:table-row-properties style:row-height="0.5in" style:use-optimal-row-height="false"/></style:style>' +
      '<number:date-style style:name="N37"><number:day number:style="long"/><number:text>.</number:text><number:month number:style="long"/><number:text>.</number:text><number:year number:style="long"/></number:date-style>' +
      '<number:number-style style:name="N2P0" style:volatile="true"><number:number number:decimal-places="2" number:min-decimal-places="2" number:min-integer-digits="1" number:grouping="true"/></number:number-style>' +
      '<number:number-style style:name="N2"><style:text-properties fo:color="#ff0000"/><number:text>-</number:text><number:number number:decimal-places="2" number:min-decimal-places="2" number:min-integer-digits="1" number:grouping="true"/><style:map style:condition="value()&gt;=0" style:apply-style-name="N2P0"/></number:number-style>' +
      '<style:style style:name="ce1" style:family="table-cell" style:parent-style-name="Default" style:data-style-name="N37"/>' +
      '<style:style style:name="ce2" style:family="table-cell" style:parent-style-name="Default"><style:text-properties fo:font-weight="bold"/></style:style>' +
      '<style:style style:name="ce3" style:family="table-cell" style:parent-style-name="Default" style:data-style-name="N2"/>' +
      '<style:style style:name="ce4" style:family="table-cell" style:parent-style-name="Default"><style:table-cell-properties fo:background-color="#c0c0c0"/></style:style>' +
      '</office:automatic-styles>' +
      '<office:body><office:spreadsheet>' +
      '<table:calculation-settings><table:null-date table:date-value="1899-12-30"/></table:calculation-settings>' +
      '<table:table table:name="Data">' +
      '<table:table-column table:style-name="co1" table:default-cell-style-name="Default"/>' +
      '<table:table-column table:style-name="co2" table:number-columns-repeated="2" table:default-cell-style-name="Default"/>' +
      '<table:table-column table:style-name="co1" table:number-columns-repeated="1021" table:default-cell-style-name="Default"/>' +
      '<table:table-row table:style-name="ro1">' +
      '<table:table-cell table:style-name="ce2" office:value-type="string" calcext:value-type="string"><text:p>Name</text:p></table:table-cell>' +
      '<table:table-cell office:value-type="string"><text:p>a<text:s/> b<text:s text:c="2"/>c<text:span>d</text:span>e<text:tab/>f</text:p></table:table-cell>' +
      '<table:table-cell table:number-columns-spanned="2" table:number-rows-spanned="2" office:value-type="string"><text:p>merged</text:p></table:table-cell>' +
      '<table:covered-table-cell/>' +
      '<table:table-cell table:number-columns-repeated="1019"/></table:table-row>' +
      '<table:table-row table:style-name="ro2">' +
      '<table:table-cell table:style-name="ce1" office:value-type="date" office:date-value="2023-03-05"><text:p>05.03.2023</text:p></table:table-cell>' +
      '<table:table-cell office:value-type="float" office:value="5" table:number-columns-repeated="2"><text:p>5</text:p></table:table-cell>' +
      '<table:covered-table-cell table:number-columns-repeated="1"/>' +
      '<table:table-cell table:number-columns-repeated="1020"/></table:table-row>' +
      '<table:table-row table:style-name="ro1" table:number-rows-repeated="3">' +
      '<table:table-cell table:formula="of:=[.B2]*2+[$Other.A1]" office:value-type="float" office:value="99"><text:p>99</text:p></table:table-cell>' +
      '<table:table-cell table:style-name="ce3" office:value-type="float" office:value="-1234.5"><text:p>-1,234.50</text:p></table:table-cell>' +
      '<table:table-cell table:formula="of:=SUM([$S1.A1:$S2.A2])" office:value-type="float" office:value="17"><text:p>17</text:p></table:table-cell>' +
      '<table:table-cell table:number-columns-repeated="1021"/></table:table-row>' +
      '<table:table-row table:style-name="ro1" table:number-rows-repeated="1048570"><table:table-cell table:number-columns-repeated="1024"/></table:table-row>' +
      '</table:table>' +
      '<table:table table:name="Other"><table:table-column table:number-columns-repeated="16384"/>' +
      '<table:table-row><table:table-cell office:value-type="float" office:value="10"><text:p>10</text:p><office:annotation><dc:creator>me</dc:creator><text:p>hi</text:p><text:p>there</text:p></office:annotation></table:table-cell>' +
      '<table:table-cell office:value-type="time" office:time-value="PT36H30M00S"><text:p>36:30:00</text:p></table:table-cell>' +
      '<table:table-cell office:value-type="boolean" office:boolean-value="true"><text:p>TRUE</text:p></table:table-cell>' +
      '<table:table-cell office:value-type="percentage" office:value="0.25"><text:p>25%</text:p></table:table-cell>' +
      '<table:table-cell table:style-name="ce4" table:number-columns-repeated="16380"/></table:table-row>' +
      '<table:table-row table:number-rows-repeated="1048575"><table:table-cell table:style-name="ce4" table:number-columns-repeated="16384"/></table:table-row>' +
      '<table:shapes><draw:frame><draw:object/></draw:frame></table:shapes>' +
      '</table:table>' +
      '<table:named-expressions><table:named-range table:name="Price" table:base-cell-address="$Data.$B$2" table:cell-range-address="$Data.$B$2:.$C$2"/></table:named-expressions>' +
      '<table:content-validations/>' +
      '</office:spreadsheet></office:body>';
    const settings = '<?xml version="1.0" encoding="UTF-8"?><office:document-settings ' + NSDECL + '><office:settings><config:config-item-set config:name="ooo:view-settings"><config:config-item-map-indexed config:name="Views"><config:config-item-map-entry>' +
      '<config:config-item-map-named config:name="Tables"><config:config-item-map-entry config:name="Data"><config:config-item config:name="HorizontalSplitMode" config:type="short">0</config:config-item><config:config-item config:name="VerticalSplitMode" config:type="short">2</config:config-item><config:config-item config:name="VerticalSplitPosition" config:type="int">1</config:config-item></config:config-item-map-entry></config:config-item-map-named>' +
      '<config:config-item config:name="ActiveTable" config:type="string">Other</config:config-item></config:config-item-map-entry></config:config-item-map-indexed></config:config-item-set></office:settings></office:document-settings>';
    const t0 = Date.now();
    const wb = OX.ODS.read(pkg(content, [{ name: 'settings.xml', data: settings }]));
    const ms = Date.now() - t0;
    T.ok(ms < 2000, 'huge repeats parse fast (' + ms + 'ms)');
    const d = wb.sheets[0], o = wb.sheets[1];
    T.ok(d.cells.size < 50, 'trailing repeats not expanded (' + d.cells.size + ' cells)');
    T.ok(o.cells.size < 50, 'styled huge runs not expanded (' + o.cells.size + ' cells)');
    T.ok(wb.importWarnings.some(function (w) { return /Formatting on .* empty cells/.test(w); }), 'capped formatting is reported');
    T.eq(valAt(wb, 0, 'A1'), 'Name');
    T.ok(cellAt(wb, 0, 'A1').s && cellAt(wb, 0, 'A1').s.b, 'bold style');
    T.eq(valAt(wb, 0, 'B1'), 'a  b  cde\tf', 'text:s / span / tab (mixed content order)');
    T.eq(valAt(wb, 0, 'C1'), 'merged');
    T.eq(JSON.stringify(d.merges), JSON.stringify([{ r1: 0, c1: 2, r2: 1, c2: 3 }]), 'span -> merge');
    T.eq(valAt(wb, 0, 'A2'), OX.dateToSerial(2023, 3, 5), 'date value');
    T.eq(cellAt(wb, 0, 'A2').s.nf, 'dd.mm.yyyy', 'date style -> nf');
    T.eq(valAt(wb, 0, 'B2'), 5, 'repeated content cell expanded'); T.eq(valAt(wb, 0, 'C2'), 5);
    T.eq(d.rowHeights.get(1), 48, 'custom row height');
    T.ok(!d.rowHeights.has(0), 'optimal row height ignored');
    T.eq(d.colWidths.get(0), Math.round(2.258 / 2.54 * 96), 'col width cm');
    T.eq(d.colWidths.get(1), 96, 'col width in'); T.eq(d.colWidths.get(2), 96, 'repeated col width');
    for (let r = 2; r <= 4; r++) T.eq(d.getInput(r, 0), '=B' + (r) + '*2+Other!A' + (r - 1), 'repeated formula row keeps relative refs ' + r);
    T.eq(valAt(wb, 0, 'A3'), 20, 'formula recalculated (5*2+10)');
    T.eq(valAt(wb, 0, 'A5'), -2469, 'translated formula row 5 (=B5*2+Other!A3)');
    T.eq(valAt(wb, 0, 'B3'), -1234.5, 'negative number');
    T.eq(cellAt(wb, 0, 'B3').s.nf, '#,##0.00;[Red]"-"#,##0.00'.replace('"-"', '-'), 'style:map -> sections: ' + cellAt(wb, 0, 'B3').s.nf);
    T.eq(valAt(wb, 0, 'C3'), 17, '3D formula keeps cached value');
    T.ok(wb.importWarnings.some(function (w) { return /3D references/.test(w); }), '3D formula warned');
    T.eq(cellAt(wb, 1, 'A1').n, 'hi\nthere', 'annotation (creator excluded)');
    T.eq(valAt(wb, 1, 'B1'), 1.5 + 0.5 / 24, 'time > 24h', 1e-9);
    T.eq(valAt(wb, 1, 'C1'), true, 'boolean');
    T.eq(valAt(wb, 1, 'D1'), 0.25, 'percentage');
    T.ok(wb.importWarnings.some(function (w) { return /drawings/.test(w); }), 'shapes warned');
    T.ok(wb.importWarnings.some(function (w) { return /validation/i.test(w); }), 'validations warned');
    T.eq(OX.Formula.toString(wb.lookupName('Price').ast), 'Data!$B$2:$C$2', 'named range');
    T.eq(d.freezeRows, 1, 'settings freeze rows'); T.eq(d.freezeCols, 0);
    T.eq(wb.activeSheet, 1, 'active table');
  });

  T.suite('ods: null-date 1904 + misc', function () {
    const content = '<office:automatic-styles><number:date-style style:name="N1"><number:year number:style="long"/><number:text>-</number:text><number:month number:style="long"/><number:text>-</number:text><number:day number:style="long"/></number:date-style>' +
      '<style:style style:name="ce1" style:family="table-cell" style:data-style-name="N1"/></office:automatic-styles>' +
      '<office:body><office:spreadsheet><table:calculation-settings><table:null-date table:date-value="1904-01-01"/></table:calculation-settings>' +
      '<table:table table:name="S"><table:table-row>' +
      '<table:table-cell table:style-name="ce1" office:value-type="float" office:value="0"><text:p>1904-01-01</text:p></table:table-cell>' +
      '<table:table-cell office:value-type="date" office:date-value="2020-02-29T12:00:00"><text:p>x</text:p></table:table-cell>' +
      '<table:table-cell office:value-type="string" calcext:value-type="error" office:string-value="#N/A"><text:p>#N/A</text:p></table:table-cell>' +
      '<table:table-cell table:formula="of:=FOO.BAR([.A1]" office:value-type="float" office:value="3"><text:p>3</text:p></table:table-cell>' +
      '</table:table-row></table:table></office:spreadsheet></office:body>';
    const wb = OX.ODS.read(pkg(content));
    T.eq(valAt(wb, 0, 'A1'), OX.dateToSerial(1904, 1, 1), 'null-date 1904 shifts date-formatted floats');
    T.eq(valAt(wb, 0, 'B1'), OX.dateToSerial(2020, 2, 29) + 0.5, 'date-time');
    T.eq(valAt(wb, 0, 'C1'), '#N/A', 'error cell');
    T.eq(valAt(wb, 0, 'D1'), 3, 'bad formula keeps cached value');
    T.ok(wb.importWarnings.some(function (w) { return /Formula not supported/.test(w); }), 'bad formula warned');
    let threw = false;
    try { OX.ODS.read(OX.Zip.write([{ name: 'mimetype', data: 'application/zip', store: true }])); } catch (e) { threw = true; }
    T.ok(threw, 'non-ODS rejected');
  });

  T.suite('ods: number format <-> data style', function () {
    const cases = ['0', '0.00', '#,##0', '#,##0.00', '0%', '0.00%', '$#,##0.00', 'm/d/yyyy', 'yyyy-mm-dd', 'mmm d, yyyy', 'dddd, mmmm d, yyyy', 'h:mm:ss', 'h:mm AM/PM', '[h]:mm:ss', 'mm:ss', '@', '0.00E+00', 'd-mmm-yy'];
    cases.forEach(function (nf) {
      const wb = T.wb({ A1: '45383.5625' });
      wb.tx('s', function () { wb.setStyle(wb.sheets[0], 0, 0, OX.Style.intern({ nf: nf })); });
      const rb = OX.ODS.read(OX.ODS.write(wb));
      const got = (cellAt(rb, 0, 'A1').s || {}).nf;
      T.eq(OX.NumFmt.format(valAt(rb, 0, 'A1'), got).text, OX.NumFmt.format(45383.5625, nf).text, 'display preserved for ' + nf + ' (got ' + got + ')');
    });
  });

  T.suite('ods: larger round trip performance', function () {
    const wb = OX.Workbook.create(1);
    const sh = wb.sheets[0];
    for (let r = 0; r < 20000; r++) {
      sh.cells.set(r * 16384, { v: r });
      sh.cells.set(r * 16384 + 1, { v: 'row ' + r });
      sh.cells.set(r * 16384 + 2, { f: OX.Formula.parse('A' + (r + 1) + '*2') });
    }
    wb.recalc();
    const t0 = Date.now();
    const bytes = OX.ODS.write(wb);
    const t1 = Date.now();
    const rb = OX.ODS.read(bytes);
    const t2 = Date.now();
    T.eq(rb.sheets[0].cells.size, 60000, 'cell count');
    T.eq(valAt(rb, 0, 'C20000'), 39998, 'last formula');
    print('  perf: ods write 60k cells ' + (t1 - t0) + 'ms (' + Math.round(bytes.length / 1024) + ' KB), read ' + (t2 - t1) + 'ms');
  });
})();
