/* Database functions (DSUM, DAVERAGE, ...). Fixtures are the worked examples from Microsoft's documentation. */
(function () {
  // Criteria in A1:F3, database in A5:E11 (DSUM / DPRODUCT / DSTDEV pages). ="=Apple" is entered as a formula.
  function trees(opts) {
    opts = opts || {};
    const top = opts.top || 5; // header row of the database
    const c = {
      A1: 'Tree', B1: 'Height', C1: 'Age', D1: 'Yield', E1: 'Profit', F1: 'Height',
      A2: '="=Apple"', B2: '>10', F2: '<16',
      A3: opts.pear || '="=Pear"'
    };
    if (opts.b3) c.B3 = opts.b3;
    const hdr = ['Tree', 'Height', 'Age', 'Yield', 'Profit'];
    const recs = opts.recs || [
      ['Apple', '18', '20', '14', '105'], ['Pear', '12', '12', '10', '96'], ['Cherry', '13', '14', '9', '105'],
      ['Apple', '14', '15', '10', '75'], ['Pear', '9', '8', '8', '76.8'], ['Apple', '8', '9', '6', '45']];
    [hdr].concat(recs).forEach(function (row, i) { row.forEach(function (v, j) { c['ABCDE'[j] + (top + i)] = v; }); });
    return c;
  }
  const t5 = trees();
  const t4 = trees({ top: 4 });

  T.suite('database: Microsoft examples', function () {
    // DSUM page
    T.f('=DSUM(A5:E11,"Profit",A1:A2)', 225, t5);
    T.f('=DSUM(A5:E11,"Profit",A1:F3)', 247.8, t5);
    T.f('=DSUM(A5:E11,"Profit",A1:F2)', 75, t5);
    // DPRODUCT page
    T.f('=DPRODUCT(A5:E11,"Yield",A1:F3)', 800, t5);
    T.f('=DPRODUCT(A5:E11,"Yield",A1:F2)', 10, t5);
    // DSTDEV / DSTDEVP / DVAR / DVARP pages (yields of apples and pears: 14,10,10,8,6)
    T.f('=DSTDEV(A5:E11,"Yield",A1:A3)', 2.96647939483827, t5, 1e-12);
    T.f('=DSTDEVP(A5:E11,"Yield",A1:A3)', 2.65329983228432, t5, 1e-12);
    T.f('=DVAR(A5:E11,"Yield",A1:A3)', 8.8, t5);
    T.f('=DVARP(A5:E11,"Yield",A1:A3)', 7.04, t5);
    // DMAX / DMIN
    T.f('=DMAX(A5:E11,"Profit",A1:A3)', 105, t5);
    T.f('=DMIN(A5:E11,"Profit",A1:B2)', 75, t5);
    // DAVERAGE page (database A4:E10)
    T.f('=DAVERAGE(A4:E10,"Yield",A1:B2)', 12, t4);
    T.f('=DAVERAGE(A4:E10,3,A4:E10)', 13, t4);
    // DCOUNT / DCOUNTA pages
    T.f('=DCOUNT(A4:E10,"Age",A1:F2)', 1, t4);
    T.f('=DCOUNTA(A4:E10,"Profit",A1:F2)', 1, t4);
    // DCOUNT page variant: Age of the matching apple is text "N/A" -> not counted by DCOUNT, counted by DCOUNTA
    const tc = trees({ top: 4, recs: [
      ['Apple', '18', '20', '14', '105'], ['Pear', '12', '12', '10', '96'], ['Cherry', '13', '14', '9', '105'],
      ['Apple', '14', 'N/A', '10', '75'], ['Pear', '9', '8', '8', '77'], ['Apple', '12', '11', '6', '45']] });
    T.f('=DCOUNT(A4:E10,"Age",A1:F2)', 1, tc);
    T.f('=DCOUNTA(A4:E10,"Age",A1:F2)', 2, tc);
    T.f('=DCOUNT(A4:E10,,A1:F2)', 2, tc);
    // DGET page: criteria row 3 is ="Pear" with Height >12 (matches nothing), so A1:F3 matches one apple
    const tg = trees({ top: 4, pear: 'Pear', b3: '>12' });
    T.f('=DGET(A4:E10,"Yield",A1:A3)', '#NUM!', tg);
    T.f('=DGET(A4:E10,"Yield",A1:F3)', 10, tg);
  });

  T.suite('database: criteria semantics', function () {
    const d = {
      A1: 'Name', B1: 'Region', C1: 'Sales',
      A2: 'Davolio', B2: 'East', C2: '100',
      A3: 'David', B3: 'West', C3: '200',
      A4: 'Buchanan', B4: 'East', C4: '300',
      A5: 'Davis', B5: '', C5: '400',
      A6: 'Suyama', B6: 'North', C6: 'n/a'
    };
    const crit = function (extra) { return Object.assign({}, d, extra); };
    // text without operator: begins with (case-insensitive)
    T.f('=DSUM(A1:C6,"Sales",E1:E2)', 700, crit({ E1: 'Name', E2: 'dav' }));
    // exact match with ="=..."
    T.f('=DSUM(A1:C6,"Sales",E1:E2)', 200, crit({ E1: 'Name', E2: '="=David"' }));
    // wildcards
    T.f('=DSUM(A1:C6,"Sales",E1:E2)', 700, crit({ E1: 'Name', E2: '?a*' }));
    T.f('=DSUM(A1:C6,"Sales",E1:E2)', 100, crit({ E1: 'Name', E2: '*lio' }));
    // comparison operators, AND across a row
    T.f('=DSUM(A1:C6,"Sales",E1:F2)', 400, crit({ E1: 'Region', E2: 'East', F1: 'Sales', F2: '>=100' }));
    T.f('=DSUM(A1:C6,"Sales",E1:F2)', 300, crit({ E1: 'Region', E2: 'East', F1: 'Sales', F2: '>100' }));
    // OR across rows
    T.f('=DSUM(A1:C6,"Sales",E1:E3)', 600, crit({ E1: 'Region', E2: 'West', E3: '="=East"' }));
    T.f('=DSUM(A1:C6,"Sales",E1:E3)', 600, crit({ E1: 'Region', E2: 'West', E3: 'Ea' }));
    T.f('=DSUM(A1:C6,"Sales",E1:F3)', 500, crit({ E1: 'Region', E2: 'West', F1: 'Name', F3: 'Buch' }));
    // blank / non-blank tests
    T.f('=DSUM(A1:C6,"Sales",E1:E2)', 400, crit({ E1: 'Region', E2: '=' }));
    T.f('=DCOUNTA(A1:C6,"Name",E1:E2)', 4, crit({ E1: 'Region', E2: '<>' }));
    // a blank criteria row matches every record
    T.f('=DCOUNTA(A1:C6,"Name",E1:E2)', 5, crit({ E1: 'Region' }));
    // field by index, case-insensitive label, bad field
    T.f('=DSUM(A1:C6,3,E1:E2)', 400, crit({ E1: 'Region', E2: 'East' }));
    T.f('=DSUM(A1:C6,"SALES",E1:E2)', 400, crit({ E1: 'region', E2: 'East' }));
    T.f('=DSUM(A1:C6,"Profit",E1:E2)', '#VALUE!', crit({ E1: 'Region', E2: 'East' }));
    T.f('=DSUM(A1:C6,4,E1:E2)', '#VALUE!', crit({ E1: 'Region', E2: 'East' }));
    T.f('=DSUM(A1:C6,0,E1:E2)', '#VALUE!', crit({ E1: 'Region', E2: 'East' }));
    // criteria range needs at least one condition row
    T.f('=DSUM(A1:C6,"Sales",E1:E1)', '#VALUE!', crit({ E1: 'Region' }));
    // text in the field column is ignored by numeric aggregates
    T.f('=DCOUNT(A1:C6,"Sales",E1:E2)', 4, crit({ E1: 'Region' }));
    T.f('=DAVERAGE(A1:C6,"Sales",E1:E2)', 250, crit({ E1: 'Region' }));
    // no matches
    T.f('=DAVERAGE(A1:C6,"Sales",E1:E2)', '#DIV/0!', crit({ E1: 'Region', E2: 'South' }));
    T.f('=DGET(A1:C6,"Sales",E1:E2)', '#VALUE!', crit({ E1: 'Region', E2: 'South' }));
    T.f('=DMAX(A1:C6,"Sales",E1:E2)', 0, crit({ E1: 'Region', E2: 'South' }));
    T.f('=DSTDEV(A1:C6,"Sales",E1:E2)', '#DIV/0!', crit({ E1: 'Region', E2: 'West' }));
    T.f('=DSTDEVP(A1:C6,"Sales",E1:E2)', 0, crit({ E1: 'Region', E2: 'West' }));
    // DGET single match returns text too
    T.f('=DGET(A1:C6,"Name",E1:E2)', 'David', crit({ E1: 'Region', E2: 'West' }));
    // numeric criteria
    T.f('=DGET(A1:C6,"Name",E1:E2)', 'Buchanan', crit({ E1: 'Sales', E2: '300' }));
    T.f('=DCOUNT(A1:C6,"Sales",E1:E2)', 2, crit({ E1: 'Sales', E2: '<=200' }));
    // errors in the database propagate for numeric aggregates
    T.f('=DSUM(A1:C6,"Sales",E1:E2)', '#DIV/0!', crit({ E1: 'Region', E2: 'North', C6: '=1/0' }));
    T.f('=DCOUNTA(A1:C6,"Sales",E1:E2)', 1, crit({ E1: 'Region', E2: 'North', C6: '=1/0' }));
  });

  T.suite('database: computed criteria', function () {
    // Microsoft "criteria created as the result of a formula": data A6:D10, criteria D1:D2
    const d = {
      A6: 'Type', B6: 'Salesperson', C6: 'Sales',
      A7: 'Beverages', B7: 'Suyama', C7: '5122',
      A8: 'Meat', B8: 'Davolio', C8: '450',
      A9: 'produce', B9: 'Buchanan', C9: '6328',
      A10: 'Produce', B10: 'Davolio', C10: '6544'
    };
    const w = function (extra) { return Object.assign({}, d, extra); };
    // above-average sales: 5122, 6328, 6544
    T.f('=DSUM(A6:C10,"Sales",D1:D2)', 17994, w({ D1: 'Calculated Average', D2: '=C7>AVERAGE($C$7:$C$10)' }));
    T.f('=DCOUNT(A6:C10,"Sales",D1:D2)', 3, w({ D1: '', D2: '=C7>AVERAGE($C$7:$C$10)' }));
    // case-sensitive exact match
    T.f('=DSUM(A6:C10,"Sales",D1:D2)', 6544, w({ D1: 'Exact Match', D2: '=EXACT(A7,"Produce")' }));
    // computed criteria combined (AND) with a normal condition in the same row
    T.f('=DSUM(A6:C10,"Sales",D1:E2)', 6328, w({ D1: 'Big', D2: '=C7>1000', E1: 'Salesperson', E2: 'Bu' }));
    T.f('=DSUM(A6:C10,"Sales",D1:E3)', 13322, w({ D1: 'Big', D2: '=C7>6000', E1: 'Salesperson', E3: 'Dav' }));
  });
})();
