T.suite('incremental recalc matches full recalc (randomized)', function () {
  let seed = 12345;
  const rnd = function (n) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const addr = function () { return OX.colToName(rnd(6)) + (1 + rnd(12)); };
  const rng = function () { const a = rnd(6), b = rnd(6), r1 = 1 + rnd(12), r2 = 1 + rnd(12); return OX.colToName(Math.min(a, b)) + Math.min(r1, r2) + ':' + OX.colToName(Math.max(a, b)) + Math.max(r1, r2); };
  const gens = [
    function () { return String(rnd(100) - 20); },
    function () { return ''; },
    function () { return 'txt' + rnd(5); },
    function () { return '=' + addr() + '+' + addr(); },
    function () { return '=SUM(' + rng() + ')'; },
    function () { return '=IF(' + addr() + '>10,' + addr() + ',-1)'; },
    function () { return '=COUNTIF(' + rng() + ',">5")'; },
    function () { return '=S2!' + addr() + '*2'; },
    function () { return '=SEQUENCE(' + (1 + rnd(3)) + ')'; },
    function () { return '=' + addr() + '&"x"'; },
    function () { return '=VLOOKUP(' + addr() + ',' + rng() + ',1,FALSE)'; },
    function () { return '=SUM(A:A)+COUNT(1:3)'; }
  ];
  const wb = T.wb({}, ['S1', 'S2']);
  const snapshot = function (w) {
    const out = [];
    w.sheets.forEach(function (sh) { for (let r = 0; r < 16; r++) for (let c = 0; c < 8; c++) { const v = sh.getValue(r, c); out.push(v instanceof OX.FormulaError ? v.code : v); } });
    return JSON.stringify(out);
  };
  let mismatches = 0;
  for (let step = 0; step < 600; step++) {
    const sh = wb.sheets[rnd(2)];
    const op = rnd(10);
    if (op < 7) {
      const p = OX.parseAddr(addr());
      const text = gens[rnd(gens.length)]();
      wb.tx('e', function () { wb.setInput(sh, p.r, p.c, text); });
    } else if (op === 7 && wb.canUndo()) wb.undo();
    else if (op === 8 && wb.canRedo()) wb.redo();
    else {
      const p = OX.parseAddr(addr()), q = OX.parseAddr(addr());
      wb.tx('multi', function () { wb.setInput(sh, p.r, p.c, String(rnd(50))); wb.setInput(sh, q.r, q.c, String(rnd(50))); });
    }
    const inc = snapshot(wb);
    wb._fullRecalc();
    const full = snapshot(wb);
    if (inc !== full) { mismatches++; if (mismatches < 4) T.fail('step ' + step + ' mismatch'); }
  }
  T.eq(mismatches, 0, 'mismatches');
});
T.suite('incremental recalc is used and fast', function () {
  const wb = OX.Workbook.create(1), sh = wb.sheets[0];
  for (let r = 0; r < 50000; r++) { sh.cells.set(r * 16384, { v: r }); sh.cells.set(r * 16384 + 1, { f: OX.Formula.parse('=A' + (r + 1) + '*2') }); }
  sh.cells.set(2, { f: OX.Formula.parse('=SUM(B:B)') });
  wb.recalc();
  let t = Date.now();
  wb.tx('e', function () { wb.setInput(sh, 10, 0, '1000'); });
  const first = Date.now() - t;
  t = Date.now();
  wb.tx('e', function () { wb.setInput(sh, 11, 0, '1000'); });
  const second = Date.now() - t;
  T.eq(sh.getValue(10, 1), 2000);
  T.eq(sh.getValue(0, 2), 50000 * 49999 + 2 * (1000 - 10) + 2 * (1000 - 11));
  print('    incremental edit on 100k-cell sheet: first ' + first + 'ms (builds index), then ' + second + 'ms');
  T.ok(second < 150, 'incremental edit fast (' + second + 'ms)');
});

