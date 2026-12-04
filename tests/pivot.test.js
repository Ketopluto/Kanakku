/* PivotTable engine (js/core/pivot.js) */
(function () {
  const P = OX.Pivot;
  const SRC = [
    ['Region', 'Rep', 'Product', 'Date', 'Sales', 'Units'],
    ['East', 'Ann', 'A', '1/15/2023', '100', '1'],
    ['East', 'Bob', 'B', '2/10/2023', '200', '2'],
    ['West', 'Cid', 'A', '4/5/2023', '150', '3'],
    ['West', 'Ann', 'B', '1/20/2024', '50', '4'],
    ['east', 'Ann', 'A', '3/3/2024', '300', '5'],
    ['North', 'Bob', 'A', '7/7/2024', 'n/a', '6'],
    ['', 'Cid', 'B', '8/8/2024', '25', '7']
  ];
  function book() {
    const cells = {};
    SRC.forEach(function (row, i) { row.forEach(function (v, j) { if (v !== '') cells[OX.addr(i, j)] = v; }); });
    return T.wb(cells);
  }
  const wb = book();
  const data = P.readSource(wb, 'Sheet1!A1:F8');
  function grid(cfg) { const res = P.compute(data, cfg); return res.cells.map(function (row) { return row.map(function (c) { return c ? c.v : null; }); }); }
  function col(g, c) { return g.map(function (r) { return r[c]; }); }
  function find(g, label) { for (let i = 0; i < g.length; i++) if (g[i][0] === label) return g[i]; return null; }

  T.suite('pivot source', function () {
    T.ok(!data.error, 'reads source: ' + data.error);
    T.eq(data.fields.map(function (f) { return f.name; }).join(','), 'Region,Rep,Product,Date,Sales,Units', 'field names');
    T.eq(data.rows.length, 7, 'row count');
    T.ok(data.fields[3].date, 'date field detected');
    T.ok(data.fields[4].numeric && !data.fields[0].numeric, 'numeric detection');
    const wb2 = T.wb({ A1: 'x', C1: 'y', A2: '1', B2: '2', C2: '3' });
    T.ok(/heading/.test(P.readSource(wb2, 'A1:C2').error || ''), 'blank header rejected');
    T.ok(P.readSource(wb2, 'Nope!A1:B2').error, 'missing sheet');
    T.ok(P.readSource(wb2, 'A1:C1').error, 'needs data rows');
    const wb3 = T.wb({ A1: 'Name', B1: 'Name', A2: 'a', B2: 'b' });
    T.eq(P.readSource(wb3, 'A1:B2').fields[1].name, 'Name2', 'duplicate headers made unique');
    T.eq(P.readSource(wb3, 'A:B').rows.length, 1, 'whole columns clipped to used range');
    if (OX.Tables && OX.Tables.create) {
      const wb4 = T.wb({ A1: 'K', B1: 'V', A2: 'a', B2: '1', A3: 'b', B3: '2' });
      wb4.tx('t', function () { OX.Tables.create(wb4, wb4.sheets[0], { r1: 0, c1: 0, r2: 2, c2: 1 }, { name: 'Sales', hasHeaders: true }); });
      const tn = OX.Tables.list(wb4)[0];
      const td = tn ? P.readSource(wb4, tn.t.name) : { error: 'no table' };
      T.ok(!td.error && td.rows.length === 2 && td.table === tn.t.name, 'table name as source: ' + (td.error || ''));
    }
  });

  T.suite('pivot basic aggregation', function () {
    const g = grid({ rows: ['Region'], values: [{ field: 'Sales', agg: 'sum' }] });
    T.eq(g[0], ['Row Labels', 'Sum of Sales'], 'header');
    T.eq(col(g, 0), ['Row Labels', 'East', 'North', 'West', '(blank)', 'Grand Total'], 'items sorted, case-insensitive, blank last');
    T.eq(col(g, 1).slice(1), [600, 0, 200, 25, 825], 'sums (text ignored)');
    const cnt = grid({ rows: ['Region'], values: [{ field: 'Sales', agg: 'count' }, { field: 'Sales', agg: 'countNums' }] });
    T.eq(cnt[0], ['Row Labels', 'Count of Sales', 'Count Numbers of Sales'], 'two value headers');
    T.eq(find(cnt, 'North'), ['North', 1, 0], 'count vs count numbers');
    T.eq(find(cnt, 'Grand Total'), ['Grand Total', 7, 6], 'count totals');
    const st = grid({ rows: ['Region'], values: ['average', 'max', 'min', 'product', 'stdDev', 'stdDevp', 'var', 'varp'].map(function (a) { return { field: 'Sales', agg: a }; }) });
    const east = find(st, 'East');
    T.eq(east.slice(1, 5), [200, 300, 100, 6000000], 'avg/max/min/product');
    T.eq(east[5], 100, 'stdDev (sample)'); T.eq(east[6], Math.sqrt(20000 / 3), 'stdDevp'); T.eq(east[7], 10000, 'var'); T.eq(east[8], 20000 / 3, 'varp');
    const north = find(st, 'North');
    T.eq(north[1], '#DIV/0!', 'average of no numbers'); T.eq(north[2], 0, 'max of no numbers'); T.eq(north[5], '#DIV/0!', 'stdDev n<2');
    T.eq(P.compute(data, { rows: ['Region'], values: [{ field: 'Sales', name: 'Revenue' }] }).cells[0][1].v, 'Revenue', 'custom value name');
  });

  T.suite('pivot columns and layouts', function () {
    const g = grid({ rows: ['Region'], cols: ['Product'], values: [{ field: 'Sales' }] });
    T.eq(g[0].slice(0, 2), ['Sum of Sales', 'Column Labels'], 'caption row');
    T.eq(g[1], ['Row Labels', 'A', 'B', 'Grand Total'], 'column items');
    T.eq(find(g, 'East'), ['East', 400, 200, 600], 'cross tab');
    T.eq(find(g, 'North'), ['North', 0, null, 0], 'missing combination is empty');
    T.eq(find(g, 'Grand Total'), ['Grand Total', 550, 275, 825], 'grand total row');
    const e = grid({ rows: ['Region'], cols: ['Product'], values: [{ field: 'Sales' }], emptyText: '-' });
    T.eq(find(e, 'North')[2], '-', 'empty cells shown as');
    T.eq(find(e, 'North')[1], 0, 'zero is not empty');
    const ng = grid({ rows: ['Region'], cols: ['Product'], values: [{ field: 'Sales' }], rowGrand: false, colGrand: false });
    T.eq(ng[1], ['Row Labels', 'A', 'B'], 'no grand total column');
    T.ok(!find(ng, 'Grand Total'), 'no grand total row');
    // two row fields
    const two = { rows: ['Region', 'Product'], values: [{ field: 'Sales' }] };
    const c = grid(two);
    T.eq(col(c, 0).slice(1, 4), ['East', 'A', 'B'], 'compact nests in one column');
    T.eq(col(c, 1).slice(1, 4), [600, 400, 200], 'compact subtotal on parent row');
    const res = P.compute(data, two);
    T.eq(res.cells[2][0].l, 1, 'compact indent level');
    T.eq(res.cells[1][0].k, 'p', 'parent role');
    const b = grid(Object.assign({ subtotals: 'bottom' }, two));
    T.eq(b[1], ['East', null], 'bottom subtotals: parent has no values');
    T.eq(b[4], ['East Total', 600], 'subtotal row at bottom');
    const none = grid(Object.assign({ subtotals: 'none' }, two));
    T.eq(none[1], ['East', null], 'subtotals off');
    T.ok(!find(none, 'East Total'), 'no subtotal row');
    const t = grid(Object.assign({ layout: 'tabular' }, two));
    T.eq(t[0], ['Region', 'Product', 'Sum of Sales'], 'tabular header has field names');
    T.eq(t[1], ['East', 'A', 400], 'tabular parent on first child row');
    T.eq(t[2], [null, 'B', 200], 'tabular does not repeat labels');
    T.eq(t[3], ['East Total', null, 600], 'tabular subtotal');
    const tr = grid(Object.assign({ layout: 'tabular', repeatLabels: true }, two));
    T.eq(tr[2], ['East', 'B', 200], 'repeat item labels');
    const o = grid(Object.assign({ layout: 'outline' }, two));
    T.eq(o[1], ['East', null, 600], 'outline parent row');
    T.eq(o[2], [null, 'A', 400], 'outline child in next column');
    const fs = { Product: { subtotal: false } };
    T.eq(grid({ rows: ['Product', 'Region'], values: [{ field: 'Sales' }], fields: fs })[1], ['A', null], 'per-field subtotal off');
    // multiple values with columns
    const mv = grid({ rows: ['Region'], cols: ['Product'], values: [{ field: 'Sales' }, { field: 'Units' }] });
    T.eq(mv[1].slice(0, 6), [null, 'A', null, 'B', null, 'Grand Total'], 'item spans value columns');
    T.eq(mv[2], ['Row Labels', 'Sum of Sales', 'Sum of Units', 'Sum of Sales', 'Sum of Units', 'Total Sum of Sales', 'Total Sum of Units'], 'values level');
    T.eq(find(mv, 'East'), ['East', 400, 6, 200, 2, 600, 8], 'values per item');
    // values only
    T.eq(grid({ values: [{ field: 'Sales' }] }), [['Sum of Sales'], [825]], 'values only');
    T.eq(grid({ cols: ['Product'], values: [{ field: 'Sales' }] })[2], ['Sum of Sales', 550, 275, 825], 'columns without rows');
    T.eq(grid({ rows: ['Region'] }).length, 6, 'rows without values lists items');
    T.eq(P.compute(data, { rows: ['Gone'], values: [{ field: 'Sales' }] }).cells[0][0].v, 'Sum of Sales', 'missing fields dropped');
  });

  T.suite('pivot show values as', function () {
    const base = function (sa) { return grid({ rows: ['Region'], cols: ['Product'], values: [{ field: 'Sales', showAs: sa }] }); };
    T.eq(find(base({ type: 'pctGrand' }), 'East')[3], 600 / 825, '% of grand total');
    const pc = base({ type: 'pctCol' });
    T.eq(find(pc, 'East')[1], 400 / 550, '% of column total');
    T.eq(find(pc, 'Grand Total'), ['Grand Total', 1, 1, 1], 'column totals are 100%');
    T.eq(find(base({ type: 'pctRow' }), 'East').slice(1), [400 / 600, 200 / 600, 1], '% of row total');
    const d = base({ type: 'diff', field: 'Product', item: 's:a' });
    T.eq(find(d, 'East'), ['East', null, -200, null], 'difference from item (base blank, totals blank)');
    const prev = grid({ rows: ['Region'], values: [{ field: 'Sales', showAs: { type: 'diff', field: 'Region', item: '(previous)' } }] });
    T.eq(col(prev, 1).slice(1), [null, -600, 200, -175, null], 'difference from previous');
    const pof = grid({ rows: ['Region'], values: [{ field: 'Sales', showAs: { type: 'pctOf', field: 'Region', item: 's:east' } }] });
    T.eq(find(pof, 'West')[1], 200 / 600, '% of item');
    const run = grid({ rows: ['Region'], values: [{ field: 'Sales', showAs: { type: 'running', field: 'Region' } }] });
    T.eq(col(run, 1).slice(1), [600, 600, 800, 825, null], 'running total');
    const res = P.compute(data, { rows: ['Region'], values: [{ field: 'Sales', showAs: { type: 'pctGrand' } }] });
    T.eq(res.cells[1][1].nf, '0.00%', 'percent format for % calcs');
  });

  T.suite('pivot grouping', function () {
    const y = grid({ rows: ['Date'], values: [{ field: 'Sales' }], fields: { Date: { group: { type: 'date', by: ['years'] } } } });
    T.eq(y.slice(1), [['2023', 450], ['2024', 375], ['Grand Total', 825]], 'years');
    const yq = grid({ rows: ['Date'], values: [{ field: 'Sales' }], fields: { Date: { group: { type: 'date', by: ['years', 'quarters'] } } } });
    T.eq(col(yq, 0).slice(1, 4), ['2023', 'Qtr1', 'Qtr2'], 'years > quarters');
    T.eq(col(yq, 1).slice(1, 4), [450, 300, 150], 'quarter sums');
    const m = grid({ rows: ['Date'], values: [{ field: 'Sales' }], fields: { Date: { group: { type: 'date', by: ['months'] } } } });
    T.eq(col(m, 0).slice(1, 4), ['Jan', 'Feb', 'Mar'], 'months across years, in calendar order');
    T.eq(m[1][1], 150, 'January both years');
    const n = grid({ rows: ['Units'], values: [{ field: 'Sales' }], fields: { Units: { group: { type: 'number', start: 1, end: 9, by: 3 } } } });
    T.eq(n.slice(1, 4), [['1-3', 450], ['4-6', 350], ['7-9', 25]], 'number intervals');
    const auto = P.compute(data, { rows: ['Units'], values: [{ field: 'Sales' }], fields: { Units: { group: { type: 'number', by: 5 } } } });
    T.eq(auto.cells[1][0].v, '1-5', 'auto start');
  });

  T.suite('pivot sorting and filtering', function () {
    const s = function (fs) { return col(grid({ rows: ['Region'], values: [{ field: 'Sales' }], fields: { Region: fs } }), 0).slice(1); };
    T.eq(s({ sort: { by: 'label', dir: 'desc' } }), ['West', 'North', 'East', '(blank)', 'Grand Total'], 'label desc, blank last');
    T.eq(s({ sort: { by: 'value', dir: 'desc' } }), ['East', 'West', '(blank)', 'North', 'Grand Total'], 'value desc');
    T.eq(s({ sort: { by: 'value', dir: 'asc' } }), ['North', '(blank)', 'West', 'East', 'Grand Total'], 'value asc');
    const hid = grid({ rows: ['Region'], values: [{ field: 'Sales' }], fields: { Region: { hidden: ['s:east'] } } });
    T.eq(find(hid, 'Grand Total')[1], 225, 'hidden items excluded from totals');
    T.eq(s({ labelFilter: { op: 'begins', v: 'w' } }), ['West', 'Grand Total'], 'label filter begins with');
    T.eq(s({ labelFilter: { op: 'contains', v: 'r' } }), ['North', 'Grand Total'], 'label filter contains');
    T.eq(s({ valueFilter: { op: 'gt', v: 100, vi: 0 } }), ['East', 'West', 'Grand Total'], 'value filter');
    T.eq(s({ valueFilter: { op: 'between', v: 20, v2: 300, vi: 0 } }), ['West', '(blank)', 'Grand Total'], 'value filter between');
    const top = grid({ rows: ['Region'], values: [{ field: 'Sales' }], fields: { Region: { top: { n: 2, dir: 'top', vi: 0 } } } });
    T.eq(top.slice(1), [['East', 600], ['West', 200], ['Grand Total', 800]], 'top 2 (totals follow)');
    T.eq(s({ top: { n: 1, dir: 'bottom', vi: 0 } }), ['North', 'Grand Total'], 'bottom 1');
    T.eq(s({ top: { n: 70, by: 'sum', vi: 0 } }), ['East', 'Grand Total'], 'top 70% by sum');
    // nested top N within each parent
    const nested = grid({ rows: ['Region', 'Rep'], values: [{ field: 'Sales' }], fields: { Rep: { top: { n: 1, vi: 0 } } } });
    T.eq(col(nested, 0).slice(1, 3), ['East', 'Ann'], 'top 1 rep inside East');
    T.eq(find(nested, 'East')[1], 400, 'parent total follows filter');
    // report filter
    const rf = P.compute(data, { filters: ['Rep'], rows: ['Region'], values: [{ field: 'Sales' }], fields: { Rep: { hidden: ['s:bob', 's:cid'] } } });
    const g = rf.cells.map(function (r) { return r.map(function (c) { return c ? c.v : null; }); });
    T.eq(g[0], ['Rep', 'Ann'], 'report filter row');
    T.eq(rf.bodyTop, 2, 'pivot body below filters');
    T.eq(find(g, 'East'), ['East', 400], 'filter applied');
    T.eq(find(g, 'Grand Total'), ['Grand Total', 450], 'filtered total');
    const multi = P.compute(data, { filters: ['Rep'], rows: ['Region'], values: [{ field: 'Sales' }], fields: { Rep: { hidden: ['s:bob'] } } });
    T.eq(multi.cells[0][1].v, '(Multiple Items)', 'multiple items label');
    T.eq(P.compute(data, { filters: ['Rep'], values: [{ field: 'Sales' }] }).cells[0][1].v, '(All)', 'all label');
    T.eq(P.fieldItems(data, {}, 'Region').map(function (i) { return i.text; }), ['East', 'North', 'West', '(blank)'], 'field items');
    T.eq(P.fieldItems(data, { fields: { Date: { group: { type: 'date', by: ['years'] } } } }, 'Date').map(function (i) { return i.key; }), ['y2023', 'y2024'], 'grouped items');
  });

  T.suite('pivot drill-down and errors', function () {
    const cfg = { rows: ['Region'], cols: ['Product'], values: [{ field: 'Sales' }] };
    const res = P.compute(data, cfg);
    // East row (2), column A (1)
    T.eq(P.drillRows(data, res, 2, 1).length, 2, 'East/A rows');
    T.eq(P.drillRows(data, res, 2, 3).length, 3, 'East total rows');
    T.eq(P.drillRows(data, res, res.height - 1, 3).length, 7, 'grand total rows');
    T.eq(P.drillRows(data, res, 0, 0), null, 'header is not drillable');
    const filtered = P.compute(data, { filters: ['Rep'], rows: ['Region'], values: [{ field: 'Sales' }], fields: { Rep: { hidden: ['s:bob'] } } });
    T.eq(P.drillRows(data, filtered, filtered.height - 1, 1).length, 5, 'drill respects filters');
    const d2 = P.fromArrays(['K', 'V'], [['a', 1], ['a', OX.Err.DIV0], ['b', 2]]);
    const g = P.compute(d2, { rows: ['K'], values: [{ field: 'V' }, { field: 'V', agg: 'count' }] }).cells;
    T.eq(g[1][1].v, '#DIV/0!', 'errors propagate to sum');
    T.eq(g[1][2].v, 2, 'errors are counted');
    T.eq(g[3][1].v, '#DIV/0!', 'and to the grand total');
  });

  T.suite('pivot recommendations', function () {
    const s = P.suggest(data);
    T.ok(s.length >= 2 && s.length <= 4, 'two to four suggestions (' + s.length + ')');
    T.eq(s[0].config.rows[0], 'Region', 'categorical field in rows');
    T.eq(s[0].config.values[0].field, 'Sales', 'numeric field summed');
    T.ok(s.some(function (x) { return x.config.fields.Date && x.config.fields.Date.group; }), 'date suggestion is grouped');
    s.forEach(function (x) { T.ok(!P.compute(data, x.config).error, 'suggestion computes: ' + x.title); });
  });
})();
