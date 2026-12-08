T.suite('structural undo/redo restores exact state (randomized)', function () {
  let seed = 777;
  const rnd = function (n) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const addr = function () { return (rnd(3) === 0 ? '$' : '') + OX.colToName(rnd(8)) + (rnd(3) === 0 ? '$' : '') + (1 + rnd(14)); };
  const wb = T.wb({}, ['S1', 'S2']);
  const gens = [
    function () { return String(rnd(90)); },
    function () { return '=' + addr() + '+1'; },
    function () { return '=SUM(' + addr() + ':' + addr() + ')'; },
    function () { return '=S1!' + addr() + '*2'; },
    function () { return '=S2!' + addr() + '&"x"'; }
  ];
  wb.tx('fill', function () {
    for (let i = 0; i < 70; i++) { const sh = wb.sheets[rnd(2)]; const p = OX.parseAddr(addr().replace(/\$/g, '')); wb.setInput(sh, p.r, p.c, gens[rnd(gens.length)]()); }
    wb.defineName('Nm', '=S1!$B$3:$C$6');
    wb.setProp(wb.sheets[0], 'merges', [{ r1: 5, c1: 2, r2: 6, c2: 3 }]);
    wb.sheets[0].rowHeights.set(4, 40); wb.sheets[0].colWidths.set(3, 120); wb.sheets[0].hiddenRows.add(8);
  });
  const state = function () {
    const out = [];
    wb.sheets.forEach(function (sh) {
      const keys = Array.from(sh.cells.keys()).sort(function (a, b) { return a - b; });
      out.push(sh.name + ':' + keys.map(function (k) { return k + '=' + sh.getInput(Math.floor(k / 16384), k % 16384) + '|' + T.fmt(sh.getValue(Math.floor(k / 16384), k % 16384)); }).join(';'));
      out.push(JSON.stringify([Array.from(sh.rowHeights), Array.from(sh.colWidths), Array.from(sh.hiddenRows), sh.merges, sh.freezeRows]));
    });
    wb.names.forEach(function (d, k) { out.push(k + '=' + OX.Formula.toString(d.ast)); });
    return out.join('\n');
  };
  let bad = 0;
  for (let step = 0; step < 120; step++) {
    const sh = wb.sheets[rnd(2)];
    const axis = rnd(2) ? 'row' : 'col';
    const at = rnd(10), n = 1 + rnd(3);
    const before = state();
    if (rnd(2)) OX.Ops.shift(wb, sh, axis, at, n); else OX.Ops.shift(wb, sh, axis, at, -n);
    const after = state();
    wb.undo();
    if (state() !== before) { bad++; if (bad < 3) T.fail('undo mismatch at step ' + step); }
    wb.redo();
    if (state() !== after) { bad++; if (bad < 3) T.fail('redo mismatch at step ' + step); }
  }
  T.eq(bad, 0, 'structural mismatches');
});

T.suite('whole rows stay whole rows when columns move (and whole columns when rows move)', function () {
  const wb = T.wb({}, ['S1']), sh = wb.sheets[0];
  const R = function (a) { return OX.parseRange(a); };
  sh.condFormats.push({ ranges: [R('3:4'), R('B:B')], type: 'expression', f1: 'TRUE', style: { b: true } });
  sh.charts.push({ id: 'c', range: '3:4' }, { id: 'd', range: 'B:C' });
  OX.Ops.shift(wb, sh, 'col', 0, 1);
  OX.Ops.shift(wb, sh, 'row', 0, 1);
  const cf = sh.condFormats[0].ranges.map(function (g) { return OX.rangeAddr(g.r1, g.c1, g.r2, g.c2); });
  T.eq(cf.join(' '), '4:5 C:C', 'rule ranges');
  T.eq(sh.charts.map(function (c) { return c.range; }).join(' '), '4:5 C:D', 'chart ranges');
  OX.Ops.shift(wb, sh, 'col', 0, -1);
  OX.Ops.shift(wb, sh, 'row', 0, -1);
  T.eq(sh.charts.map(function (c) { return c.range; }).join(' '), '3:4 B:C', 'after deleting');
});