T.suite('incremental recalc: spills (found by the Rust workbook differential)', function () {
  // clearing the cell that blocks an array lets it spill again
  let wb = OX.Workbook.create(1), sh = wb.sheets[0];
  wb.tx('e', function () { wb.setInput(sh, 0, 0, '=SEQUENCE(3)'); });
  wb.tx('e', function () { wb.setInput(sh, 1, 0, 'x'); });
  T.eq(sh.getValue(0, 0).code, '#SPILL!');
  wb.tx('e', function () { wb.setInput(sh, 1, 0, ''); });
  T.eq(sh.getValue(0, 0), 1, 'anchor spills again'); T.eq(sh.getValue(2, 0), 3);
  // a reader of a recalculated array's area goes after the array, even when the edit reaches it first
  wb = OX.Workbook.create(1); sh = wb.sheets[0];
  wb.tx('e', function () {
    wb.setInput(sh, 0, 0, '=SEQUENCE(2)+D1'); wb.setInput(sh, 4, 2, '=SUM(A2,D5)');
  });
  T.eq(sh.getValue(4, 2), 2);
  wb.tx('e', function () { wb.setInput(sh, 4, 3, '1'); wb.setInput(sh, 0, 3, '10'); });
  T.eq(sh.getValue(1, 0), 12); T.eq(sh.getValue(4, 2), 13, 'C5 reads the new A2');
});

T.suite('incremental recalc: OFFSET reading a recalculated array', function () {
  // B1's OFFSET reads D2 (spilled from D1) without depending on D1: D1 is still calculated first
  const wb = OX.Workbook.create(1), sh = wb.sheets[0];
  wb.tx('e', function () { wb.setInput(sh, 0, 3, '=SEQUENCE(2)*A1'); wb.setInput(sh, 0, 0, '1'); wb.setInput(sh, 0, 1, '=OFFSET(C1,1,1)'); });
  T.eq(sh.getValue(0, 1), 2);
  // the edit reaches B1 (through C1) before D1 (through A1)
  wb.tx('e', function () { wb.setInput(sh, 0, 2, 'x'); wb.setInput(sh, 0, 0, '5'); });
  T.eq(sh.getValue(1, 3), 10); T.eq(sh.getValue(0, 1), 10, 'B1 sees the new D2');
});

T.suite('readers wait for a spill that settles late', function () {
  // Sheet2!C2's array held D2; C2 now reads D1, so D1 is calculated while D2 is still C2's (#SPILL!) and spills
  // only in the next pass, where Sheet1!A10, ordered by the old layout, has already read D2: a third pass is
  // needed (found by the Rust workbook differential, seed 740)
  const wb = OX.Workbook.create(2), s1 = wb.sheets[0], s2 = wb.sheets[1];
  const put = function (sh, ref, t) { wb.tx('e', function () { wb.setInput(sh, ref[0], ref[1], t); }); };
  put(s2, [4, 5], 'p'); put(s2, [4, 6], 'q');
  put(s2, [1, 2], '=OFFSET(E5,0,1,1,2)');
  put(s2, [0, 3], '=SEQUENCE(2,1)');
  put(s1, [9, 0], '=Sheet2!D2');
  T.eq([s2.getValue(0, 3), s1.getValue(9, 0)], [OX.Err.SPILL, 'q']);
  put(s2, [1, 2], '=D1+0');
  T.eq([s2.getValue(1, 3), s1.getValue(9, 0)], [2, 2]);
  // and from a full recalculation
  wb._fullRecalc();
  T.eq(s1.getValue(9, 0), 2);
});

