/* Formula IDE (lexer, formatting, step evaluation) and auditing analysis (error explanations, trace arrows). */
(function () {
  if (typeof load === 'function') { if (!OX.FormulaIDE) load('js/ui/formula-ide.js'); if (!OX.Audit) load('js/ui/audit.js'); }
  const IDE = OX.FormulaIDE, A = OX.Audit;
  const types = function (s) { return IDE.lex(s).filter(function (t) { return t.t !== 'ws'; }).map(function (t) { return t.t; }).join(' '); };

  T.suite('formula-ide: lexer', function () {
    T.eq(types('=SUM(A1:B2,Sheet2!C3,"x",1.5)+foo'), 'eq fn paren ref comma ref comma str comma num paren op name');
    T.eq(types("='My Sheet'!$A$1*2%"), 'eq ref op num op');
    T.eq(types('=IF(TRUE,#N/A,{1,2;3,4})'), 'eq fn paren bool comma err comma brace num comma num semi num comma num brace paren');
    T.eq(types('=A1#+Table1[Col]+[@Qty]'), 'eq ref op sref op sref');
    T.eq(types('=SUM(1:3,B:C)'), 'eq fn paren ref comma ref paren');
    T.eq(types('=LOG10(100)'), 'eq fn paren num paren');
    // lenient on incomplete input
    T.eq(types('=CONCAT("abc'), 'eq fn paren str');
    T.ok(IDE.lex('=CONCAT("abc')[3].open, 'unterminated string flagged');
    T.ok(IDE.lex('=")"')[1].t === 'str', 'paren inside string is part of the string');
    const ref = IDE.lex("='Q1 Data'!B2:C9").filter(function (t) { return t.t === 'ref'; })[0];
    T.eq(ref.sheet, 'Q1 Data'); T.eq(ref.ref, 'B2:C9'); T.eq(ref.s, 1);
    // parens
    const p = IDE.lex('=SUM((1+2)*3');
    const parens = p.filter(function (t) { return t.t === 'paren'; });
    T.ok(parens[0].unbalanced && parens[0].fn, 'outer function paren unclosed');
    T.ok(!parens[1].unbalanced && parens[1].match !== undefined, 'inner paren matched');
    T.ok(IDE.lex('=1)')[2].unbalanced, 'stray close paren');
    // reference colours follow the same order as the grid highlights (refs to missing sheets skipped)
    const wb = T.wb({ A1: '1' });
    const col = IDE.assignRefColors(IDE.lex('=A1+Nope!B2+C3:D4'), wb, wb.sheets[0]).filter(function (t) { return t.t === 'ref'; }).map(function (t) { return t.color; });
    T.eq(col, [0, undefined, 1]);
  });

  T.suite('formula-ide: format formula', function () {
    const f = '=IF(SUM(A1:A10)>100,VLOOKUP(B1,Sheet2!A:C,3,FALSE),"small")';
    const pretty = IDE.format(f);
    T.ok(/\n/.test(pretty), 'nested formula is broken over lines');
    T.eq(pretty.split('\n')[0], '=IF(');
    T.eq(pretty.split('\n')[1], '    SUM(A1:A10)>100,');
    T.eq(pretty.split('\n').pop(), ')');
    T.eq(IDE.compact(pretty), f);
    T.eq(IDE.toggleFormat(pretty), f);
    T.eq(IDE.toggleFormat(f), pretty);
    // a formatted formula parses to the same AST
    T.eq(OX.Formula.toString(OX.Formula.parse(pretty)), f.slice(1));
    // LET puts each binding on its own line
    const let1 = IDE.format('=LET(x,A1*2,y,SUM(B1:B3),x+y)');
    T.eq(let1, '=LET(\n    x, A1*2,\n    y, SUM(B1:B3),\n    x+y\n)');
    T.eq(IDE.format('=A1+1'), '=A1+1');
    let threw = false; try { IDE.format('=SUM(1,'); } catch (e) { threw = true; }
    T.ok(threw, 'invalid formula is not formatted');
    T.eq(IDE.compact('=SUM( 1 ,\n  "a b" )'), '=SUM(1,"a b")');
  });

  T.suite('formula-ide: evaluate formula steps', function () {
    const wb = T.wb({ A1: '3', B1: '7', C1: '=IF(A1>0,A1*2,B1)', D1: '=C1+SUM(A1:B1)', E1: '=IFERROR(1/0,"none")' });
    const sh = wb.sheets[0];
    const s = new OX.EvalSession(wb, sh, 0, 2);
    const seq = [s.top.text()];
    let guard = 0;
    while (!s.done && guard++ < 20) { s.evaluate(); seq.push(s.top.text()); }
    T.eq(seq, ['=IF(A1>0,A1*2,B1)', '=IF(3>0,A1*2,B1)', '=IF(TRUE,A1*2,B1)', '=IF(TRUE,3*2,B1)', '=IF(TRUE,6,B1)', '=6']);
    // the next sub-expression is marked
    s.restart();
    const segs = s.top.render().filter(function (x) { return x.cls === 'next'; });
    T.eq(segs.map(function (x) { return x.text; }), ['A1']);
    // ranges stay as references until their function is evaluated; Step In / Step Out
    const d = new OX.EvalSession(wb, sh, 0, 3);
    T.ok(d.canStepIn(), 'C1 is a formula cell -> Step In');
    d.stepIn();
    T.eq(d.frames.length, 2);
    T.eq(d.top.text(), '=IF(A1>0,A1*2,B1)');
    guard = 0; while (!d.top.done && guard++ < 20) d.evaluate();
    T.eq(d.top.text(), '=6');
    d.stepOut();
    T.eq(d.top.text(), '=6+SUM(A1:B1)');
    d.evaluate();
    T.eq(d.top.text(), '=6+10');
    d.evaluate();
    T.eq(d.top.text(), '=16');
    T.ok(d.done, 'finished');
    // IFERROR evaluates the fallback only when the value is an error
    const e = new OX.EvalSession(wb, sh, 0, 4);
    const eseq = [e.top.text()]; guard = 0;
    while (!e.done && guard++ < 20) { e.evaluate(); eseq.push(e.top.text()); }
    T.eq(eseq, ['=IFERROR(1/0,"none")', '=IFERROR(#DIV/0!,"none")', '="none"']);
  });

  T.suite('audit: error explanations', function () {
    const wb = T.wb({
      A1: '10', A2: '', B1: '=A1/A2', B2: '=B1*2', B3: '=VLOOKUP("Kiwi",D1:E3,2,FALSE)', B4: '=VLOKUP(1,D1:E3,2)', B5: '=SUMM(A1)',
      B6: '=A1+"abc"', B7: '=AVERAGE(F1:F3)', B8: '=SQRT(-4)', B9: '=NA()', B10: '=Undefinedname+1', B11: '=SUM(B1:B2)',
      D1: 'Apple', E1: '1', D2: 'Pear', E2: '2', D3: 'Plum', E3: '3',
      G1: '=SEQUENCE(3)', G3: 'x', B12: '=IF(A1>0,1,B1)', B13: '=IF(A1<0,1,B1)', B14: '=MOD(5,0)'
    });
    const sh = wb.sheets[0];
    const ex = function (a) { const p = OX.parseAddr(a); return A.explain(wb, sh, p.r, p.c); };
    const e1 = ex('B1');
    T.eq(e1.code, '#DIV/0!');
    T.ok(/divides by A2, which is empty/.test(e1.message), e1.message);
    const e2 = ex('B2');
    T.ok(/comes from B1/.test(e2.message) && /divides by A2/.test(e2.message), e2.message);
    T.eq(OX.addr(e2.root.r, e2.root.c), 'B1');
    T.ok(/VLOOKUP couldn't find "Kiwi" in the first column of D1:E3/.test(ex('B3').message), ex('B3').message);
    T.eq(ex('B4').code, '#NAME?');
    T.eq(ex('B4').suggestion, 'VLOOKUP');
    T.ok(/"VLOKUP" isn't a known function. Did you mean VLOOKUP\?/.test(ex('B4').message), ex('B4').message);
    T.eq(ex('B5').suggestion, 'SUM');
    T.ok(/can't use the text "abc"/.test(ex('B6').message), ex('B6').message);
    T.ok(/AVERAGE found no numbers to average in F1:F3/.test(ex('B7').message), ex('B7').message);
    T.ok(/negative number/.test(ex('B8').message), ex('B8').message);
    T.ok(/NA\(\)/.test(ex('B9').message), ex('B9').message);
    T.ok(/name "Undefinedname" isn't defined/.test(ex('B10').message), ex('B10').message);
    T.ok(/comes from B1/.test(ex('B11').message), ex('B11').message);
    T.eq(ex('B12'), null);
    T.ok(/comes from B1/.test(ex('B13').message), 'IF follows the chosen branch');
    T.ok(/MOD's divisor/.test(ex('B14').message), ex('B14').message);
    const sp = ex('G1');
    T.eq(sp.code, '#SPILL!');
    T.ok(/spill range G1:G3 isn't empty: G3 contains "x"/.test(sp.message), sp.message);
    T.eq(sp.blockers.map(function (b) { return OX.addr(b.r, b.c); }), ['G3']);
    T.eq(ex('A1'), null);
    // deleted references
    const w3 = T.wb({ C1: '=#REF!+1' });
    T.ok(/no longer exists/.test(A.explain(w3, w3.sheets[0], 0, 2).message), 'referr');
  });

  T.suite('audit: issues + suggestions', function () {
    const wb = T.wb({ A1: "'123", A2: 'abc', A3: '=1/0', A4: '5' });
    const sh = wb.sheets[0];
    T.eq(A.issueOf(sh.getCell(0, 0)), 'text');
    T.eq(A.issueOf(sh.getCell(1, 0)), null);
    T.eq(A.issueOf(sh.getCell(2, 0)), 'error');
    T.eq(A.issueOf(sh.getCell(3, 0)), null);
    T.eq(A.suggest('XLOKUP', Object.keys(OX.Functions)), 'XLOOKUP');
    T.eq(A.suggest('CONCATENAT', Object.keys(OX.Functions)), 'CONCATENATE');
    T.eq(A.suggest('ZZZZQQ', Object.keys(OX.Functions)), null);
  });

  T.suite('audit: trace arrows', function () {
    const wb = T.wb({ A1: '1', A2: '2', B1: '=SUM(A1:A2)', C1: '=B1*2', D1: '=C1+Data!A1', 'Data!A1': '5', 'Data!B1': '=Sheet1!C1' }, ['Sheet1', 'Data']);
    const sh = wb.sheets[0], data = wb.sheets[1];
    let arr = A.computeArrows(wb, [{ kind: 'prec', sheet: sh, r: 0, c: 3, levels: 1 }]);
    T.eq(arr.length, 2);
    T.ok(arr.some(function (a) { return a.from.sheet === data && a.from.r1 === 0 && a.from.c1 === 0; }), 'cross-sheet precedent');
    arr = A.computeArrows(wb, [{ kind: 'prec', sheet: sh, r: 0, c: 3, levels: 2 }]);
    T.eq(arr.length, 3, 'second level adds B1 -> C1');
    arr = A.computeArrows(wb, [{ kind: 'prec', sheet: sh, r: 0, c: 3, levels: 3 }]);
    T.ok(arr.some(function (a) { return a.from.r1 === 0 && a.from.r2 === 1 && a.from.c1 === 0; }), 'range box A1:A2 at level 3');
    arr = A.computeArrows(wb, [{ kind: 'dep', sheet: sh, r: 0, c: 2, levels: 1 }]);
    T.eq(arr.map(function (a) { return a.to.sheet.name + '!' + OX.addr(a.to.r, a.to.c); }).sort(), ['Data!B1', 'Sheet1!D1']);
    arr = A.computeArrows(wb, [{ kind: 'dep', sheet: sh, r: 1, c: 0, levels: 1 }]);
    T.eq(arr.length, 1, 'A2 feeds B1 via the range');
    // error tracing follows only the erroring path, in red
    const we = T.wb({ A1: '0', A2: '5', B1: '=A2/A1', C1: '=B1+A2' });
    arr = A.computeArrows(we, [{ kind: 'err', sheet: we.sheets[0], r: 0, c: 2, levels: 1 }]);
    T.eq(arr.length, 1);
    T.ok(arr[0].err && arr[0].from.c1 === 1, 'C1 <- B1 (red)');
  });
})();
