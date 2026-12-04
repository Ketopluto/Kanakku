/* JSON import/export (OX.JSONIO). */
(function () {
  'use strict';
  const J = function (x) { return JSON.stringify(x); };

  T.suite('json: array of objects, key union, flattening', function () {
    const p = OX.JSONIO.parse('[{"id":1,"name":"a","addr":{"city":"X","geo":{"lat":1.5}}},{"name":"b","extra":true,"id":2}]');
    T.eq(J(p.headers), J(['id', 'name', 'addr.city', 'addr.geo.lat', 'extra']), 'union of keys in first-seen order + dot paths');
    T.eq(J(p.rows), J([[1, 'a', 'X', 1.5, null], [2, 'b', null, null, true]]), 'rows aligned to headers');
    T.eq(p.notes.length, 0, 'no notes');
  });

  T.suite('json: arrays inside values', function () {
    const p = OX.JSONIO.parse('[{"tags":["x","y"],"items":[{"q":1}],"empty":{}}]');
    T.eq(J(p.rows[0]), J(['["x","y"]', '[{"q":1}]', '{}']), 'arrays/objects as JSON text');
    T.eq(p.notes.length, 2, 'notes for list and nested list of objects: ' + p.notes.join(' | '));
  });

  T.suite('json: other shapes', function () {
    let p = OX.JSONIO.parse('[[1,"a"],[2,"b",true]]');
    T.eq(p.headers, null, 'array of arrays: no headers');
    T.eq(J(p.rows), J([[1, 'a'], [2, 'b', true]]), 'array of arrays rows');
    p = OX.JSONIO.parse('[1,"two",null,false]');
    T.eq(J(p.headers), J(['value']), 'primitives -> value column');
    T.eq(J(p.rows), J([[1], ['two'], [null], [false]]), 'primitive rows');
    p = OX.JSONIO.parse('{"meta":{"n":2},"data":[{"a":1},{"a":2}]}');
    T.eq(J(p.headers), J(['a']), 'wrapper object uses its array');
    T.eq(p.rows.length, 2, 'wrapper rows');
    T.ok(/"data"/.test(p.notes[0]) && /meta/.test(p.notes[0]), 'note names the key and the skipped properties');
    p = OX.JSONIO.parse('{"a":1,"b":{"c":"x"}}');
    T.eq(J([p.headers, p.rows]), J([['a', 'b.c'], [[1, 'x']]]), 'single object -> one row');
    p = OX.JSONIO.parse('﻿[{"a":1}]');
    T.eq(p.rows[0][0], 1, 'BOM tolerated (string)');
    p = OX.JSONIO.parse(new Uint8Array([0xEF, 0xBB, 0xBF].concat(Array.from(OX.Utf8.encode('[{"é":"✓"}]')))));
    T.eq(J([p.headers, p.rows]), J([['é'], [['✓']]]), 'UTF-8 bytes with BOM');
  });

  T.suite('json: big numbers and leading zeros never corrupted', function () {
    const p = OX.JSONIO.parse('[{"id":12345678901234567890,"small":9007199254740993,"ok":123456789012345,"f":0.12345678901234567,"zip":"00123"}]');
    T.eq(J(p.rows[0]), J(['12345678901234567890', '9007199254740993', 123456789012345, '0.12345678901234567', '00123']), 'big numbers kept as exact text');
    T.ok(p.notes.some(function (n) { return /15 significant digits/.test(n); }), 'note about big numbers');
    const wb = OX.Workbook.create(1), sh = wb.sheets[0];
    OX.JSONIO.toSheet(wb, sh, p, {});
    T.eq(sh.getValue(1, 0), '12345678901234567890', 'big number stored as text');
    T.eq(sh.getValue(1, 4), '00123', 'leading zeros stay text');
    T.eq(sh.getInput(1, 4), "'00123", 'shown as text in the formula bar');
    T.eq(sh.getValue(1, 2), 123456789012345, '15-digit number stays a number');
  });

  T.suite('json: invalid JSON reports position', function () {
    let msg = '';
    try { OX.JSONIO.parse('[\n  {"a": 1,}\n]'); } catch (e) { msg = e.message; }
    T.ok(/Invalid JSON/.test(msg) && /line 2, column/.test(msg), 'line/column in error: ' + msg);
    msg = '';
    try { OX.JSONIO.parse('[{"a":12345678901234567890'); } catch (e) { msg = e.message; }
    T.ok(/Invalid JSON/.test(msg), 'strict parser error: ' + msg);
  });

  T.suite('json: toSheet', function () {
    const wb = OX.Workbook.create(1), sh = wb.sheets[0];
    const p = OX.JSONIO.parse('[{"d":"2024-02-29","dt":"2024-03-01T12:30:00","z":"2024-03-01T12:30:00Z","bad":"2023-02-29","f":"=1+1","n":-2.5}]');
    const res = OX.JSONIO.toSheet(wb, sh, p, { r0: 1, c0: 1 });
    T.eq(J(res), J({ rows: 2, cols: 6 }), 'result size');
    T.eq(sh.getValue(1, 1), 'd', 'header at offset');
    T.ok(sh.styleAt(1, 1).b, 'header bold');
    T.eq(sh.getValue(2, 1), OX.dateToSerial(2024, 2, 29), 'ISO date -> serial');
    T.eq(sh.styleAt(2, 1).nf, 'yyyy-mm-dd', 'date format');
    T.eq(sh.getValue(2, 2), OX.dateToSerial(2024, 3, 1) + 0.5 + 30 / 1440, 'ISO datetime -> serial');
    T.eq(sh.getValue(2, 3), '2024-03-01T12:30:00Z', 'zoned datetime stays text');
    T.eq(sh.getValue(2, 4), '2023-02-29', 'impossible date stays text');
    T.eq(sh.getValue(2, 5), '=1+1', 'formula-like string stays text');
    T.ok(!sh.getCell(2, 5).f, 'no formula injected');
    T.eq(sh.getValue(2, 6), -2.5, 'number');
    T.eq(wb.undoStack.length, 1, 'one undoable transaction');
    const wb2 = OX.Workbook.create(1);
    OX.JSONIO.toSheet(wb2, wb2.sheets[0], p, { direct: true });
    T.eq(wb2.undoStack.length, 0, 'direct mode: no undo entry');
    T.eq(wb2.sheets[0].getValue(1, 4), '=1+1', 'direct mode writes');
  });

  T.suite('json: fromSheet + round trip', function () {
    const wb = T.wb({ B2: 'name', C2: 'qty', D2: '', E2: 'name', F2: 'when', B3: 'Apple', C3: '3', D3: 'x', E3: 'dup', F3: '1/15/2024',
      B5: 'Pear', C5: '=1/0', F5: '2/29/2024 18:30', B6: 'TRUE' });
    const out = JSON.parse(OX.JSONIO.fromSheet(wb.sheets[0]));
    T.eq(out.length, 3, 'fully empty row skipped');
    T.eq(J(Object.keys(out[0])), J(['name', 'qty', 'Column 4', 'name_2', 'when']), 'blank -> Column N, duplicate -> _2');
    T.eq(J(out[0]), J({ name: 'Apple', qty: 3, 'Column 4': 'x', name_2: 'dup', when: '2024-01-15' }), 'row 1 values + ISO date');
    T.eq(J(out[1]), J({ name: 'Pear', qty: '#DIV/0!', 'Column 4': null, name_2: null, when: '2024-02-29T18:30:00' }), 'errors as codes, empty -> null, datetime');
    T.eq(out[2].name, true, 'boolean');
    T.ok(/\n  \{/.test(OX.JSONIO.fromSheet(wb.sheets[0])), 'pretty printed with 2 spaces');
    // round trip
    const back = OX.Workbook.create(1);
    OX.JSONIO.toSheet(back, back.sheets[0], OX.JSONIO.parse(OX.JSONIO.toBytes(wb.sheets[0])), { direct: true });
    const bs = back.sheets[0];
    T.eq(J([bs.getValue(0, 0), bs.getValue(1, 0), bs.getValue(1, 1), bs.getValue(1, 4), bs.getValue(2, 1)]),
      J(['name', 'Apple', 3, OX.dateToSerial(2024, 1, 15), '#DIV/0!']), 'export -> parse -> toSheet keeps values');
    T.eq(bs.getValue(2, 4), OX.dateToSerial(2024, 2, 29) + 0.75 + 30 / 1440, 'datetime round trip');
  });

  T.suite('json: nest option', function () {
    const wb = T.wb({ A1: 'id', B1: 'addr.city', C1: 'addr.zip', D1: 'a', E1: 'a.b', A2: '1', B2: 'X', C2: "'007", D2: '5', E2: '6' });
    const out = JSON.parse(OX.JSONIO.fromSheet(wb.sheets[0], { nest: true }));
    T.eq(J(out[0]), J({ id: 1, addr: { city: 'X', zip: '007' }, a: 5, 'a.b': 6 }), 'dot paths nested; conflicts stay flat');
    const flat = JSON.parse(OX.JSONIO.fromSheet(wb.sheets[0]));
    T.eq(flat[0]['addr.city'], 'X', 'flat by default');
    const p = OX.JSONIO.parse(JSON.stringify(out));
    T.eq(J(p.headers), J(['id', 'addr.city', 'addr.zip', 'a', 'a.b']), 'nested export re-imports to the same columns');
  });
})();
