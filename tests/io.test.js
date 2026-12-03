/* I/O tests: zip/deflate, XML, CSV, native format, XLSX round trips, performance. Run: ./tests/run.sh tests/io.test.js */
(function () {
  'use strict';
  function bytesEq(a, b) { if (a.length !== b.length) return false; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false; return true; }
  // Deterministic test data (identical generator in Python produced the reference deflate streams below)
  function genText() {
    let s = '';
    for (let i = 0; i < 120; i++) s += '<row r="' + (i + 1) + '"><c r="A' + (i + 1) + '" t="s"><v>' + (i % 7) + '</v></c></row>\n';
    const a = Array.from(OX.Utf8.encode(s));
    let x = 12345;
    for (let i = 0; i < 1500; i++) { x = (Math.imul(x, 1103515245) + 12345) & 0x7fffffff; a.push((x >>> 16) & 255); }
    return new Uint8Array(a.concat(Array.from(OX.Utf8.encode('héllo wörld ✓ 𝄞 '.repeat(40)))));
  }
  // zlib.compressobj(level, DEFLATED, -15[, strategy]) outputs: stored (level 0), fixed (Z_FIXED), dynamic (level 9),
  // multi = stored block + fixed block (full flush) + level-1 dynamic stream
  const STREAMS = {
    stored: 'AScA2P9IZWxsbywgaGVsbG8sIGhlbGxvIHdvcmxkISBhYmNhYmNhYmNhYmM=',
    fixed: '80jNycnXUchAohTK84tyUhQVEpOS4QgA',
    dynamic: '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',
    multi: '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',
  };
  const SMALL = 'Hello, hello, hello world! abcabcabcabc';

  T.suite('utf8 & base64', function () {
    const s = 'aé✓𝄞\u0000z';
    T.eq(OX.Utf8.decode(OX.Utf8.encode(s)), s, 'utf8 roundtrip');
    T.eq(Array.from(OX.Utf8.encode('é')).join(','), '195,169');
    T.eq(OX.Utf8.decode(new Uint8Array([0xEF, 0xBB, 0xBF, 65])), 'A', 'BOM stripped');
    T.eq(OX.Utf8.decode(new Uint8Array([0xFF, 65])), '\uFFFDA', 'invalid byte -> U+FFFD');
    T.eq(OX.Base64.encode(OX.Utf8.encode('Man')), 'TWFu');
    T.eq(OX.Base64.encode(OX.Utf8.encode('Ma')), 'TWE=');
    T.eq(OX.Base64.encode(OX.Utf8.encode('M')), 'TQ==');
    T.eq(OX.Utf8.decode(OX.Base64.decode('TWFu\nTWE=')), 'ManMa');
    const big = genText();
    T.ok(bytesEq(OX.Base64.decode(OX.Base64.encode(big)), big), 'base64 binary roundtrip');
    const long = 'x'.repeat(300000) + '✓';
    T.eq(OX.Utf8.decode(OX.Utf8.encode(long)).length, long.length, 'long string decode (chunked)');
    const b = OX.Utf8.builder(); b.push('ab'); b.pushBytes(new Uint8Array([99])); b.push('✓');
    T.eq(OX.Utf8.decode(b.toBytes()), 'abc✓', 'builder');
  });

  T.suite('crc32 & inflate known streams', function () {
    T.eq(OX.Zip.crc32(OX.Utf8.encode('123456789')), 0xCBF43926, 'crc32 check value');
    const text = genText();
    T.eq(OX.Zip.crc32(text), 1960060203, 'generator matches python');
    const small = OX.Utf8.encode(SMALL);
    T.ok(bytesEq(OX.Zip.inflateRaw(OX.Base64.decode(STREAMS.stored)), small), 'stored block');
    T.ok(bytesEq(OX.Zip.inflateRaw(OX.Base64.decode(STREAMS.fixed)), small), 'fixed huffman block');
    T.ok(bytesEq(OX.Zip.inflateRaw(OX.Base64.decode(STREAMS.dynamic)), text), 'dynamic huffman block');
    const all = new Uint8Array(small.length * 2 + text.length);
    all.set(small, 0); all.set(small, small.length); all.set(text, small.length * 2);
    T.ok(bytesEq(OX.Zip.inflateRaw(OX.Base64.decode(STREAMS.multi)), all), 'multi-block stream (stored+fixed+dynamic)');
    T.ok(bytesEq(OX.Zip.inflateRaw(OX.Base64.decode(STREAMS.dynamic), 10), text), 'output buffer growth');
    let threw = false;
    try { OX.Zip.inflateRaw(new Uint8Array([0xFF, 0xFF, 0xFF])); } catch (e) { threw = true; }
    T.ok(threw, 'corrupt stream throws');
  });

  T.suite('deflate roundtrip', function () {
    const cases = [new Uint8Array(0), new Uint8Array([7]), OX.Utf8.encode('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), genText()];
    const rep = []; for (let i = 0; i < 40000; i++) rep.push('<c r="A' + i + '"><v>' + (i % 13) * 1.5 + '</v></c>');
    cases.push(OX.Utf8.encode(rep.join('')));
    const rnd = new Uint8Array(100000); let x = 1; for (let i = 0; i < rnd.length; i++) { x = (Math.imul(x, 1103515245) + 12345) & 0x7fffffff; rnd[i] = x >>> 23; }
    cases.push(rnd);
    const z = new Uint8Array(200000); cases.push(z); // long runs of a single byte (max-length matches)
    [0, 1, 6, 9].forEach(function (lv) {
      cases.forEach(function (c, i) {
        const d = OX.Zip.deflateRaw(c, lv);
        T.ok(bytesEq(OX.Zip.inflateRaw(d, c.length), c), 'deflate level ' + lv + ' case ' + i);
      });
    });
    const xml = cases[4];
    T.ok(OX.Zip.deflateRaw(xml, 6).length < xml.length / 4, 'XML compresses well');
  });

  T.suite('zip container', function () {
    const text = genText();
    const files = [{ name: 'a.txt', data: 'hello' }, { name: 'dir/ünï.bin', data: text }, { name: 'empty', data: new Uint8Array(0) }];
    [false, true].forEach(function (z64) {
      const z = OX.Zip.write(files, { zip64: z64 });
      const r = OX.Zip.read(z);
      T.eq(Object.keys(r).join('|'), 'a.txt|dir/ünï.bin|empty', 'names zip64=' + z64);
      T.eq(OX.Utf8.decode(r['a.txt']), 'hello');
      T.ok(bytesEq(r['dir/ünï.bin'], text), 'binary entry');
      T.eq(r.empty.length, 0);
      const lazy = OX.Zip.read(z.buffer, { lazy: true });
      T.ok(bytesEq(lazy['dir/ünï.bin'], text), 'lazy entry (ArrayBuffer input)');
    });
    const st = OX.Zip.read(OX.Zip.write(files, { level: 0 }));
    T.ok(bytesEq(st['dir/ünï.bin'], text), 'stored entries');
  });

  T.suite('xml parser', function () {
    const x = OX.XLSX.parseXml('<?xml version="1.0"?>\n<!DOCTYPE x [<!ENTITY a "b">]><x:root xmlns:x="u" a=\'1\' b="&lt;&amp;&#65;&#x42;&quot;"><!-- c --><x:t xml:space="preserve"> a &gt; b </x:t><e/><d><![CDATA[<raw>&amp;]]></d><u>✓𝄞</u></x:root>');
    const root = x.c[0];
    T.eq(root.n, 'root'); T.eq(root.q, 'x:root');
    T.eq(root.a.a, '1'); T.eq(root.a.b, '<&AB"');
    T.eq(root.c.map(function (c) { return c.n; }).join(','), 't,e,d,u');
    T.eq(root.c[0].t, ' a > b ');
    T.eq(root.c[2].t, '<raw>&amp;');
    T.eq(root.c[3].t, '✓𝄞');
    const got = [];
    const doc = OX.XLSX.parseXml('<w><sheetData><row r="1"><c/></row><row r="2"/></sheetData><after/></w>', { stream: { parent: 'sheetData', name: 'row', fn: function (r, stack) { got.push(r.a.r + ':' + r.c.length + ':' + stack[1].n); } } });
    T.eq(got.join(' '), '1:1:w 2:0:w', 'streamed rows');
    T.eq(doc.c[0].c[0].c.length, 0, 'streamed rows not retained');
    T.eq(doc.c[0].c[1].n, 'after');
  });

  T.suite('csv', function () {
    const P = function (s, o) { return JSON.stringify(OX.CSV.parse(s, o)); };
    T.eq(P('a,b,c\r\n1,2,3\r\n'), '[["a","b","c"],["1","2","3"]]', 'CRLF');
    T.eq(P('a,b\n1,2'), '[["a","b"],["1","2"]]', 'LF, no trailing newline');
    T.eq(P('a,b\r1,2\r'), '[["a","b"],["1","2"]]', 'CR');
    T.eq(P('"a,1","b ""q""","multi\nline"\nx,,'), '[["a,1","b \\"q\\"","multi\\nline"],["x","",""]]', 'quoting');
    T.eq(P('\uFEFFh1,h2\n1,2'), '[["h1","h2"],["1","2"]]', 'BOM');
    T.eq(P('a;b;c\n1;2,5;3'), '[["a","b","c"],["1","2,5","3"]]', 'semicolon detect');
    T.eq(P('a\tb\n1\t2'), '[["a","b"],["1","2"]]', 'tab detect');
    T.eq(P('a|b\n1|2'), '[["a","b"],["1","2"]]', 'pipe detect');
    T.eq(P('a,b\n\n1,2'), '[["a","b"],[""],["1","2"]]', 'blank line kept');
    T.eq(P(''), '[]', 'empty');
    T.eq(P('"unterminated,x'), '[["unterminated,x"]]', 'unterminated quote');
    T.eq(P('x;y', { delimiter: ',' }), '[["x;y"]]', 'explicit delimiter');
    T.eq(JSON.stringify(OX.CSV.parse(OX.Utf8.encode('\uFEFFé,"✓,x"\r\nb,c'))), '[["é","✓,x"],["b","c"]]', 'bytes input');
    const rows = [['a', 'b,c', 'say "hi"'], ['line\nbreak', '', 'x'], [1, true, null]];
    const s = OX.CSV.stringify(rows);
    T.eq(s, 'a,"b,c","say ""hi"""\r\n"line\nbreak",,x\r\n1,TRUE,\r\n', 'stringify');
    T.eq(JSON.stringify(OX.CSV.parse(s)), JSON.stringify([['a', 'b,c', 'say "hi"'], ['line\nbreak', '', 'x'], ['1', 'TRUE', '']]), 'roundtrip');
    T.eq(OX.CSV.stringify([['a;b', 'c']], ';'), '"a;b";c\r\n');
    T.eq(OX.Utf8.decode(OX.CSV.toBytes([['é', 1]], ',', { bom: true })), 'é,1\r\n', 'toBytes with BOM');
    // load into sheet: typed like user input, single undo step
    const wb = T.wb({});
    const sh = wb.sheets[0];
    wb.undoStack = [];
    OX.CSV.loadIntoSheet(wb, sh, OX.CSV.parse('name,amount,date,flag,pct\nWidget,"1,234.5",1/15/2024,TRUE,50%\n007,=1+1,,x,'));
    T.eq(T.val(wb, 'B2'), 1234.5); T.eq(T.val(wb, 'C2'), OX.dateToSerial(2024, 1, 15)); T.eq(T.val(wb, 'D2'), true);
    T.eq(T.val(wb, 'E2'), 0.5); T.eq(T.val(wb, 'A3'), 7); T.eq(T.val(wb, 'B3'), 2); T.eq(T.val(wb, 'A1'), 'name');
    T.ok(sh.getCell(1, 2).s && OX.NumFmt.isDateFormat(sh.getCell(1, 2).s.nf), 'date format applied');
    T.eq(wb.undoStack.length, 1, 'one undo step');
    T.eq(JSON.stringify(OX.CSV.sheetToRows(sh)[1]), JSON.stringify(['Widget', '1,234.50', '1/15/2024', 'TRUE', '50%']), 'formatted export');
    T.eq(JSON.stringify(OX.CSV.sheetToRows(sh, { raw: true })[1]), JSON.stringify(['Widget', '1234.5', '45306', 'TRUE', '0.5']), 'raw export');
  });

  function sampleWorkbook() {
    const wb = T.wb({
      A1: 'Name', B1: 'Qty', C1: 'Price', D1: 'Total', E1: 'When',
      A2: 'Apple', B2: '3', C2: '1.25', D2: '=B2*C2', E2: '1/15/2024',
      A3: 'Pear', B3: '5', C3: '0.8', D3: '=B3*C3', E3: '12:30',
      A4: "'00042", B4: 'TRUE', C4: '#N/A', D4: '=SUM(D2:D3)', E4: '=XLOOKUP("Pear",A2:A3,B2:B3)',
      A5: 'multi\nline  text', B5: '=SEQUENCE(2,2)', D5: '=IFERROR(1/0,"div")', E5: '=LET(x,2,x*3)',
      F1: '=TEXTJOIN("-",TRUE,A2:A3)', F2: '=Data!A1&"!"', F3: '=MyTotal*2', F4: '=_x0041_', F5: '=1e300*1e300',
      'Data!A1': 'other', 'Data!B1': '=SUM(Sheet1!B2:B3)', 'Data!A2': '=LocalN'
    }, ['Sheet1', 'Data']);
    const sh = wb.sheets[0], d = wb.sheets[1];
    wb.tx('style', function () {
      wb.setStyle(sh, 0, 0, OX.Style.intern({ b: true, i: true, u: true, st: true, font: 'Arial', sz: 14, color: '#FF0000', fill: '#FFFF00', ha: 'center', va: 'middle', wrap: true }));
      wb.setStyle(sh, 1, 2, OX.Style.intern({ nf: '$#,##0.00', bt: { s: 'thin', c: '#000000' }, bb: { s: 'double', c: '#0000FF' }, bl: { s: 'dashed', c: '#00FF00' }, br: { s: 'thick', c: '#FF00FF' } }));
      wb.setStyle(sh, 2, 2, OX.Style.intern({ nf: '0.000%', ind: 2, ha: 'left', rot: 45 }));
      wb.setStyle(sh, 3, 2, OX.Style.intern({ rot: -30, va: 'top', ha: 'right' }));
      wb.setNote(sh, 0, 1, 'Quantity note\nline 2');
      wb.setNote(d, 0, 0, 'data note');
      wb.defineName('MyTotal', 'Sheet1!$D$4');
      wb.defineName('LocalN', 'Data!$A$1', 'Data');
    });
    sh.colWidths.set(0, 150); sh.colWidths.set(4, 90); sh.rowHeights.set(4, 45);
    sh.hiddenRows.add(9); sh.hiddenCols.add(7);
    sh.merges.push({ r1: 6, c1: 0, r2: 7, c2: 2 });
    sh.freezeRows = 1; sh.freezeCols = 1;
    sh.tabColor = '#00B050'; d.showGrid = false;
    sh.autoFilter = { r1: 0, c1: 0, r2: 4, c2: 4, filters: { 0: { values: ['Apple', 'Pear', ''] } } };
    sh.validations.push({ ranges: [{ r1: 1, c1: 0, r2: 4, c2: 0 }], type: 'list', f1: '"Apple,Pear,Plum"', allowBlank: true, showDropdown: true, errorTitle: 'Bad', error: 'Pick one' });
    sh.validations.push({ ranges: [{ r1: 1, c1: 1, r2: 4, c2: 1 }], type: 'whole', op: 'between', f1: '0', f2: '100', allowBlank: false, showDropdown: true });
    sh.condFormats.push({ ranges: [{ r1: 1, c1: 3, r2: 3, c2: 3 }], type: 'cellIs', op: 'greaterThan', f1: '3', style: { fill: '#FFC7CE', color: '#9C0006' } });
    sh.condFormats.push({ ranges: [{ r1: 1, c1: 1, r2: 3, c2: 1 }], type: 'cellIs', op: 'between', f1: '1', f2: '4', style: { b: true } });
    sh.condFormats.push({ ranges: [{ r1: 1, c1: 0, r2: 3, c2: 0 }], type: 'expression', f1: 'LEN(A2)>4', style: { i: true } });
    sh.condFormats.push({ ranges: [{ r1: 1, c1: 2, r2: 3, c2: 2 }], type: 'colorScale', colors: ['#F8696B', '#FFEB84', '#63BE7B'] });
    sh.condFormats.push({ ranges: [{ r1: 1, c1: 1, r2: 3, c2: 1 }, { r1: 10, c1: 1, r2: 12, c2: 1 }], type: 'dataBar', color: '#638EC6' });
    sh.condFormats.push({ ranges: [{ r1: 1, c1: 0, r2: 3, c2: 0 }], type: 'containsText', text: 'pp', style: { u: true } });
    sh.condFormats.push({ ranges: [{ r1: 1, c1: 0, r2: 3, c2: 0 }], type: 'duplicate', style: { fill: '#EEEEEE' } });
    sh.condFormats.push({ ranges: [{ r1: 1, c1: 1, r2: 3, c2: 1 }], type: 'top10', rank: 2, bottom: true, percent: false, style: { st: true } });
    sh.condFormats.push({ ranges: [{ r1: 1, c1: 1, r2: 3, c2: 1 }], type: 'aboveAverage', below: true, style: { color: '#00FF00' } });
    sh.condFormats.push({ ranges: [{ r1: 1, c1: 1, r2: 3, c2: 1 }], type: 'blanks', style: { fill: '#000000' } });
    wb.props.title = 'Sample <&>'; wb.props.author = 'Tester';
    wb.activeSheet = 0;
    wb.recalc();
    return wb;
  }

  T.suite('native format roundtrip', function () {
    const wb = sampleWorkbook();
    const sh = wb.sheets[0];
    sh.charts.push({ type: 'bar', range: 'A1:B3', title: 'Chart', opts: { stacked: true, colors: ['#FF0000'] } });
    sh.custom = new Map([[1, new Set(['x'])]]);
    wb.calcMode = 'auto';
    const json = OX.Native.serialize(wb);
    T.ok(/^\{"format":"opensheet","version":1/.test(json), 'format header');
    JSON.parse(json); T.pass();
    [json, OX.Native.serializeBytes(wb)].forEach(function (input, pass) {
      const w2 = OX.Native.deserialize(input);
      const s2 = w2.sheets[0];
      T.eq(w2.sheets.map(function (s) { return s.name; }).join(','), 'Sheet1,Data', 'sheets ' + pass);
      ['A1', 'B2', 'C2', 'D2', 'D4', 'E2', 'E4', 'A4', 'B4', 'C4', 'D5', 'E5', 'F1', 'F2', 'F3', 'Data!B1', 'Data!A2'].forEach(function (a) {
        T.eq(T.val(w2, a), T.val(wb, a), 'value ' + a);
      });
      T.eq(s2.getInput(3, 0), "'00042", 'quote prefix');
      T.eq(s2.getInput(1, 3), '=B2*C2', 'formula text');
      T.ok(s2.getCell(0, 0).s === sh.getCell(0, 0).s, 'style interned identically');
      T.eq(s2.getCell(0, 1).n, 'Quantity note\nline 2', 'note');
      T.eq(JSON.stringify(s2.merges), JSON.stringify(sh.merges));
      T.eq(s2.colWidths.get(0), 150); T.eq(s2.rowHeights.get(4), 45); T.ok(s2.hiddenRows.has(9) && s2.hiddenCols.has(7));
      T.eq(s2.freezeRows, 1); T.eq(s2.tabColor, '#00B050'); T.eq(w2.sheets[1].showGrid, false);
      T.eq(JSON.stringify(s2.condFormats), JSON.stringify(sh.condFormats), 'cond formats');
      T.eq(JSON.stringify(s2.validations), JSON.stringify(sh.validations), 'validations');
      T.eq(JSON.stringify(s2.autoFilter), JSON.stringify(sh.autoFilter), 'autofilter');
      T.eq(JSON.stringify(s2.charts), JSON.stringify(sh.charts), 'charts');
      T.ok(s2.custom instanceof Map && s2.custom.get(1).has('x'), 'generic Map/Set props');
      T.eq(w2.props.title, 'Sample <&>');
      T.eq(w2.lookupName('LocalN', w2.sheets[1]).sheet, 'Data', 'scoped name');
      T.eq(T.val(w2, 'C4'), '#N/A', 'error value');
      T.ok(w2.sheets[1].wb === w2, 'sheet back-reference');
    });
    let threw = false;
    try { OX.Native.deserialize('{"format":"other"}'); } catch (e) { threw = true; }
    T.ok(threw, 'rejects foreign JSON');
    T.eq(OX.Native.EXTENSION, '.osheet');
  });

  T.suite('xlsx units', function () {
    let bad = 0;
    for (let px = 5; px <= 500; px++) if (OX.XLSX.widthToPx(OX.XLSX.pxToWidth(px)) !== px) bad++;
    T.eq(bad, 0, 'px -> width -> px identity');
    T.eq(OX.XLSX.pxToWidth(64), 9.140625);
    T.eq(OX.XLSX.widthToPx(8.43), 59);
    T.eq(OX.XLSX.astToXlsx(OX.Formula.parse('FILTER(A1:A3,A1:A3>1)+IFERROR(XLOOKUP(1,A:A,B:B),0)+SUMIFS(A:A,B:B,1)')),
      '_xlfn._xlws.FILTER(A1:A3,A1:A3>1)+IFERROR(_xlfn.XLOOKUP(1,A:A,B:B),0)+SUMIFS(A:A,B:B,1)');
    T.eq(OX.XLSX.astToXlsx(OX.Formula.parse('LET(x,1,y,x+1,LAMBDA(z,z*y)(x))'.replace('LAMBDA(z,z*y)(x)', 'x*y'))), '_xlfn.LET(_xlpm.x,1,_xlpm.y,_xlpm.x+1,_xlpm.x*_xlpm.y)');
    T.eq(OX.Formula.toString(OX.XLSX.xlsxToAst('_xlfn.LET(_xlpm.x,1,_xlfn.SINGLE(A1:A3)+_xlpm.x)')), 'LET(x,1,A1:A3+x)');
    T.eq(OX.XLSX.applyTint('#4472C4', 0.3999755851924192), '#8EA9DB', 'theme tint lighter');
    T.eq(OX.XLSX.applyTint('#FFFFFF', -0.1499984740745262), '#D9D9D9', 'theme tint darker');
    T.eq(OX.XLSX.applyTint('#4F81BD', 0.3999755851924192), '#95B3D7', 'Office 2007 accent1 lighter 40%');
    const near = function (a, b) { for (let i = 1; i < 7; i += 2) if (Math.abs(parseInt(a.substr(i, 2), 16) - parseInt(b.substr(i, 2), 16)) > 1) return false; return true; };
    T.ok(near(OX.XLSX.applyTint('#4472C4', -0.249977111117893), '#2F5597'), 'accent1 darker 25% (within 1/255)');
    T.ok(near(OX.XLSX.applyTint('#ED7D31', -0.249977111117893), '#C65911'), 'accent2 darker 25%');
  });

  T.suite('xlsx roundtrip', function () {
    const wb = sampleWorkbook();
    const bytes = OX.XLSX.write(wb);
    const files = OX.Zip.read(bytes);
    ['[Content_Types].xml', '_rels/.rels', 'docProps/app.xml', 'docProps/core.xml', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml',
      'xl/sharedStrings.xml', 'xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml', 'xl/comments1.xml', 'xl/drawings/vmlDrawing1.vml', 'xl/metadata.xml'].forEach(function (p) {
      T.ok(!!files[p], 'part ' + p);
    });
    const s1 = OX.Utf8.decode(files['xl/worksheets/sheet1.xml']);
    T.ok(s1.indexOf('<f>_xlfn.XLOOKUP("Pear",A2:A3,B2:B3)</f>') > 0, 'xlfn prefix written');
    T.ok(s1.indexOf('<f>_xlfn.LET(_xlpm.x,2,_xlpm.x*3)</f>') > 0, 'LET params prefixed');
    T.ok(/<c r="D2"[^>]*><f>B2\*C2<\/f><v>3\.75<\/v><\/c>/.test(s1), 'cached value');
    T.ok(/<c r="B5"[^>]*cm="1"><f t="array" ref="B5:C6">_xlfn.SEQUENCE\(2,2\)<\/f>/.test(s1), 'dynamic array');
    const w2 = OX.XLSX.read(bytes);
    T.eq(w2.importWarnings.length, 0, 'no warnings: ' + w2.importWarnings.join('; '));
    const s2 = w2.sheets[0], sh = wb.sheets[0];
    T.eq(w2.sheets.map(function (s) { return s.name; }).join(','), 'Sheet1,Data');
    ['A1', 'B2', 'C2', 'D2', 'D4', 'E2', 'E3', 'E4', 'A4', 'B4', 'C4', 'A5', 'D5', 'E5', 'F1', 'F2', 'F3', 'F5', 'B5', 'C6', 'Data!B1', 'Data!A2'].forEach(function (a) {
      T.eq(T.val(w2, a), T.val(wb, a), 'value ' + a);
    });
    for (let r = 0; r < 6; r++) for (let c = 0; c < 6; c++) {
      if (sh.getInput(r, c) !== s2.getInput(r, c)) T.fail('input ' + OX.addr(r, c) + ': ' + sh.getInput(r, c) + ' vs ' + s2.getInput(r, c));
      else T.pass();
      const a = sh.getCell(r, c), b = s2.getCell(r, c);
      const sa = JSON.stringify(a && a.s || null), sb = JSON.stringify(b && b.s || null);
      if (sa !== sb) T.fail('style ' + OX.addr(r, c) + ': ' + sa + ' vs ' + sb); else T.pass();
    }
    T.eq(s2.getCell(0, 1).n, 'Quantity note\nline 2', 'note'); T.eq(w2.sheets[1].getCell(0, 0).n, 'data note');
    T.eq(JSON.stringify(s2.merges), JSON.stringify(sh.merges), 'merges');
    T.eq(s2.colWidths.get(0), 150); T.eq(s2.colWidths.get(4), 90); T.eq(s2.rowHeights.get(4), 45);
    T.eq(s2.defaultColWidth, sh.defaultColWidth, 'default col width'); T.eq(s2.defaultRowHeight, sh.defaultRowHeight, 'default row height');
    T.ok(s2.hiddenCols.has(7), 'hidden col'); T.ok(s2.hiddenRows.has(9) || s2.filterHidden.has(9), 'hidden row');
    T.eq(s2.freezeRows, 1); T.eq(s2.freezeCols, 1); T.eq(s2.tabColor, '#00B050'); T.eq(w2.sheets[1].showGrid, false);
    T.eq(JSON.stringify(s2.autoFilter), JSON.stringify(sh.autoFilter), 'autofilter');
    T.eq(JSON.stringify(s2.validations), JSON.stringify(sh.validations), 'validations');
    const norm = function (o) { return JSON.stringify(o, Object.keys(o).concat(['r1', 'c1', 'r2', 'c2', 'fill', 'color', 'b', 'i', 'u', 'st']).sort()); };
    const cfs = s2.condFormats;
    T.eq(cfs.map(function (c) { return c.type; }).join(','), sh.condFormats.map(function (c) { return c.type; }).join(','), 'cf types');
    T.eq(norm(cfs[0]), norm(sh.condFormats[0]), 'cellIs cf');
    T.eq(cfs[1].f2, '4'); T.eq(cfs[2].f1, 'LEN(A2)>4');
    T.eq(cfs[3].colors.join(','), '#F8696B,#FFEB84,#63BE7B'); T.eq(cfs[3].cfvo[1].type, 'percentile');
    T.eq(cfs[4].color, '#638EC6'); T.eq(cfs[4].ranges.length, 2);
    T.eq(cfs[5].text, 'pp'); T.eq(cfs[7].rank, 2); T.eq(cfs[7].bottom, true); T.eq(cfs[8].below, true);
    T.eq(w2.lookupName('MyTotal').sheet, null); T.eq(OX.Formula.toString(w2.lookupName('MyTotal').ast), 'Sheet1!$D$4');
    T.eq(w2.lookupName('LocalN', w2.sheets[1]).sheet, 'Data', 'sheet-scoped name');
    T.eq(w2.props.title, 'Sample <&>'); T.eq(w2.props.author, 'Tester');
    // second generation is stable
    const w3 = OX.XLSX.read(OX.XLSX.write(w2));
    T.eq(OX.Native.serialize(w3).replace(/"created":"[^"]*",?/, ''), OX.Native.serialize(w2).replace(/"created":"[^"]*",?/, ''), 'write/read is idempotent');
  });

  // Build an .xlsx from hand-written parts (simulating other producers)
  function pack(parts) { return OX.Zip.write(Object.keys(parts).map(function (k) { return { name: k, data: parts[k] }; })); }
  const CTX = '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>';

  T.suite('xlsx import robustness', function () {
    const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
    const RELNS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const bytes = pack({
      '[Content_Types].xml': CTX,
      '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="R1" Type="' + RELNS + '/officeDocument" Target="/xl/wb.xml"/></Relationships>',
      'xl/wb.xml': '<x:workbook xmlns:x="' + NS + '" xmlns:rel="' + RELNS + '"><x:workbookPr date1904="1"/><x:bookViews><x:workbookView activeTab="1"/></x:bookViews><x:sheets>' +
        '<x:sheet name="One" sheetId="1" rel:id="a"/><x:sheet name="Two &amp; more" sheetId="7" rel:id="b"/></x:sheets>' +
        '<x:definedNames><x:definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">One!$A$1:$B$2</x:definedName><x:definedName name="Rate">0.07</x:definedName>' +
        '<x:definedName name="Loc" localSheetId="1">\'Two &amp; more\'!$A$1</x:definedName><x:definedName name="Ext">[1]Sheet1!$A$1</x:definedName></x:definedNames></x:workbook>',
      'xl/_rels/wb.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="a" Type="' + RELNS + '/worksheet" Target="/xl/worksheets/s1.xml"/>' +
        '<Relationship Id="b" Type="' + RELNS + '/worksheet" Target="worksheets/../worksheets/s2.xml"/>' +
        '<Relationship Id="c" Type="' + RELNS + '/styles" Target="styles.xml"/><Relationship Id="d" Type="' + RELNS + '/sharedStrings" Target="sst.xml"/>' +
        '<Relationship Id="e" Type="' + RELNS + '/theme" Target="theme/theme1.xml"/></Relationships>',
      'xl/theme/theme1.xml': '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements><a:clrScheme name="X">' +
        '<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>' +
        '<a:accent1><a:srgbClr val="112233"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2><a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4>' +
        '<a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink>' +
        '</a:clrScheme></a:themeElements></a:theme>',
      'xl/styles.xml': '<styleSheet xmlns="' + NS + '"><numFmts count="1"><numFmt numFmtId="170" formatCode="yyyy\\-mm\\-dd"/></numFmts>' +
        '<fonts><font><sz val="10"/><name val="Arial"/></font><font><b val="0"/><i/><sz val="10"/><color theme="4"/><name val="Arial"/></font></fonts>' +
        '<fills><fill><patternFill/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor theme="0" tint="-0.1499984740745262"/></patternFill></fill></fills>' +
        '<borders><border/><border><left style="mediumDashDot"><color indexed="10"/></left><bottom style="thin"/></border></borders>' +
        '<cellXfs><xf/><xf numFmtId="170"/><xf fontId="1" fillId="2" borderId="1" numFmtId="14"><alignment horizontal="centerContinuous" vertical="center" textRotation="135" wrapText="true"/></xf><xf numFmtId="49" quotePrefix="1"/></cellXfs>' +
        '<dxfs><dxf><font><b/></font><fill><patternFill><bgColor rgb="FFFFC7CE"/></patternFill></fill></dxf></dxfs></styleSheet>',
      'xl/sst.xml': '<sst xmlns="' + NS + '"><si><t>plain</t></si><si><r><t>rich </t></r><r><rPr><b/></rPr><t xml:space="preserve">text</t></r><rPh><t>ignored</t></rPh></si><si><t>a_x000D_b_x005F_x0041_</t></si></sst>',
      'xl/worksheets/s1.xml': '<x:worksheet xmlns:x="' + NS + '" xmlns:r="' + RELNS + '"><x:sheetPr><x:tabColor theme="4" tint="0.4"/></x:sheetPr>' +
        '<x:sheetViews><x:sheetView workbookViewId="0"><x:pane xSplit="2" ySplit="3" topLeftCell="C4" state="frozenSplit"/></x:sheetView></x:sheetViews>' +
        '<x:sheetFormatPr baseColWidth="10" defaultRowHeight="12.75"/><x:cols><x:col min="2" max="3" width="20" customWidth="1"/><x:col min="4" max="4" width="5" hidden="1"/></x:cols>' +
        '<x:sheetData><x:row><x:c><x:v>1</x:v></x:c><x:c t="s"><x:v>1</x:v></x:c><x:c t="inlineStr"><x:is><x:t>inline</x:t></x:is></x:c><x:c t="b"><x:v>0</x:v></x:c><x:c t="e"><x:v>#DIV/0!</x:v></x:c></x:row>' +
        '<x:row r="3" ht="30" customHeight="1"><x:c r="A3"><x:f t="shared" ref="A3:A5" si="0">B3*2+$A$1</x:f><x:v>99</x:v></x:c><x:c r="B3" s="1"><x:v>100</x:v></x:c><x:c r="C3" s="2"><x:v>0.5</x:v></x:c><x:c r="D3" t="d"><x:v>2024-02-29T06:00:00</x:v></x:c></x:row>' +
        '<x:row r="4"><x:c r="A4"><x:f t="shared" si="0"/><x:v>0</x:v></x:c><x:c r="B4"><x:v>7</x:v></x:c><x:c r="C4" t="s" s="3"><x:v>2</x:v></x:c></x:row>' +
        '<x:row r="5" hidden="1"><x:c r="A5"><x:f t="shared" si="0"/></x:c><x:c r="B5"><x:v>8</x:v></x:c><x:c r="C5"><x:f>Table1[[#This Row],[x]]</x:f><x:v>42</x:v></x:c></x:row>' +
        '<x:row r="6"><x:c r="A6"><x:f t="array" ref="A6:A7">B4:B5*10</x:f><x:v>70</x:v></x:c></x:row><x:row r="7"><x:c r="A7"><x:v>80</x:v></x:c></x:row>' +
        '<x:row r="8"><x:c r="A8" t="str"><x:f>_xlfn.CONCAT("a",_xlfn._xlws.SORT({3,1,2}))</x:f><x:v>a1</x:v></x:c><x:c r="B8"><x:f>Rate*100</x:f></x:c></x:row>' +
        '</x:sheetData><x:mergeCells><x:mergeCell ref="E1:F2"/></x:mergeCells>' +
        '<x:conditionalFormatting sqref="B3:B5"><x:cfRule type="cellIs" dxfId="0" priority="2" operator="lessThan"><x:formula>50</x:formula></x:cfRule>' +
        '<x:cfRule type="beginsWith" dxfId="0" priority="1" operator="beginsWith" text="a"><x:formula>LEFT(B3,1)="a"</x:formula></x:cfRule></x:conditionalFormatting>' +
        '<x:dataValidations><x:dataValidation type="list" showDropDown="1" sqref="B1 C1:C2"><x:formula1>$A$1:$A$3</x:formula1></x:dataValidation></x:dataValidations>' +
        '<x:legacyDrawing r:id="rIdC"/><x:extLst><x:ext uri="{CCE6A557-97BC-4b89-ADB6-D9C93CAAB3DF}" xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main">' +
        '<x14:dataValidations xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main"><x14:dataValidation type="list" allowBlank="1"><x14:formula1><xm:f>\'Two &amp; more\'!$A$1:$A$2</xm:f></x14:formula1><xm:sqref>G1:G5</xm:sqref></x14:dataValidation></x14:dataValidations></x:ext></x:extLst></x:worksheet>',
      'xl/worksheets/_rels/s1.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdC" Type="' + RELNS + '/comments" Target="../comments/c1.xml"/>' +
        '<Relationship Id="h" Type="' + RELNS + '/hyperlink" Target="http://example.com" TargetMode="External"/></Relationships>',
      'xl/comments/c1.xml': '<comments xmlns="' + NS + '"><authors><author>A</author></authors><commentList><comment ref="B1" authorId="0"><text><r><rPr><b/></rPr><t>A:</t></r><r><t xml:space="preserve">\nhello</t></r></text></comment></commentList></comments>',
      'xl/worksheets/s2.xml': '<worksheet xmlns="' + NS + '"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>x</t></is></c><c r="B1"><f>Loc&amp;"!"</f></c></row><row r="2"><c r="A2"><v>2</v></c></row></sheetData></worksheet>'
    });
    const wb = OX.XLSX.read(bytes);
    const s = wb.sheets[0], s2 = wb.sheets[1];
    T.eq(wb.sheets.map(function (x) { return x.name; }).join('|'), 'One|Two & more');
    T.eq(wb.activeSheet, 1, 'active tab');
    T.eq(T.val(wb, 'A1'), 1); T.eq(T.val(wb, 'B1'), 'rich text'); T.eq(T.val(wb, 'C1'), 'inline'); T.eq(T.val(wb, 'D1'), false); T.eq(T.val(wb, 'E1'), '#DIV/0!');
    T.eq(T.val(wb, 'C4'), 'a\rb_x0041_', 'escaped shared string');
    T.ok(s.getCell(3, 2).q === true, 'quotePrefix -> q');
    T.eq(s.getInput(2, 0), '=B3*2+$A$1'); T.eq(s.getInput(3, 0), '=B4*2+$A$1', 'shared formula expanded'); T.eq(s.getInput(4, 0), '=B5*2+$A$1');
    T.eq(T.val(wb, 'A4'), 15); T.eq(T.val(wb, 'A5'), 17); T.eq(T.val(wb, 'A3'), 1562 * 2 + 1);
    T.eq(T.val(wb, 'C5'), 42, 'unsupported formula keeps cached value');
    T.ok(wb.importWarnings.some(function (w) { return /C5/.test(w); }), 'warning recorded');
    T.eq(T.val(wb, 'A6'), 70); T.eq(T.val(wb, 'A7'), 80, 'array formula spills (no #SPILL!)');
    T.eq(s.getInput(5, 0), '=B4:B5*10');
    T.eq(T.val(wb, 'A8'), 'a312'); T.eq(s.getInput(7, 0), '=CONCAT("a",SORT({3,1,2}))', 'prefixes stripped');
    T.eq(T.val(wb, 'B8'), 7, 'global name'); T.eq(s2.getValue(0, 1), 'x!', 'sheet-scoped name');
    T.ok(!wb.lookupName('_xlnm._FilterDatabase'), 'filter database name skipped');
    // 1904: 100 in 1904 system = 1562 in 1900 system
    T.eq(T.val(wb, 'B3'), 1562, '1904 date converted'); T.eq(s.getCell(2, 1).s.nf, 'yyyy\\-mm\\-dd');
    T.eq(T.val(wb, 'C3'), 1462.5, '1904 builtin date fmt converted');
    T.eq(T.val(wb, 'D3'), OX.dateToSerial(2024, 2, 29) + 0.25, 'ISO date cell'); T.ok(OX.NumFmt.isDateFormat(s.getCell(2, 3).s.nf), 'ISO date gets date format');
    const st = s.getCell(2, 2).s;
    T.eq(st.i, true); T.ok(!st.b, 'b val=0'); T.eq(st.color, '#112233', 'theme color'); T.eq(st.fill, '#D9D9D9', 'theme tint');
    T.eq(st.ha, 'center'); T.eq(st.va, 'middle'); T.eq(st.rot, -45); T.eq(st.wrap, true); T.eq(st.nf, 'm/d/yyyy');
    T.eq(st.bl.s, 'dashed'); T.eq(st.bl.c, '#FF0000'); T.eq(st.bb.s, 'thin'); T.ok(!st.font && !st.sz, 'default font omitted');
    T.eq(s.tabColor, OX.XLSX.applyTint('#112233', 0.4));
    T.eq(s.freezeRows, 3); T.eq(s.freezeCols, 2);
    T.eq(s.defaultColWidth, 80, 'baseColWidth'); T.eq(s.defaultRowHeight, 17);
    T.eq(s.colWidths.get(1), 140); T.eq(s.colWidths.get(2), 140); T.ok(s.hiddenCols.has(3)); T.eq(s.rowHeights.get(2), 40); T.ok(s.hiddenRows.has(4));
    T.eq(JSON.stringify(s.merges), '[{"r1":0,"c1":4,"r2":1,"c2":5}]');
    T.eq(s.condFormats.length, 2); T.eq(s.condFormats[0].type, 'expression', 'beginsWith -> expression (priority order)');
    T.eq(s.condFormats[1].op, 'lessThan'); T.eq(s.condFormats[1].style.fill, '#FFC7CE'); T.eq(s.condFormats[1].style.b, true);
    T.eq(s.validations.length, 2); T.eq(s.validations[0].showDropdown, false); T.eq(s.validations[0].ranges.length, 2);
    T.eq(s.validations[1].f1, "'Two & more'!$A$1:$A$2", 'x14 validation'); T.eq(s.validations[1].ranges[0].r2, 4);
    T.eq(s.getCell(0, 1).n, 'A:\nhello', 'comment text');
    T.eq(s2.defaultColWidth, 64); T.eq(s2.defaultRowHeight, 20);
  });

  T.suite('xlsx performance (200k cells)', function () {
    const t0 = Date.now();
    const wb = OX.Workbook.create(1);
    const sh = wb.sheets[0];
    const bold = OX.Style.intern({ b: true }), money = OX.Style.intern({ nf: '#,##0.00' });
    const ROWS = 20000, COLS = 10;
    for (let r = 0; r < ROWS; r++) {
      for (let c = 0; c < COLS; c++) {
        const k = r * 16384 + c;
        if (c === 0) sh.cells.set(k, { v: 'Item ' + (r % 5000), s: bold });
        else if (c === 9) sh.cells.set(k, { f: OX.Formula.parse('SUM(B' + (r + 1) + ':I' + (r + 1) + ')') });
        else sh.cells.set(k, { v: (r * COLS + c) * 1.5, s: c === 2 ? money : undefined });
      }
    }
    wb.recalc();
    const t1 = Date.now();
    const bytes = OX.XLSX.write(wb);
    const t2 = Date.now();
    const w2 = OX.XLSX.read(bytes);
    const t3 = Date.now();
    const json = OX.Native.serializeBytes(w2);
    const t4 = Date.now();
    const w3 = OX.Native.deserialize(json);
    const t5 = Date.now();
    const csv = OX.CSV.toBytes(OX.CSV.sheetToRows(w3.sheets[0], { raw: true }));
    const rows = OX.CSV.parse(csv);
    const t6 = Date.now();
    T.eq(w2.sheets[0].cells.size, ROWS * COLS, 'cell count');
    T.eq(T.val(w2, 'J20000'), T.val(wb, 'J20000'), 'formula value');
    T.eq(T.val(w3, 'A1234'), 'Item 1233');
    T.eq(rows.length, ROWS); T.eq(rows[ROWS - 1][1], OX.numToString(((ROWS - 1) * COLS + 1) * 1.5));
    print('  perf: build+calc ' + (t1 - t0) + 'ms | xlsx write ' + (t2 - t1) + 'ms (' + Math.round(bytes.length / 1024) + ' KB) | xlsx read+calc ' + (t3 - t2) +
      'ms | native write ' + (t4 - t3) + 'ms (' + Math.round(json.length / 1024) + ' KB) | native read ' + (t5 - t4) + 'ms | csv write+parse ' + (t6 - t5) + 'ms');
  });
})();
