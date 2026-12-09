// SPDX-License-Identifier: MIT OR Apache-2.0
// Random workbooks for the file-format differential tests (tests/io): typed like a user would (numbers, dates,
// times, percentages, currencies, text that looks like numbers, errors, formulas including spilling ones), with
// number formats, fonts, fills, borders, alignment, notes, merges, hidden and sized rows and columns, frozen
// panes, sheet colors, page setup and defined names. Deterministic for a seed.
/* global OX */
'use strict';

function rng(seed) {
  let a = seed >>> 0;
  const next = function () { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return {
    f: next,
    int: function (n) { return Math.floor(next() * n); },
    pick: function (a) { return a[Math.floor(next() * a.length)]; },
    chance: function (p) { return next() < p; }
  };
}

const GEN_TEXT = ['hello', 'Hello World', '  two  spaces  ', 'a,b', 'say "hi"', 'line1\nline2', 'tab\there', 'ünïcödé ✓', '𝄞 music', '<tag> & amp',
  "'00123", "'=not a formula", '00123', '1e5', '12,5', 'TRUE', 'false', '#N/A', '#DIV/0!', '-', '(5)', '$5', '€ 12', '3/4', '2024-01-15',
  'x'.repeat(40), '', ' ', 'Ω≈ç√', 'emoji 😀', 'semi;colon', 'pipe|bar', 'CR\rLF', 'trailing ', ' leading', ' nbsp', 'toString', '__proto__', '2023', '0'];
const GEN_NUM = ['42', '-7', '3.25', '0.1', '1234567.891', '1e-12', '123456789012345', '1E+20', '-0.5', '0', '99.999', '1/15/2024', '2024-02-29',
  '12/31/1899', '1/1/1900', '3/1/1900', '13:45', '13:45:30', '9:05 AM', '2024-01-02 10:30', '12%', '-3.5%', '$1,234.50', '($99)', '1,000',
  '4.5E-3', '7 1/2', '1-Jan', 'Mar-24', '0.000001', '1234567890123'];
const GEN_FORMULA = ['=A1*2', '=SUM(A1:A3)', '=1/0', '=SEQUENCE(3,2)', '=TEXT(A1,"0.00")', '="x"&B1', '=NA()', '=A1>1', '=SQRT(-1)',
  '=TRANSPOSE({1,2,3})', '=ROUND(PI(),4)', '=DATE(2024,5,6)', '=TIME(13,5,0)', '=UPPER("abc")', '=IF(A1>0,"pos","neg")', '=A1:A3',
  '=CONCAT("a","b")', '=LEN(B2)', '=2^0.5', '=-A1', '=AVERAGE(A1:C3)', '=MAX(A:A)', "='My Sheet'!A1+1", '=Sheet1!B2', '=COUNTA(1:1)',
  '=SUM({1,2;3,4})', '=A1&"%"', '=VALUE("12")', '=ISBLANK(Z99)', '=10%', '=TODAY()-TODAY()', '=1E+300*1E+300'];
const GEN_NF = ['0.00', '#,##0', '#,##0.00', 'yyyy-mm-dd', 'm/d/yyyy', 'm/d/yyyy h:mm', 'h:mm:ss', 'h:mm AM/PM', '[h]:mm:ss', '0%', '0.0%', '@',
  '[Red]0.00;(0.00)', '"x"0', 'General', 'dd-mmm-yy', 'mmm d, yyyy', '0.00E+00', '# ?/?', '$#,##0.00', '[$€-x-euro2] #,##0.00', '£#,##0',
  '0.000', 'dddd', 'mmmm yyyy', 'hh:mm:ss.000', '0;-0;"zero"', '#,##0;[Red]-#,##0', 'ss.00', '"$"#,##0_);("$"#,##0)'];
const GEN_COLORS = ['#FF0000', '#00B050', '#0070C0', '#FFFF00', '#7030A0', '#000000', '#FFFFFF', '#C0C0C0'];

/** A random workbook. opts: {sheets, rows, cols, rich (styles, layout, names), headers (first row text)} */
function genBook(seed, opts) {
  opts = opts || {};
  const R = rng(seed);
  const wb = OX.Workbook.create(1);
  const nsheets = opts.sheets || 1 + R.int(3);
  const names = ['Sheet1', 'My Sheet', 'Data', "It's", 'Résumé', 'S2'];
  wb.sheets[0].name = names[0];
  for (let i = 1; i < nsheets; i++) wb.sheets.push(new OX.Sheet(wb, names[i]));
  wb.beginTx('gen');
  wb.sheets.forEach(function (sh, si) {
    const rows = opts.rows || 2 + R.int(14), cols = opts.cols || 1 + R.int(7);
    if (opts.headers !== false && R.chance(0.8)) {
      for (let c = 0; c < cols; c++) wb.setInput(sh, 0, c, R.chance(0.15) ? R.pick(GEN_NUM) : R.pick(GEN_TEXT));
    }
    for (let r = 1; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const x = R.f();
        if (x < 0.15) continue;
        let input = x < 0.45 ? R.pick(GEN_NUM) : x < 0.75 ? R.pick(GEN_TEXT) : R.pick(GEN_FORMULA);
        if (si > 0 && input.indexOf("'My Sheet'") >= 0) input = '=A1';
        const res = wb.setInput(sh, r, c, input);
        if (!res.ok) wb.setInput(sh, r, c, 'bad');
      }
    }
    if (opts.rich !== false) {
      for (let k = 0; k < 2 + R.int(10); k++) {
        const r = R.int(rows + 2), c = R.int(cols + 1);
        const patch = {};
        if (R.chance(0.5)) patch.nf = R.pick(GEN_NF);
        if (R.chance(0.2)) patch.b = true;
        if (R.chance(0.15)) patch.i = true;
        if (R.chance(0.1)) patch.u = R.chance(0.5) ? true : 'double';
        if (R.chance(0.08)) patch.st = true;
        if (R.chance(0.15)) patch.color = R.pick(GEN_COLORS);
        if (R.chance(0.15)) patch.fill = R.pick(GEN_COLORS);
        if (R.chance(0.1)) patch.sz = R.pick([8, 9, 10.5, 12, 14, 18]);
        if (R.chance(0.1)) patch.font = R.pick(['Arial', 'Times New Roman', 'Courier']);
        if (R.chance(0.15)) patch.ha = R.pick(['left', 'center', 'right', 'justify']);
        if (R.chance(0.1)) patch.va = R.pick(['top', 'middle', 'bottom']);
        if (R.chance(0.1)) patch.wrap = true;
        if (R.chance(0.05)) patch.rot = R.pick([45, -30, 90]);
        if (R.chance(0.05)) patch.ind = 1 + R.int(3);
        if (R.chance(0.15)) { const b = { s: R.pick(['thin', 'medium', 'thick', 'double', 'dashed', 'dotted', 'hair']), c: R.pick(GEN_COLORS) }; patch[R.pick(['bl', 'br', 'bt', 'bb'])] = b; }
        wb.setStyle(sh, r, c, OX.Style.merge(sh.styleAt(r, c), patch));
      }
      if (R.chance(0.3)) { const k = R.int(cols + 2), st = OX.Style.intern({ nf: R.pick(GEN_NF) }); if (st) sh.colStyles.set(k, st); } // (the page never keeps a null style: setMapValue deletes it)
      if (R.chance(0.3)) { const k = R.int(rows + 2), st = OX.Style.intern({ b: true, nf: R.pick(GEN_NF) }); if (st) sh.rowStyles.set(k, st); }
      if (R.chance(0.3)) wb.setNote(sh, R.int(rows), R.int(cols), R.pick(['note', 'two\nlines', 'x  y', 'ünï']));
      if (R.chance(0.3)) sh.colWidths.set(R.int(cols + 2), R.pick([20, 100, 150.5, 64]));
      if (R.chance(0.3)) sh.rowHeights.set(R.int(rows + 2), R.pick([10, 30, 45, 20]));
      if (R.chance(0.2)) sh.hiddenRows.add(R.int(rows + 2));
      if (R.chance(0.2)) sh.hiddenCols.add(R.int(cols + 2));
      if (R.chance(0.1)) sh.filterHidden.add(1 + R.int(rows));
      if (R.chance(0.25)) { const r1 = R.int(rows), c1 = R.int(cols); sh.merges.push({ r1: r1, c1: c1, r2: r1 + R.int(2), c2: c1 + 1 + R.int(2) }); }
      if (R.chance(0.2)) sh.freezeRows = 1 + R.int(2);
      if (R.chance(0.2)) sh.freezeCols = R.int(2);
      if (R.chance(0.15)) sh.showGrid = false;
      if (R.chance(0.15)) sh.zoom = R.pick([0.5, 0.75, 1.5, 2]);
      if (R.chance(0.15)) sh.tabColor = R.pick(GEN_COLORS);
      if (si > 0 && R.chance(0.15)) sh.hidden = true;
      if (R.chance(0.25)) {
        const ps = {};
        if (R.chance(0.5)) ps.orientation = 'landscape';
        if (R.chance(0.5)) ps.paper = R.pick(['a4', 'legal', 'letter', 'a3']);
        if (R.chance(0.4)) ps.margins = { top: 1, bottom: 0.5, left: 0.25, right: 0.25, header: 0.3, footer: 0.3 };
        if (R.chance(0.3)) ps.header = { left: '', center: '&[Tab]', right: 'Page &[Page] of &[Pages]' };
        if (R.chance(0.3)) ps.footer = { left: '&[File]', center: '', right: '&[Date]' };
        if (R.chance(0.3)) { ps.fitToPage = true; ps.fitWidth = 1; ps.fitHeight = R.int(2); } else if (R.chance(0.3)) ps.scale = R.pick([50, 75, 120]);
        if (R.chance(0.3)) ps.gridlines = true;
        if (R.chance(0.3)) ps.headings = true;
        if (R.chance(0.2)) ps.centerH = true;
        if (R.chance(0.2)) ps.centerV = true;
        if (R.chance(0.2)) ps.pageOrder = 'overThenDown';
        if (R.chance(0.2)) ps.firstPageNumber = 3;
        if (R.chance(0.3)) ps.printArea = [{ r1: 0, c1: 0, r2: rows - 1, c2: cols - 1 }];
        if (R.chance(0.2)) ps.rowBreaks = [1 + R.int(rows)];
        if (R.chance(0.2)) ps.colBreaks = [1 + R.int(cols)];
        sh.pageSetup = ps;
      }
    }
  });
  if (opts.rich !== false) {
    if (R.chance(0.4)) wb.defineName('Total', 'SUM(Sheet1!$A$1:$A$5)');
    if (R.chance(0.4)) wb.defineName('Rate', '0.07');
    if (R.chance(0.3)) wb.defineName('Pick', '$B$2', wb.sheets[wb.sheets.length - 1].name);
    if (R.chance(0.3)) wb.defineName('Area', 'Sheet1!$A$1:$C$3');
    wb.props.title = R.chance(0.3) ? 'Title ✓' : '';
    wb.props.author = R.chance(0.3) ? 'Someone <x>' : '';
  }
  wb.commitTx();
  wb.undoStack = []; wb.redoStack = [];
  wb.activeSheet = R.int(wb.sheets.length);
  wb.recalc();
  return wb;
}
