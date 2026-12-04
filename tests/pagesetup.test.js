/* XLSX print settings (sheet.pageSetup): write/read round trips, element order, hand-written XML. */
(function () {
  'use strict';
  function full() {
    return {
      orientation: 'landscape', paper: 'a4', margins: { top: 1, bottom: 0.9, left: 0.5, right: 0.6, header: 0.4, footer: 0.35 },
      scale: 85, fitToPage: true, fitWidth: 1, fitHeight: 0,
      printArea: [{ r1: 0, c1: 0, r2: 19, c2: 3 }, { r1: 0, c1: 5, r2: 4, c2: 6 }],
      titleRows: { r1: 0, r2: 1 }, titleCols: { c1: 0, c2: 1 },
      rowBreaks: [10, 25], colBreaks: [4], gridlines: true, headings: true, centerH: true, centerV: false,
      header: { left: 'R&D report', center: '&[Tab]', right: 'Page &[Page] of &[Pages]' },
      footer: { left: '&[File]', center: '', right: '&[Date] &[Time] &[Path]' },
      pageOrder: 'overThenDown', firstPageNumber: 3
    };
  }
  function sheetXml(bytes, n) {
    const files = OX.Zip.read(bytes);
    return OX.Utf8.decode(files['xl/worksheets/sheet' + (n || 1) + '.xml']);
  }
  function wbXml(bytes) { return OX.Utf8.decode(OX.Zip.read(bytes)['xl/workbook.xml']); }
  function replacePart(bytes, name, text) {
    const files = OX.Zip.read(bytes);
    const list = Object.keys(files).map(function (k) { return { name: k, data: k === name ? OX.Utf8.encode(text) : files[k] }; });
    return OX.Zip.write(list);
  }
  function childNames(xml) {
    const doc = OX.XLSX.parseXml(xml);
    const ws = doc.c.find(function (x) { return x.n === 'worksheet'; });
    return ws.c.map(function (x) { return x.n; });
  }

  T.suite('pageSetup: full round trip', function () {
    const wb = T.wb({ 'A1': 'x', 'B2': '2', 'My Sheet!A1': 'y' }, ['Sheet1', 'My Sheet']);
    wb.sheets[1].pageSetup = full();
    const bytes = OX.XLSX.write(wb);
    const back = OX.XLSX.read(bytes);
    T.eq(back.sheets[0].pageSetup, undefined, 'sheet without settings stays default');
    const ps = back.sheets[1].pageSetup;
    T.ok(!!ps, 'pageSetup read');
    T.eq(JSON.stringify(ps), JSON.stringify(full()), 'all fields round trip');
    T.eq(back.importWarnings.length, 0, 'no warnings');
    T.eq(back.names.size, 0, 'print names are not user names');
  });

  T.suite('pageSetup: element order and XML', function () {
    const wb = T.wb({ 'A1': 'x', 'A2': 'y' });
    const sh = wb.sheets[0];
    sh.tabColor = '#FF0000';
    sh.merges.push({ r1: 3, c1: 0, r2: 3, c2: 2 });
    sh.validations.push({ ranges: [{ r1: 0, c1: 0, r2: 1, c2: 0 }], type: 'list', f1: '"a,b"', allowBlank: true, showDropdown: true });
    wb.tx('n', function () { wb.setNote(sh, 0, 0, 'note'); });
    sh.pageSetup = full();
    const xml = sheetXml(OX.XLSX.write(wb));
    const order = childNames(xml);
    const want = ['sheetPr', 'dimension', 'sheetViews', 'sheetFormatPr', 'sheetData', 'mergeCells', 'dataValidations', 'printOptions', 'pageMargins', 'pageSetup', 'headerFooter', 'rowBreaks', 'colBreaks', 'legacyDrawing'];
    const filtered = order.filter(function (n) { return want.indexOf(n) >= 0; });
    T.eq(filtered.join(','), want.join(','), 'CT_Worksheet order');
    T.ok(/<sheetPr><tabColor rgb="FFFF0000"\/><pageSetUpPr fitToPage="1"\/><\/sheetPr>/.test(xml), 'sheetPr children order');
    T.ok(xml.indexOf('<oddHeader>&amp;LR&amp;&amp;D report&amp;C&amp;A&amp;RPage &amp;P of &amp;N</oddHeader>') >= 0, 'header codes and escaped literal &');
    T.ok(xml.indexOf('<brk id="10" max="16383" man="1"/>') >= 0, 'row break');
    T.ok(xml.indexOf('<colBreaks count="1" manualBreakCount="1"><brk id="4" max="1048575" man="1"/></colBreaks>') >= 0, 'col break');
    const w = wbXml(OX.XLSX.write(wb));
    T.ok(w.indexOf('<definedName name="_xlnm.Print_Area" localSheetId="0">Sheet1!$A$1:$D$20,Sheet1!$F$1:$G$5</definedName>') >= 0, 'print area name');
    T.ok(w.indexOf('<definedName name="_xlnm.Print_Titles" localSheetId="0">Sheet1!$A:$B,Sheet1!$1:$2</definedName>') >= 0, 'print titles name');
  });

  T.suite('pageSetup: defaults not emitted', function () {
    const wb = T.wb({ 'A1': 'x' });
    const bytes = OX.XLSX.write(wb);
    const xml = sheetXml(bytes);
    T.ok(xml.indexOf('<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>') >= 0, 'default margins kept');
    T.ok(!/printOptions|<pageSetup|headerFooter|rowBreaks|colBreaks|pageSetUpPr/.test(xml), 'no print elements');
    T.ok(!/_xlnm\.Print/.test(wbXml(bytes)), 'no print names');
    T.eq(OX.XLSX.read(bytes).sheets[0].pageSetup, undefined, 'reads back as default');
  });

  T.suite('pageSetup: titles rows-only / cols-only, single area, quoted sheet', function () {
    const wb = T.wb({ 'A1': 'x' }, ["Bob's Data"]);
    const ps = full();
    ps.titleCols = null; ps.printArea = [{ r1: 2, c1: 1, r2: 9, c2: 4 }]; ps.fitToPage = false; ps.fitWidth = 1; ps.fitHeight = 1;
    wb.sheets[0].pageSetup = ps;
    let bytes = OX.XLSX.write(wb);
    T.ok(wbXml(bytes).indexOf("'Bob''s Data'!$1:$2</definedName>") >= 0, 'quoted sheet name in titles');
    let back = OX.XLSX.read(bytes).sheets[0].pageSetup;
    T.eq(JSON.stringify(back.titleRows), '{"r1":0,"r2":1}', 'rows-only titles');
    T.eq(back.titleCols, null, 'no title cols');
    T.eq(JSON.stringify(back.printArea), '[{"r1":2,"c1":1,"r2":9,"c2":4}]', 'single area');
    T.eq(back.fitToPage, false, 'fitToPage off');
    T.ok(!/fitToWidth/.test(sheetXml(bytes)), 'fitTo attrs omitted when not fitting');
    ps.titleRows = null; ps.titleCols = { c1: 2, c2: 2 };
    bytes = OX.XLSX.write(wb);
    back = OX.XLSX.read(bytes).sheets[0].pageSetup;
    T.eq(JSON.stringify(back.titleCols), '{"c1":2,"c2":2}', 'cols-only titles');
    T.eq(back.titleRows, null, 'no title rows');
  });

  T.suite('pageSetup: header/footer parsing', function () {
    const wb = T.wb({ 'A1': 'x' });
    const base = OX.XLSX.write(wb);
    const xml = sheetXml(base).replace(/<pageMargins[^>]*\/>/,
      '<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>' +
      '<headerFooter differentFirst="1"><oddHeader>&amp;L&amp;"Arial,Bold"&amp;14Sales &amp;&amp; Costs&amp;C&amp;KFF0000&amp;BPage &amp;P&amp;R&amp;D</oddHeader>' +
      '<oddFooter>Plain &amp;F</oddFooter><firstHeader>First</firstHeader></headerFooter>');
    const back = OX.XLSX.read(replacePart(base, 'xl/worksheets/sheet1.xml', xml));
    const ps = back.sheets[0].pageSetup;
    T.eq(JSON.stringify(ps.header), JSON.stringify({ left: 'Sales & Costs', center: 'Page &[Page]', right: '&[Date]' }), 'header sections, codes, formatting stripped');
    T.eq(JSON.stringify(ps.footer), JSON.stringify({ left: '', center: 'Plain &[File]', right: '' }), 'footer without section code -> center');
    T.eq(back.importWarnings.length, 2, 'formatting + first-page warnings: ' + back.importWarnings.join(' | '));
  });

  T.suite('pageSetup: hand-written XML (fitToPage, missing fitToWidth, breaks, paper)', function () {
    const wb = T.wb({ 'A1': 'x' });
    const base = OX.XLSX.write(wb);
    let xml = sheetXml(base).replace('<dimension', '<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><dimension')
      .replace(/<pageMargins[^>]*\/>/, '<printOptions gridLines="1" verticalCentered="true"/><pageMargins left="0.25" right="0.25" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>' +
        '<pageSetup paperSize="5" orientation="landscape" fitToHeight="0" r:id="rId9"/>' +
        '<rowBreaks count="3" manualBreakCount="2"><brk id="20" max="16383" man="1"/><brk id="5" max="16383" man="1"/><brk id="30" max="16383"/></rowBreaks>');
    let ps = OX.XLSX.read(replacePart(base, 'xl/worksheets/sheet1.xml', xml)).sheets[0].pageSetup;
    T.eq(ps.fitToPage, true, 'fitToPage');
    T.eq(ps.fitWidth, 1, 'missing fitToWidth means 1');
    T.eq(ps.fitHeight, 0, 'fitToHeight 0 = automatic');
    T.eq(ps.paper, 'legal', 'paper code 5');
    T.eq(ps.orientation, 'landscape', 'orientation');
    T.eq(ps.margins.left, 0.25, 'margin');
    T.eq(ps.gridlines && ps.centerV && !ps.headings, true, 'print options');
    T.eq(ps.rowBreaks.join(','), '5,20', 'manual breaks only, sorted');
    T.eq(ps.scale, 100, 'scale default');
    // unknown paper code
    xml = sheetXml(base).replace(/<pageMargins[^>]*\/>/, '<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/><pageSetup paperSize="66" orientation="portrait"/>');
    const wb2 = OX.XLSX.read(replacePart(base, 'xl/worksheets/sheet1.xml', xml));
    T.eq(wb2.sheets[0].pageSetup, undefined, 'unknown paper -> letter (default) -> no setup');
    T.eq(wb2.importWarnings.length, 1, 'unknown paper warning');
    // print area via workbook.xml defined names
    const wx = wbXml(base).replace('<calcPr', '<definedNames><definedName name="_xlnm.Print_Titles" localSheetId="0">Sheet1!$1:$1,Sheet1!$A:$A</definedName>' +
      '<definedName name="_xlnm.Print_Area" localSheetId="0">Sheet1!$B$2:$C$9</definedName><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">Sheet1!$A$1:$A$2</definedName></definedNames><calcPr');
    const wb3 = OX.XLSX.read(replacePart(base, 'xl/workbook.xml', wx));
    ps = wb3.sheets[0].pageSetup;
    T.eq(JSON.stringify([ps.printArea, ps.titleRows, ps.titleCols]), '[[{"r1":1,"c1":1,"r2":8,"c2":2}],{"r1":0,"r2":0},{"c1":0,"c2":0}]', 'names from workbook.xml');
    T.eq(wb3.importWarnings.length, 0, 'no warnings for print names');
  });

  T.suite('pageSetup: native format round trip', function () {
    const wb = T.wb({ 'A1': 'x' });
    wb.sheets[0].pageSetup = full();
    const back = OX.Native.deserialize(OX.Native.serialize(wb));
    T.eq(JSON.stringify(back.sheets[0].pageSetup), JSON.stringify(full()), '.osheet keeps pageSetup');
  });
})();
