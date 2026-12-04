/* Pagination model (js/ui/pagelayout.js pure part: OX.PageSetup). */
(function () {
  'use strict';
  if (!OX.PageSetup) load('js/ui/pagelayout.js');
  const PS = OX.PageSetup;
  function sheetWith(rows, cols) {
    const wb = OX.Workbook.create(1), sh = wb.sheets[0];
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) sh.cells.set(r * 16384 + c, { v: r * 100 + c });
    sh.invalidateExtents();
    return sh;
  }
  const letter = { paper: 'letter' };

  T.suite('pagelayout: defaults & get', function () {
    const sh = sheetWith(1, 1);
    const ps = PS.get(sh);
    T.eq(ps.orientation, 'portrait', 'portrait');
    T.eq(ps.margins.left, 0.7, 'normal margins');
    sh.pageSetup = { orientation: 'landscape', margins: { left: 1 } };
    const g = PS.get(sh);
    T.eq(g.orientation, 'landscape', 'override');
    T.eq(g.margins.left + ',' + g.margins.top, '1,0.75', 'partial margins merged');
  });

  T.suite('pagelayout: paginate', function () {
    // Letter portrait, normal margins: body 7.1in x 9.5in = 681.6 x 912 px. Rows 20px -> 45 rows per page; cols 64px -> 10 per page.
    let sh = sheetWith(100, 3);
    sh.pageSetup = Object.assign({}, letter);
    let pg = PS.paginate(sh);
    T.eq(pg.pages.length, 3, '100 rows -> 3 pages');
    T.eq(pg.pages[0].r2, 44, 'first page rows 0..44');
    T.eq(pg.pages[1].r1, 45, 'second page starts at row 45');
    sh = sheetWith(10, 25);
    sh.pageSetup = Object.assign({}, letter);
    pg = PS.paginate(sh);
    T.eq(pg.pages.length, 3, '25 cols -> 3 pages across');
    T.eq(pg.pages[0].c2, 9, '10 columns per page');
    // landscape fits more columns
    sh.pageSetup = Object.assign({}, letter, { orientation: 'landscape' });
    T.eq(PS.paginate(sh).pages.length, 2, 'landscape: 2 pages across');
    // manual breaks
    sh = sheetWith(30, 2);
    sh.pageSetup = Object.assign({}, letter, { rowBreaks: [10, 20] });
    pg = PS.paginate(sh);
    T.eq(pg.pages.map(function (p) { return p.r1 + '-' + p.r2; }).join(','), '0-9,10-19,20-29', 'manual row breaks');
    // page order
    sh = sheetWith(100, 25);
    sh.pageSetup = Object.assign({}, letter);
    pg = PS.paginate(sh);
    T.eq(pg.pages.length, 9, '3x3 pages');
    T.eq(pg.pages[1].r1 + ',' + pg.pages[1].c1, '45,0', 'down then over');
    sh.pageSetup = Object.assign({}, letter, { pageOrder: 'overThenDown' });
    pg = PS.paginate(sh);
    T.eq(pg.pages[1].r1 + ',' + pg.pages[1].c1, '0,10', 'over then down');
    // scaling 50% -> twice as many rows per page
    sh = sheetWith(100, 3);
    sh.pageSetup = Object.assign({}, letter, { scale: 50 });
    T.eq(PS.paginate(sh).pages.length, 2, '50% scale');
    // fit to 1 page: scale shrinks, manual breaks ignored, never above 100%
    sh.pageSetup = Object.assign({}, letter, { fitToPage: true, fitWidth: 1, fitHeight: 1, rowBreaks: [50] });
    pg = PS.paginate(sh);
    T.eq(pg.pages.length, 1, 'fit to one page');
    T.ok(pg.scale <= 0.45 && pg.scale >= 0.4, 'fit scale ~45% got ' + pg.scale);
    sh = sheetWith(5, 2);
    sh.pageSetup = Object.assign({}, letter, { fitToPage: true, fitWidth: 1, fitHeight: 1 });
    T.eq(PS.paginate(sh).scale, 1, 'never enlarges');
    // fit all columns, automatic height
    sh = sheetWith(100, 25);
    sh.pageSetup = Object.assign({}, letter, { fitToPage: true, fitWidth: 1, fitHeight: 0 });
    pg = PS.paginate(sh);
    T.ok(pg.pages.every(function (p) { return p.c1 === 0 && p.c2 === 24; }), 'all columns on each page');
    // print titles: repeated on later pages only, and reduce space
    sh = sheetWith(100, 3);
    sh.pageSetup = Object.assign({}, letter, { titleRows: { r1: 0, r2: 0 } });
    pg = PS.paginate(sh);
    T.eq(pg.pages[0].titleRows, null, 'first page has titles naturally');
    T.eq(pg.pages[1].titleRows && pg.pages[1].titleRows.r1, 0, 'titles on page 2');
    T.eq(pg.pages[1].r2 - pg.pages[1].r1 + 1, 44, 'title row takes one row of space');
    // print areas: each area separately
    sh.pageSetup = Object.assign({}, letter, { printArea: [{ r1: 0, c1: 0, r2: 4, c2: 1 }, { r1: 10, c1: 2, r2: 12, c2: 2 }] });
    pg = PS.paginate(sh);
    T.eq(pg.pages.length, 2, 'two areas -> two pages');
    T.eq(pg.pages[1].r1 + ',' + pg.pages[1].c1, '10,2', 'second area');
    // hidden rows take no space; first page number
    sh = sheetWith(60, 1);
    for (let r = 0; r < 20; r++) sh.hiddenRows.add(r);
    sh.pageSetup = Object.assign({}, letter, { firstPageNumber: 5 });
    pg = PS.paginate(sh);
    T.eq(pg.pages.length, 1, 'hidden rows do not count');
    T.eq(pg.pages[0].n, 5, 'first page number');
    // empty sheet -> nothing to print
    T.eq(PS.paginate(OX.Workbook.create(1).sheets[0]).pages.length, 0, 'empty sheet');
    // print extent starts at the first used cell and includes fills
    sh = OX.Workbook.create(1).sheets[0];
    sh.cells.set(4 * 16384 + 2, { v: 1 });
    sh.cells.set(6 * 16384 + 5, { s: OX.Style.intern({ fill: '#FF0000' }) });
    const e = PS.printExtent(sh);
    T.eq([e.r1, e.c1, e.r2, e.c2].join(','), '4,2,6,5', 'extent');
  });

  T.suite('pagelayout: header text', function () {
    const t = PS.renderHeaderText('Page &[Page] of &[Pages] — &[Tab] & &[File]', { page: 2, pages: 7, sheet: 'Data', file: 'Book' });
    T.eq(t, 'Page 2 of 7 — Data & Book', 'codes');
  });
})();
