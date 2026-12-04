/* Flash Fill and data tools. */
(function () {
  const FF = OX.FlashFill, DT = OX.DataTools;
  function learnApply(examples, tests, msg) {
    const L = FF.learn(examples.map(function (e) { return { inputs: e[0], output: e[1] }; }), tests.map(function (t) { return t[0]; }));
    T.ok(!!L, msg + ': learned');
    if (!L) return;
    tests.forEach(function (t) { T.eq(FF.run(L.program, t[0]), t[1], msg + ' ' + JSON.stringify(t[0])); });
  }
  T.suite('flash fill: learning', function () {
    learnApply([[['John Smith'], 'John']], [[['Mary Ann Jones'], 'Mary'], [['Li Wei'], 'Li']], 'first name');
    learnApply([[['John Smith'], 'Smith'], [['Mary Ann Jones'], 'Jones']], [[['Li Wei'], 'Wei'], [['A B C D'], 'D']], 'last word');
    learnApply([[['john.smith@acme.com'], 'acme.com']], [[['a.b@example.org'], 'example.org']], 'email domain');
    learnApply([[['john.smith@acme.com'], 'John Smith']], [[['mary.jones@x.io'], 'Mary Jones']], 'email to proper name');
    learnApply([[['Smith, John'], 'John Smith']], [[['Doe, Jane'], 'Jane Doe']], 'swap around comma');
    learnApply([[['John', 'Smith'], 'John Smith']], [[['Ada', 'Lovelace'], 'Ada Lovelace']], 'concat columns');
    learnApply([[['John', 'Smith'], 'smith, j']], [[['Ada', 'Lovelace'], 'lovelace, a']], 'concat with case + initial');
    learnApply([[['John Ronald Tolkien'], 'JRT']], [[['George Raymond Martin'], 'GRM']], 'initials');
    learnApply([[['hello world'], 'HELLO WORLD']], [[['abc def'], 'ABC DEF']], 'upper');
    learnApply([[['Order #1234 shipped'], '1234']], [[['Order #77 pending'], '77']], 'number extraction');
    learnApply([[['(555) 123-4567'], '5551234567']], [[['(212) 555-0000'], '2125550000']], 'digits only');
    learnApply([[['SKU-2024-RED'], 'RED']], [[['SKU-2023-BLUE'], 'BLUE']], 'last field by dash');
    learnApply([[['2024-03-15'], '03/15/2024']], [[['1999-12-31'], '12/31/1999']], 'reorder date parts');
    learnApply([[['ABCDEF'], 'ABC']], [[['XYZWVU'], 'XYZ']], 'first characters');
    T.ok(FF.learn([{ inputs: ['abc'], output: '' }]) === null, 'no examples -> null');
    T.ok(/first/.test(FF.describe(FF.learn([{ inputs: ['John Smith'], output: 'John' }]).program)), 'describe');
  });
  T.suite('flash fill: sheet plan + fill + undo', function () {
    const wb = T.wb({ A1: 'Full Name', B1: 'First', A2: 'John Smith', B2: 'John', A3: 'Mary Jones', A4: 'Li Wei', A5: 'Ada Lovelace' });
    const sh = wb.sheets[0];
    const plan = FF.plan(sh, 2, 1);
    T.ok(!plan.error, 'plan ok ' + plan.error);
    T.eq(plan.rows.length, 3);
    FF.fill(wb, sh, plan);
    T.eq(T.val(wb, 'B3'), 'Mary'); T.eq(T.val(wb, 'B5'), 'Ada');
    wb.undo();
    T.eq(T.val(wb, 'B3'), null, 'undo flash fill');
    T.ok(!!FF.plan(sh, 1, 3).error, 'no examples -> error');
    // numeric output stays numeric
    const wb2 = T.wb({ A1: 'id-12', B1: '12', A2: 'id-7', A3: 'id-300' });
    const p2 = FF.plan(wb2.sheets[0], 1, 1);
    FF.fill(wb2, wb2.sheets[0], p2);
    T.eq(T.val(wb2, 'B3'), 300);
  });
  T.suite('data tools: advanced filter', function () {
    const wb = T.wb({ A1: 'Region', B1: 'Sales', A2: 'East', B2: '100', A3: 'West', B3: '50', A4: 'East', B4: '20', A5: 'North', B5: '300', A6: 'East', B6: '100',
      D1: 'Region', E1: 'Sales', D2: 'East', E2: '>=50', D3: 'North' });
    const sh = wb.sheets[0];
    const list = { r1: 0, c1: 0, r2: 5, c2: 1 }, crit = { r1: 0, c1: 3, r2: 2, c2: 4 };
    T.eq(DT.matchRows(sh, list, sh, crit).join(','), '1,4,5', 'AND within row, OR across rows');
    T.eq(DT.matchRows(sh, list, sh, crit, true).join(','), '1,4', 'unique');
    T.eq(DT.matchRows(sh, list, sh, null, true).length, 4, 'unique only, no criteria');
    DT.advancedFilter(wb, sh, { list: list, crit: crit });
    T.ok(sh.isRowHidden(2) && sh.isRowHidden(3) && !sh.isRowHidden(1), 'filter in place');
    OX.Ops.applyFilter(wb, sh);
    T.ok(sh.isRowHidden(2), 'survives reapply');
    DT.clearAdvanced(wb, sh);
    T.ok(!sh.isRowHidden(2), 'show all');
    DT.advancedFilter(wb, sh, { list: list, crit: crit, copyTo: { r: 9, c: 0 } });
    T.eq(T.val(wb, 'A10'), 'Region'); T.eq(T.val(wb, 'B11'), 100); T.eq(T.val(wb, 'A12'), 'North'); T.eq(T.val(wb, 'A14'), null);
    const t = DT.criterion('E*'); T.ok(t('East', 'East') && !t('West', 'West'), 'wildcard begins');
    T.ok(DT.criterion('<>East')('West', 'West') && !DT.criterion('=east')('East', 'East') === false, 'equals / not equals');
    T.ok(DT.criterion('<10')(5, '5') && !DT.criterion('<10')('x', 'x'), 'numeric compare');
  });
  T.suite('data tools: cleanup & split', function () {
    const wb = T.wb({ A1: '  a   b ', A2: 'x\u0007y', A3: 'hello WORLD. again', A4: '0042', B1: '=A1' });
    const sh = wb.sheets[0];
    const R = { r1: 0, c1: 0, r2: 3, c2: 0 };
    DT.transform(wb, sh, R, 'trim'); T.eq(T.val(wb, 'A1'), 'a b');
    DT.transform(wb, sh, R, 'clean'); T.eq(T.val(wb, 'A2'), 'xy');
    DT.transform(wb, sh, { r1: 2, c1: 0, r2: 2, c2: 0 }, 'sentence'); T.eq(T.val(wb, 'A3'), 'Hello world. Again');
    DT.transform(wb, sh, { r1: 2, c1: 0, r2: 2, c2: 0 }, 'proper'); T.eq(T.val(wb, 'A3'), 'Hello World. Again');
    DT.transform(wb, sh, { r1: 2, c1: 0, r2: 2, c2: 0 }, 'upper'); T.eq(T.val(wb, 'A3'), 'HELLO WORLD. AGAIN');
    wb.undo(); T.eq(T.val(wb, 'A3'), 'Hello World. Again', 'undo case');
    const wb2 = T.wb({ A1: "'42", A2: "'1,234.5", A3: 'abc', A4: "'3/4/2024" });
    DT.textToNumbers(wb2, wb2.sheets[0], { r1: 0, c1: 0, r2: 3, c2: 0 });
    T.eq(T.val(wb2, 'A1'), 42); T.eq(T.val(wb2, 'A2'), 1234.5); T.eq(T.val(wb2, 'A3'), 'abc'); T.eq(T.val(wb2, 'A4'), OX.dateToSerial(2024, 3, 4));
    const wb3 = T.wb({ A1: 'a', A3: 'b', B3: '=A3&"!"', A6: 'c' });
    T.eq(DT.removeBlankRows(wb3, wb3.sheets[0], { r1: 0, c1: 0, r2: 5, c2: 1 }), 3);
    T.eq(T.val(wb3, 'A2'), 'b'); T.eq(T.val(wb3, 'B2'), 'b!'); T.eq(T.val(wb3, 'A3'), 'c');
    T.eq(DT.split('a,"b,c",,d', { delims: ',', qualifier: '"' }).join('|'), 'a|b,c||d');
    T.eq(DT.split('a  b', { delims: ' ', consecutive: true }).join('|'), 'a|b');
    T.eq(DT.split('ABC12345', { mode: 'fixed', widths: [3, 5] }).join('|'), 'ABC|12|345');
    const wb4 = T.wb({ A1: 'x;1;2024-01-02', A2: 'y;2;2024-02-03' });
    DT.splitColumn(wb4, wb4.sheets[0], { r1: 0, c1: 0, r2: 1, c2: 0 }, { delims: ';' });
    T.eq(T.val(wb4, 'A1'), 'x'); T.eq(T.val(wb4, 'B2'), 2); T.ok(typeof T.val(wb4, 'C1') === 'number', 'dates parsed');
  });
})();
