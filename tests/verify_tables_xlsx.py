"""Cross-check Excel tables (ListObjects) + structured references in .xlsx against openpyxl, both directions.

Run:  python3 -I tests/verify_tables_xlsx.py      (also run by ./tests/verify_xlsx.sh)
 (a) OpenSheet writes a workbook with two tables (calculated column, totals row, filter, style options) -> openpyxl
     must load it without warnings and see the table parts, columns, formulas and style info.
 (b) openpyxl writes a workbook with a table and structured-reference formulas -> OpenSheet imports and evaluates it.
"""
import base64
import json
import os
import site
import subprocess
import sys
import warnings
import zipfile

if site.getusersitepackages() not in sys.path:
    sys.path.append(site.getusersitepackages())

import openpyxl  # noqa: E402
from openpyxl.worksheet.table import Table, TableFormula, TableStyleInfo  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'tests', 'out')
os.makedirs(OUT, exist_ok=True)
failures = []
checks = 0


def check(cond, msg):
    global checks
    checks += 1
    if not cond:
        failures.append(msg)
        print('  FAIL:', msg)


def eq(actual, expected, msg):
    check(actual == expected, '%s: expected %r got %r' % (msg, expected, actual))


def run_jsc(driver_src, name):
    path = os.path.join(OUT, name)
    with open(path, 'w', encoding='utf-8') as f:
        f.write(driver_src)
    res = subprocess.run([os.path.join(ROOT, 'tests', 'run.sh'), os.path.relpath(path, ROOT)], cwd=ROOT, capture_output=True, text=True)
    if res.returncode != 0:
        print(res.stdout[-4000:], res.stderr[-4000:])
        raise SystemExit('jsc driver %s failed' % name)
    for ln in res.stdout.splitlines():
        if ln.startswith('@@OUT@@'):
            return ln[len('@@OUT@@'):]
    raise SystemExit('no output from %s' % name)


EXPORT_DRIVER = r"""
(function () {
  var wb = T.wb({ A1: 'Region', B1: 'Qty', C1: 'Unit Price', D1: 'Line Total', A2: 'East', B2: '2', C2: '10', A3: 'West', B3: '3', C3: '20', A4: 'East', B4: '5', C4: '1',
                  G1: 'K', H1: 'V', G2: 'a', H2: '1', G3: 'b', H3: '2' });
  var sh = wb.sheets[0], TB = OX.Tables;
  TB.create(wb, sh, { r1: 0, c1: 0, r2: 3, c2: 3 }, { hasHeaders: true });
  wb.tx('Typing', function () { wb.setInput(sh, 1, 3, '=[@Qty]*[@[Unit Price]]'); });
  TB.applyCalculatedColumn(wb, sh, 1, 3);
  TB.setTotalsRow(wb, sh, TB.at(sh, 0, 0), true);
  TB.setFilter(wb, sh, TB.at(sh, 0, 0), 0, { values: ['East'] });
  TB.setFilter(wb, sh, TB.at(sh, 0, 0), 1, { cond: { op: 'gt', v: '1' }, cond2: { op: 'lt', v: '9' }, join: 'and' });
  var t2 = TB.create(wb, sh, { r1: 0, c1: 6, r2: 2, c2: 7 }, { hasHeaders: true, style: 'TableStyleLight9' });
  TB.setOption(wb, sh, t2, 'showFirstColumn', true);
  wb.tx('f', function () { wb.setInput(sh, 8, 0, '=SUM(Table1[Line Total])'); wb.setInput(sh, 9, 0, '=COUNTA(Table2[#All])'); wb.setInput(sh, 10, 0, '=Table1[[#Totals],[Line Total]]'); });
  print('@@OUT@@' + OX.Base64.encode(OX.XLSX.write(wb)));
})();
"""


