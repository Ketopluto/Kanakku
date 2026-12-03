setTimeout(function () {
  const app = OX.app, wb = app.wb, sh = app.sheet;
  const rows = [['Region', 'Product', 'Q1', 'Q2', 'Q3', 'Q4', 'Total', 'Growth'],
    ['East', 'Widgets', 1200, 1350, 1500, 1720], ['West', 'Widgets', 980, 1010, 1100, 990], ['North', 'Gadgets', 1500, 1420, 1610, 1900],
    ['South', 'Gadgets', 760, 890, 940, 1210], ['East', 'Gizmos', 430, 520, 515, 610], ['West', 'Gizmos', 1110, 1205, 1300, 1420]];
  wb.tx('demo', function () {
    rows.forEach(function (r, i) { r.forEach(function (v, j) { wb.setInput(sh, i, j, String(v)); }); });
    for (let i = 1; i < rows.length; i++) { wb.setInput(sh, i, 6, '=SUM(C' + (i + 1) + ':F' + (i + 1) + ')'); wb.setInput(sh, i, 7, '=F' + (i + 1) + '/C' + (i + 1) + '-1'); }
    wb.setInput(sh, 7, 0, 'Total'); for (let c = 2; c <= 6; c++) wb.setInput(sh, 7, c, '=SUM(' + OX.colToName(c) + '2:' + OX.colToName(c) + '7)');
    wb.setInput(sh, 9, 0, 'Top product'); wb.setInput(sh, 9, 2, '=XLOOKUP(MAX(G2:G7),G2:G7,B2:B7)');
    wb.setInput(sh, 10, 0, 'A long note that overflows into empty neighbouring cells');
    wb.setInput(sh, 11, 0, 'Unique regions'); wb.setInput(sh, 11, 2, '=SORT(UNIQUE(A2:A7))');
    wb.setNote(sh, 9, 2, 'Highest yearly total');
  });
  OX.Ops.applyStyle(wb, sh, OX.parseRange('A1:H1'), { b: true, fill: '#217346', color: '#FFFFFF', ha: 'center' });
  OX.Ops.applyStyle(wb, sh, OX.parseRange('C2:G8'), { nf: '#,##0' });
  OX.Ops.applyStyle(wb, sh, OX.parseRange('H2:H7'), { nf: '0.0%' });
  OX.Ops.applyStyle(wb, sh, OX.parseRange('A8:H8'), { b: true });
  OX.Ops.applyBorders(wb, sh, OX.parseRange('A8:H8'), 'top', '#000000', 'thin');
  OX.Ops.applyBorders(wb, sh, OX.parseRange('A8:H8'), 'bottomDouble', '#000000');
  wb.tx('cf', function () { wb.setProp(sh, 'condFormats', [{ ranges: [OX.parseRange('H2:H7')], type: 'colorScale', colors: ['#F8696B', '#FFEB84', '#63BE7B'] }, { ranges: [OX.parseRange('G2:G7')], type: 'dataBar', color: '#638EC6' }]); });
  OX.Ops.freeze(wb, sh, 1, 0);
  app.grid.selectRect(OX.parseRange('B1:F7'));
  app.cmd('chart', 'column');
  wb.tx('c', function () { sh.charts[0].x = 600; sh.charts[0].y = 10; sh.charts[0].title = 'Quarterly sales'; });
  app.charts.render();
  app.grid.select(11, 2);
  app.grid.requestRender();
}, 300);
