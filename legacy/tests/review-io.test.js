/* XLSX extras: protection hashes, hyperlinks, threaded comments, drawings, cell protection flags (jsc). */
T.suite('xlsx extras: hashes', function () {
  function hex(b) { return Array.from(b).map(function (x) { return ('0' + x.toString(16)).slice(-2); }).join(''); }
  T.eq(hex(OX.Hash.sha512(OX.Utf8.encode('abc'))).slice(0, 32), 'ddaf35a193617abacc417349ae204131', 'sha512 abc');
  T.eq(hex(OX.Hash.sha512(OX.Utf8.encode('a'.repeat(200)))).slice(0, 16), '4b11459c33f52a22', 'sha512 multi-block');
  T.eq(OX.Hash.excelHash('secret', 'AAECAwQFBgcICQoLDA0ODw==', 1000), 'beRsOEW5hgnfGpC0r+gdvIpkWH0Z1MMQdzvbTFscKwUs/P8cgikVLIjRJliVxPNFIY8IKWPw9fTenrNFQcPUYQ==', 'ECMA-376 password hash (matches Python hashlib)');
  const p = { hash: OX.Hash.makePassword('pw', 50) };
  T.ok(OX.Hash.verify(p, 'pw') && !OX.Hash.verify(p, 'PW'), 'verify hash');
  T.ok(OX.Hash.verify({ legacy: OX.Hash.legacyHash('abc') }, 'abc'), 'legacy hash');
  T.ok(OX.Hash.verify(null, 'x') && !OX.Hash.hasPassword({ allow: {} }), 'no password');
});
T.suite('xlsx extras: round trip', function () {
  const wb = OX.Workbook.create(2), sh = wb.sheets[0];
  wb.tx('x', function () { wb.setInput(sh, 0, 0, 'Site'); wb.setStyle(sh, 2, 0, OX.Style.intern({ unlocked: true, hideFormula: true })); });
  sh.hyperlinks = new Map([[0, { url: 'https://example.com/?a=1&b=2', tip: 'Tip' }], [16384, { loc: 'Sheet2!B3' }]]);
  sh.comments = new Map([[16385, { id: 't', resolved: true, items: [{ id: 'a', author: 'Ann', text: 'Root', t: '2024-05-01T10:00:00.000Z' }, { id: 'b', author: 'Bob', text: 'Reply', t: '2024-05-02T10:00:00.000Z' }] }]]);
  sh.protection = { hash: OX.Hash.makePassword('pw', 10), allow: Object.assign({}, OX.XLSXExtras.DEFAULT_ALLOW, { sort: true, selectLocked: false }) };
  wb.protection = { structure: true };
  sh.objects = [{ id: 'p', type: 'picture', src: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', x: 100, y: 40, w: 30, h: 20 },
    { id: 's', type: 'shape', shape: 'roundRect', x: 200, y: 80, w: 120, h: 60, fill: '#FF0000', line: '#000000', lineW: 2, text: 'Hi', rot: 30 },
    { id: 'l', type: 'shape', shape: 'arrow', x: 10, y: 10, w: 50, h: 50, line: '#00FF00', flipH: true },
    { id: 't', type: 'textbox', x: 300, y: 300, w: 100, h: 40, text: 'Box', fill: '#FFFFFF', line: null }];
  const wb2 = OX.XLSX.read(OX.XLSX.write(wb)), s2 = wb2.sheets[0];
  T.eq(JSON.stringify(s2.hyperlinks.get(0)), '{"url":"https://example.com/?a=1&b=2","tip":"Tip"}', 'external link');
  T.eq(JSON.stringify(s2.hyperlinks.get(16384)), '{"loc":"Sheet2!B3"}', 'internal link');
  const th = s2.comments.get(16385);
  T.ok(th && th.resolved && th.items.length === 2 && th.items[1].author === 'Bob' && th.items[0].t === '2024-05-01T10:00:00.000Z', 'threaded comment');
  T.ok(!s2.getCell(1, 1) || !s2.getCell(1, 1).n, 'legacy placeholder not imported as a note');
  T.ok(OX.Hash.verify(s2.protection, 'pw') && s2.protection.allow.sort && !s2.protection.allow.selectLocked && !s2.protection.allow.formatCells, 'sheet protection');
  T.ok(wb2.protection && wb2.protection.structure, 'workbook protection');
  const st = s2.styleAt(2, 0) || {};
  T.ok(st.unlocked && st.hideFormula, 'locked/hidden flags');
  T.eq(s2.objects.length, 4, 'objects');
  T.eq(s2.objects.map(function (o) { return o.type + ':' + (o.shape || ''); }).join(','), 'picture:,shape:roundRect,shape:arrow,textbox:rect', 'object kinds');
  const o = s2.objects[1];
  T.ok(o.x === 200 && o.y === 80 && o.w === 120 && o.h === 60 && o.rot === 30 && o.fill === '#FF0000' && o.text === 'Hi', 'shape geometry');
  T.ok(s2.objects[2].flipH === true, 'line flip');
});