def verify_export():
    print('(a) OpenSheet tables -> openpyxl')
    path = os.path.join(OUT, 'tables_export.xlsx')
    with open(path, 'wb') as f:
        f.write(base64.b64decode(run_jsc(EXPORT_DRIVER, 'tables_export_driver.js')))
    with zipfile.ZipFile(path) as z:
        names = z.namelist()
        check('xl/tables/table1.xml' in names and 'xl/tables/table2.xml' in names, 'table parts present')
        ct = z.read('[Content_Types].xml').decode()
        check('spreadsheetml.table+xml' in ct, 'table content type')
        sx = z.read('xl/worksheets/sheet1.xml').decode()
        check(sx.index('<tableParts') > sx.index('</sheetData>') and sx.rstrip().endswith('</worksheet>'), 'tableParts after sheetData')
        check('<autoFilter' not in sx.split('<tableParts')[0].split('</sheetData>')[1], 'no sheet autoFilter overlapping tables')
    with warnings.catch_warnings(record=True) as w:
        warnings.simplefilter('always')
        wb = openpyxl.load_workbook(path)
        check(not w, 'no openpyxl warnings: %s' % [str(x.message) for x in w])
    ws = wb['Sheet1']
    eq(sorted(ws.tables.keys()), ['Table1', 'Table2'], 'tables')
    t1 = ws.tables['Table1']
    eq(t1.ref, 'A1:D5', 'Table1 ref')
    eq(t1.totalsRowCount, 1, 'totals row count')
    eq([c.name for c in t1.tableColumns], ['Region', 'Qty', 'Unit Price', 'Line Total'], 'column names')
    eq(len(set(c.id for c in t1.tableColumns)), 4, 'unique column ids')
    calc = t1.tableColumns[3].calculatedColumnFormula
    calc_text = getattr(calc, 'attr_text', calc)
    eq(calc_text, 'Table1[[#This Row],[Qty]]*Table1[[#This Row],[Unit Price]]', 'calculated column formula')
    eq(t1.tableColumns[3].totalsRowFunction, 'sum', 'totals function')
    eq(t1.tableColumns[0].totalsRowLabel, 'Total', 'totals label')
    eq(t1.autoFilter.ref, 'A1:D4', 'autoFilter excludes totals')
    fcs = {fc.colId: fc for fc in t1.autoFilter.filterColumn}
    eq(sorted(fcs[0].filters.filter), ['East'], 'values filter')
    cf = fcs[1].customFilters
    check(cf is not None and cf._and and len(cf.customFilter) == 2, 'custom filters with and')
    eq(t1.tableStyleInfo.name, 'TableStyleMedium2', 'default style')
    check(t1.tableStyleInfo.showRowStripes, 'row stripes')
    t2 = ws.tables['Table2']
    eq(t2.tableStyleInfo.name, 'TableStyleLight9', 'style 2')
    check(t2.tableStyleInfo.showFirstColumn, 'first column')
    check(wb['Sheet1'].tables['Table1'].id != wb['Sheet1'].tables['Table2'].id, 'unique table ids')
    eq(ws['D3'].value, '=Table1[[#This Row],[Qty]]*Table1[[#This Row],[Unit Price]]', 'cell formula in file form')
    eq(ws['B5'].value, None, 'empty totals cell')
    eq(ws['D5'].value, '=SUBTOTAL(109,Table1[Line Total])', 'totals formula qualified')
    eq(ws['A5'].value, 'Total', 'totals label cell')
    eq(ws['A9'].value, '=SUM(Table1[Line Total])', 'qualified column ref')
    eq(ws['A11'].value, '=Table1[[#Totals],[Line Total]]', 'totals item ref')
    for i, c in enumerate(t1.tableColumns):
        eq(ws.cell(row=1, column=1 + i).value, c.name, 'header cell text matches column %d' % i)
    vals = openpyxl.load_workbook(path, data_only=True)['Sheet1']
    eq(vals['A9'].value, 20 + 60 + 5, 'cached SUM value')
    eq(vals['D5'].value, 25, 'cached subtotal (filtered: East rows with 1<Qty<9)')
    check(ws.row_dimensions[3].hidden, 'filtered row hidden in file')