T.suite('arrays competing for cells: the one already spilling keeps them', function () {
  const val = function (sh, r, c) { const v = sh.getValue(r, c); return v instanceof OX.FormulaError ? v.code : v; };
  let wb = OX.Workbook.create(1), sh = wb.sheets[0];
  // A9 reads both arrays' areas and column B's formulas come first (B5), so a full pass would calculate the
  // newer B2 before C1; C1 (C1:C2) spilled first and keeps C2
  wb.tx('e', function () { wb.setInput(sh, 8, 0, '=COUNT(A1:D3)'); wb.setInput(sh, 4, 1, '=1'); wb.setInput(sh, 0, 2, '=SEQUENCE(2)'); });
  wb.tx('e', function () { wb.setInput(sh, 1, 1, '=SEQUENCE(1,2)'); });
  T.eq([val(sh, 0, 2), val(sh, 1, 2), val(sh, 1, 1)], [1, 2, '#SPILL!']);
  wb._fullRecalc();
  T.eq([val(sh, 0, 2), val(sh, 1, 2), val(sh, 1, 1)], [1, 2, '#SPILL!'], 'a full recalculation agrees');
  // unrelated edits that change the calculation order don't move the spill (found by the Rust workbook
  // differential): E1, older than both arrays, reads D2, so a full pass calculates D2's array before B4's;
  // then E1 reads nothing
  wb = OX.Workbook.create(1); sh = wb.sheets[0];
  wb.tx('e', function () { wb.setInput(sh, 0, 4, '=D2'); });
  wb.tx('e', function () { wb.setInput(sh, 3, 1, '=SEQUENCE(2,3)'); });
  wb.tx('e', function () { wb.setInput(sh, 1, 3, '=SEQUENCE(3,3)'); });
  T.eq([val(sh, 3, 1), val(sh, 1, 3)], [1, '#SPILL!'], 'B4 spilled first');
  wb.tx('e', function () { wb.setInput(sh, 0, 4, '=1'); });
  wb._fullRecalc();
  T.eq([val(sh, 3, 1), val(sh, 1, 3)], [1, '#SPILL!'], 'still B4');
  // the older array shrinking frees the cells for the newer one
  wb.tx('e', function () { wb.setInput(sh, 3, 1, '=SEQUENCE(1,1)'); });
  T.eq([val(sh, 3, 1), val(sh, 1, 3), val(sh, 3, 5)], [1, 1, 9], 'D2 spills');
  // neither array spilled there before: the order of a full pass decides, not whichever an edit reaches first
  // (found by the Rust workbook differential). A2 (A2:B5) is blocked by B2; one edit clears B2 and adds B1
  // (B1:B2)
  wb = OX.Workbook.create(1); sh = wb.sheets[0];
  wb.tx('e', function () { wb.setInput(sh, 1, 0, '=SEQUENCE(4,2)'); wb.setInput(sh, 1, 1, 'x'); });
  T.eq(val(sh, 1, 0), '#SPILL!');
  wb.tx('e', function () { wb.setInput(sh, 0, 1, '=SEQUENCE(2)'); wb.setInput(sh, 1, 1, ''); });
  T.eq([val(sh, 1, 0), val(sh, 0, 1)], [1, '#SPILL!'], 'the older A2 spills');
  wb._fullRecalc();
  T.eq([val(sh, 1, 0), val(sh, 0, 1)], [1, '#SPILL!'], 'a full recalculation agrees');
});

T.suite('incremental recalc: an array blocked by another array spills once that one goes', function () {
  const wb = OX.Workbook.create(1), sh = wb.sheets[0];
  // B1's array (B1:B3) is blocked by A2's (A2:B2); replacing A2 frees B2
  wb.tx('e', function () { wb.setInput(sh, 1, 0, '=SEQUENCE(1,2)'); });
  wb.tx('e', function () { wb.setInput(sh, 0, 1, '=SEQUENCE(3)'); });
  T.eq(sh.getValue(0, 1).code, '#SPILL!');
  wb.tx('e', function () { wb.setInput(sh, 1, 0, '7'); });
  T.eq(sh.getValue(0, 1), 1, 'B1 spills'); T.eq(sh.getValue(2, 1), 3);
});

T.suite('a volatile name makes its readers volatile', function () {
  // a name for INDIRECT(...) follows the cell it points to
  const wb = T.wb({ C1: '2', B2: '7' });
  const sh = wb.sheets[0];
  wb.tx('n', function () { wb.defineName('N', '=INDIRECT("B"&C1)'); });
  wb.tx('t', function () { wb.setInput(sh, 0, 3, '=N'); });
  T.eq(sh.getValue(0, 3), 7, 'before');
  wb.tx('t', function () { wb.setInput(sh, 1, 1, '8'); });
  T.eq(sh.getValue(0, 3), 8, 'after the cell it points to changes');
});