IMPORT_DRIVER = r"""
(function () {
  var b64 = '%s';
  var wb = OX.XLSX.read(OX.Base64.decode(b64));
  var sh = wb.sheets[0], out = { tables: [], vals: {}, inputs: {} };
  sh.tables.forEach(function (t) { out.tables.push({ name: t.name, ref: OX.rangeAddr(t.ref.r1, t.ref.c1, t.ref.r2, t.ref.c2), cols: t.columns.map(function (c) { return c.name; }),
    calc: t.columns.map(function (c) { return c.calcFormula || null; }), totals: t.totalsRow, style: t.style, banded: t.showBandedRows, filterBtn: t.showFilterButton,
    filters: t.filters }); });
  ['E2', 'E3', 'E4', 'G1', 'G2', 'G3', 'G4', 'B5', 'E5'].forEach(function (a) { var p = OX.parseAddr(a); var v = sh.getValue(p.r, p.c); out.vals[a] = v instanceof OX.FormulaError ? v.code : v; out.inputs[a] = sh.getInput(p.r, p.c); });
  // the imported table keeps working: auto-expand + calculated column
  wb.tx('Typing', function () { wb.setInput(sh, 4, 0, 'Kiwi'); });
  OX.Tables.afterTyping(wb, sh, 4, 0);
  out.afterExpand = { ref: OX.rangeAddr(sh.tables[0].ref.r1, sh.tables[0].ref.c1, sh.tables[0].ref.r2, sh.tables[0].ref.c2), e5: sh.getInput(4, 4) };
  print('@@OUT@@' + JSON.stringify(out));
})();
"""


def verify_import():
    print('(b) openpyxl tables -> OpenSheet')
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = 'Data'
    rows = [['Fruit', 'Qty', 'Price', 'Unit Cost', 'Total'], ['Apple', 3, 1.5, None, None], ['Pear', 5, 0.8, None, None], ['Plum', 2, 2.0, None, None]]
    for r in rows:
        ws.append(r)
    for r in range(2, 5):
        ws.cell(row=r, column=5, value='=Sales[[#This Row],[Qty]]*Sales[[#This Row],[Price]]')
    tab = Table(displayName='Sales', ref='A1:E4')
    tab.tableStyleInfo = TableStyleInfo(name='TableStyleMedium9', showRowStripes=True, showColumnStripes=False, showFirstColumn=False, showLastColumn=False)
    tab._initialise_columns()
    tab.tableColumns[4].calculatedColumnFormula = TableFormula(attr_text='Sales[[#This Row],[Qty]]*Sales[[#This Row],[Price]]')
    ws.add_table(tab)
    ws['G1'] = '=SUM(Sales[Total])'
    ws['G2'] = '=AVERAGE(Sales[[Qty]:[Price]])'
    ws['G3'] = '=ROWS(Sales[#All])'
    ws['G4'] = '=Sales[[#Headers],[Unit Cost]]'
    path = os.path.join(OUT, 'tables_openpyxl.xlsx')
    wb.save(path)
    with open(path, 'rb') as f:
        b64 = base64.b64encode(f.read()).decode()
    res = json.loads(run_jsc(IMPORT_DRIVER % b64, 'tables_import_driver.js'))
    eq(len(res['tables']), 1, 'one table')
    t = res['tables'][0]
    eq(t['name'], 'Sales', 'name')
    eq(t['ref'], 'A1:E4', 'ref')
    eq(t['cols'], ['Fruit', 'Qty', 'Price', 'Unit Cost', 'Total'], 'columns')
    eq(t['calc'][4], '=[@Qty]*[@Price]', 'calculated column read (own table unqualified)')
    eq(t['style'], 'TableStyleMedium9', 'style')
    check(t['banded'] and not t['totals'], 'style flags')
    eq(res['vals']['E3'], 4.0, 'this-row formula evaluates')
    eq(res['inputs']['E3'], '=[@Qty]*[@Price]', 'shown as [@Col]')
    eq(res['vals']['G1'], 3 * 1.5 + 5 * 0.8 + 2 * 2.0, 'SUM(Sales[Total])')
    eq(res['vals']['G2'], (3 + 5 + 2 + 1.5 + 0.8 + 2.0) / 6, 'column range')
    eq(res['vals']['G3'], 4, '#All rows')
    eq(res['vals']['G4'], 'Unit Cost', '#Headers')
    eq(res['afterExpand']['ref'], 'A1:E5', 'imported table auto-expands')
    eq(res['afterExpand']['e5'], '=[@Qty]*[@Price]', 'new row gets calculated column')


verify_export()
verify_import()
print('tables xlsx: %d checks, %d failures' % (checks, len(failures)))
if failures:
    sys.exit(1)
