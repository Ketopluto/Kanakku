"""Cross-check OpenSheet's XLSX reader/writer against openpyxl (both directions).

Run:  ./tests/verify_xlsx.sh     (or: python3 -I tests/verify_xlsx.py)
Needs macOS jsc and openpyxl (3.1.x). Outputs go to tests/out/.

 (a) jsc exports a sample workbook -> base64 -> tests/out/export.xlsx; openpyxl must load it without warnings and see
     the same values, formulas, cached values, styles, merges, widths, number formats, names, validations, CF, comments.
 (b) openpyxl writes workbooks (formulas, styles, 2 sheets, merges, number formats, dates, comments, list validation,
     conditional formats, names, 1904 epoch) -> jsc imports them and reports a JSON summary that is asserted here.
"""
import base64
import datetime
import json
import os
import site
import subprocess
import sys
import warnings
import zipfile

# `python3 -I` drops the user site-packages directory; openpyxl may live there.
if site.getusersitepackages() not in sys.path:
    sys.path.append(site.getusersitepackages())

import openpyxl  # noqa: E402
from openpyxl.comments import Comment  # noqa: E402
from openpyxl.formatting.rule import CellIsRule, ColorScaleRule, DataBarRule, FormulaRule  # noqa: E402
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side  # noqa: E402
from openpyxl.styles.colors import Color  # noqa: E402
from openpyxl.workbook.defined_name import DefinedName  # noqa: E402
from openpyxl.worksheet.datavalidation import DataValidation  # noqa: E402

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
    if isinstance(expected, float) and isinstance(actual, (int, float)):
        check(abs(actual - expected) < 1e-9 * max(1, abs(expected)), '%s: expected %r got %r' % (msg, expected, actual))
    else:
        check(actual == expected, '%s: expected %r got %r' % (msg, expected, actual))


def run_jsc(driver_src, name):
    """Run a JS driver after the library files (via tests/run.sh) and return lines printed after the marker."""
    path = os.path.join(OUT, name)
    with open(path, 'w', encoding='utf-8') as f:
        f.write(driver_src)
    rel = os.path.relpath(path, ROOT)
    res = subprocess.run([os.path.join(ROOT, 'tests', 'run.sh'), rel], cwd=ROOT, capture_output=True, text=True)
    if res.returncode != 0:
        print(res.stdout[-4000:], res.stderr[-4000:])
        raise SystemExit('jsc driver %s failed' % name)
    lines = res.stdout.splitlines()
    for i, ln in enumerate(lines):
        if ln.startswith('@@OUT@@'):
            return ln[len('@@OUT@@'):]
    raise SystemExit('no output marker from %s:\n%s' % (name, res.stdout[-2000:]))


# ---------------------------------------------------------------------------------------------------------------------
# (a) OpenSheet -> xlsx -> openpyxl
# ---------------------------------------------------------------------------------------------------------------------
EXPORT_DRIVER = r"""
(function () {
  var wb = T.wb({
    A1: 'Name', B1: 'Qty', C1: 'Price', D1: 'Total', E1: 'Date',
    A2: 'Apple', B2: '3', C2: '1.25', D2: '=B2*C2', E2: '1/15/2024',
    A3: 'Pear & <Plum>', B3: '5', C3: '0.8', D3: '=B3*C3', E3: '2/29/2024 18:30',
    A4: "'00042", B4: 'TRUE', C4: '#N/A', D4: '=SUM(D2:D3)', E4: '=XLOOKUP("Pear & <Plum>",A2:A3,B2:B3)',
    A5: 'line1\nline2', B5: '=SEQUENCE(2)', D5: '=IFERROR(1/0,"div0")', E5: '=Total*2',
    F1: '=Data!A1&"!"', F2: '50%', F3: '=STDEV.S(B2:B3)', F4: '=FILTER(B2:B3,B2:B3>3)',
    'Data!A1': 'other sheet', 'Data!B2': '=SUM(Sheet1!B2:B3)', 'Data!C3': '=LocalRate*10'
  }, ['Sheet1', 'Data']);
  var sh = wb.sheets[0], d = wb.sheets[1];
  wb.tx('fmt', function () {
    wb.setStyle(sh, 0, 0, OX.Style.intern({ b: true, i: true, u: true, font: 'Arial', sz: 14, color: '#FF0000', fill: '#FFFF00', ha: 'center', va: 'middle', wrap: true }));
    wb.setStyle(sh, 1, 2, OX.Style.intern({ nf: '$#,##0.00', bt: { s: 'thin', c: '#000000' }, bb: { s: 'double', c: '#0000FF' }, bl: { s: 'dashed', c: '#00FF00' }, br: { s: 'thick', c: '#FF00FF' } }));
    wb.setStyle(sh, 2, 2, OX.Style.intern({ nf: '0.000%', ind: 2, ha: 'left', rot: 45, st: true }));
    wb.setNote(sh, 0, 1, 'Quantity note');
    wb.defineName('Total', 'Sheet1!$D$4');
    wb.defineName('LocalRate', '0.5', 'Data');
  });
  sh.colWidths.set(0, 150); sh.rowHeights.set(4, 45); sh.hiddenCols.add(7); sh.hiddenRows.add(9);
  sh.merges.push({ r1: 6, c1: 0, r2: 7, c2: 2 });
  sh.freezeRows = 1; sh.freezeCols = 1; sh.tabColor = '#00B050'; d.showGrid = false;
  sh.autoFilter = { r1: 0, c1: 0, r2: 4, c2: 4, filters: {} };
  sh.validations.push({ ranges: [{ r1: 1, c1: 0, r2: 4, c2: 0 }], type: 'list', f1: '"Apple,Pear,Plum"', allowBlank: true, showDropdown: true, errorTitle: 'Bad', error: 'Pick one' });
  sh.condFormats.push({ ranges: [{ r1: 1, c1: 3, r2: 3, c2: 3 }], type: 'cellIs', op: 'greaterThan', f1: '3', style: { fill: '#FFC7CE', color: '#9C0006' } });
  sh.condFormats.push({ ranges: [{ r1: 1, c1: 0, r2: 3, c2: 0 }], type: 'expression', f1: 'LEN(A2)>4', style: { b: true } });
  sh.condFormats.push({ ranges: [{ r1: 1, c1: 2, r2: 3, c2: 2 }], type: 'colorScale', colors: ['#F8696B', '#FFEB84', '#63BE7B'] });
  sh.condFormats.push({ ranges: [{ r1: 1, c1: 1, r2: 3, c2: 1 }], type: 'dataBar', color: '#638EC6' });
  wb.props.title = 'Verify'; wb.props.author = 'OpenSheet';
  wb.recalc();
  print('@@OUT@@' + OX.Base64.encode(OX.XLSX.write(wb)));
})();
"""


def verify_export():
    print('(a) OpenSheet export -> openpyxl')
    b64 = run_jsc(EXPORT_DRIVER, 'export_driver.js')
    path = os.path.join(OUT, 'export.xlsx')
    with open(path, 'wb') as f:
        f.write(base64.b64decode(b64))
    with zipfile.ZipFile(path) as z:
        eq(z.testzip(), None, 'zip CRC/deflate integrity')
        names = z.namelist()
        for part in ['[Content_Types].xml', '_rels/.rels', 'docProps/app.xml', 'docProps/core.xml', 'xl/workbook.xml',
                     'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/sharedStrings.xml', 'xl/worksheets/sheet1.xml']:
            check(part in names, 'package part ' + part)
    with warnings.catch_warnings(record=True) as w:
        warnings.simplefilter('always')
        wb = openpyxl.load_workbook(path)
        wbv = openpyxl.load_workbook(path, data_only=True)
    eq([str(x.message) for x in w], [], 'openpyxl load warnings')
    eq(wb.sheetnames, ['Sheet1', 'Data'], 'sheet names')
    ws, wv = wb['Sheet1'], wbv['Sheet1']
    # values
    eq(ws['A1'].value, 'Name', 'A1')
    eq(ws['B2'].value, 3, 'B2')
    eq(ws['C2'].value, 1.25, 'C2')
    eq(ws['A3'].value, 'Pear & <Plum>', 'A3 escaping')
    eq(ws['A4'].value, '00042', 'A4 text')
    check(ws['A4'].quotePrefix, 'A4 quotePrefix')
    eq(ws['B4'].value, True, 'B4 bool')
    eq(ws['C4'].value, '#N/A', 'C4 error')
    eq(ws['A5'].value, 'line1\nline2', 'A5 newline')
    eq(ws['F2'].value, 0.5, 'F2 percent value')
    eq(ws['F2'].number_format, '0%', 'F2 percent format')
    eq(ws['E2'].value, datetime.datetime(2024, 1, 15), 'E2 date')
    check(ws['E2'].number_format in ('m/d/yyyy', 'mm-dd-yy'), 'E2 date format (builtin 14): %r' % ws['E2'].number_format)  # openpyxl names id 14 'mm-dd-yy'
    eq(ws['E3'].value, datetime.datetime(2024, 2, 29, 18, 30), 'E3 datetime')
    # formulas (text) and cached values
    eq(ws['D2'].value, '=B2*C2', 'D2 formula')
    eq(ws['D4'].value, '=SUM(D2:D3)', 'D4 formula')
    eq(ws['E4'].value, '=_xlfn.XLOOKUP("Pear & <Plum>",A2:A3,B2:B3)', 'E4 xlfn prefix')
    eq(ws['F3'].value, '=_xlfn.STDEV.S(B2:B3)', 'F3 xlfn prefix')
    f4 = ws['F4'].value
    eq(getattr(f4, 'text', f4), '=_xlfn._xlws.FILTER(B2:B3,B2:B3>3)', 'F4 xlws prefix')
    eq(ws['E5'].value, '=Total*2', 'E5 name formula')
    eq(ws['F1'].value, '=Data!A1&"!"', 'F1 cross-sheet')
    b5 = ws['B5'].value
    eq(getattr(b5, 'ref', None), 'B5:B6', 'B5 dynamic array ref')
    eq(wv['D2'].value, 3.75, 'D2 cached')
    eq(wv['D4'].value, 7.75, 'D4 cached')
    eq(wv['E4'].value, 5, 'E4 cached')
    eq(wv['D5'].value, 'div0', 'D5 cached string')
    eq(wv['E5'].value, 15.5, 'E5 cached (name)')
    eq(wv['B6'].value, 2, 'B6 spilled cached value')
    eq(wv['F1'].value, 'other sheet!', 'F1 cached')
    eq(wbv['Data']['C3'].value, 5, 'Data!C3 cached (scoped name)')
    # styles
    a1 = ws['A1']
    check(a1.font.b and a1.font.i and a1.font.u == 'single', 'A1 font flags')
    eq(a1.font.name, 'Arial', 'A1 font name')
    eq(a1.font.sz, 14, 'A1 font size')
    eq(a1.font.color.rgb, 'FFFF0000', 'A1 font color')
    eq(a1.fill.fill_type, 'solid', 'A1 fill type')
    eq(a1.fill.fgColor.rgb, 'FFFFFF00', 'A1 fill color')
    eq((a1.alignment.horizontal, a1.alignment.vertical, a1.alignment.wrap_text), ('center', 'center', True), 'A1 alignment')
    c2 = ws['C2']
    eq(c2.number_format, '$#,##0.00', 'C2 number format')
    eq((c2.border.top.style, c2.border.bottom.style, c2.border.left.style, c2.border.right.style), ('thin', 'double', 'dashed', 'thick'), 'C2 borders')
    eq(c2.border.bottom.color.rgb, 'FF0000FF', 'C2 border color')
    c3 = ws['C3']
    eq(c3.number_format, '0.000%', 'C3 format')
    eq((c3.alignment.indent, c3.alignment.text_rotation, c3.font.strike), (2, 45, True), 'C3 indent/rotation/strike')
    # sheet layout
    eq(sorted(str(m) for m in ws.merged_cells.ranges), ['A7:C8'], 'merges')
    eq(ws.column_dimensions['A'].width, 21.421875, 'col A width (150px)')
    eq(ws.row_dimensions[5].height, 33.75, 'row 5 height (45px)')
    check(ws.column_dimensions['H'].hidden, 'col H hidden')
    check(ws.row_dimensions[10].hidden, 'row 10 hidden')
    eq(ws.freeze_panes, 'B2', 'freeze panes')
    eq(ws.sheet_properties.tabColor.rgb, 'FF00B050', 'tab color')
    eq(wb['Data'].sheet_view.showGridLines, False, 'Data gridlines hidden')
    eq(ws.auto_filter.ref, 'A1:E5', 'autofilter')
    # names
    eq(wb.defined_names['Total'].attr_text, 'Sheet1!$D$4', 'global name')
    eq(wb['Data'].defined_names['LocalRate'].attr_text, '0.5', 'sheet-scoped name')
    # data validation
    dvs = ws.data_validations.dataValidation
    eq(len(dvs), 1, 'validation count')
    eq((dvs[0].type, dvs[0].formula1, str(dvs[0].sqref), dvs[0].error, dvs[0].errorTitle), ('list', '"Apple,Pear,Plum"', 'A2:A5', 'Pick one', 'Bad'), 'list validation')
    check(not dvs[0].showDropDown, 'dropdown shown (showDropDown attr not set)')
    # conditional formats
    rules = []
    for rng in ws.conditional_formatting:
        for r in rng.rules:
            rules.append((str(rng.sqref), r.type, r.operator, list(r.formula or [])))
    eq(rules, [('D2:D4', 'cellIs', 'greaterThan', ['3']), ('A2:A4', 'expression', None, ['LEN(A2)>4']),
               ('C2:C4', 'colorScale', None, []), ('B2:B4', 'dataBar', None, [])], 'conditional formats')
    cell_rule = list(ws.conditional_formatting)[0].rules[0]
    eq(cell_rule.dxf.fill.bgColor.rgb, 'FFFFC7CE', 'cf dxf fill')
    eq(cell_rule.dxf.font.color.rgb, 'FF9C0006', 'cf dxf font color')
    # comments & properties
    eq(ws['B1'].comment.text if ws['B1'].comment else None, 'Quantity note', 'comment')
    eq((wb.properties.title, wb.properties.creator), ('Verify', 'OpenSheet'), 'doc properties')


# ---------------------------------------------------------------------------------------------------------------------
# (b) openpyxl -> xlsx -> OpenSheet import
# ---------------------------------------------------------------------------------------------------------------------
IMPORT_DRIVER = r"""
(function () {
  function summary(path) {
    var wb = OX.XLSX.read(read(path, 'binary'));
    var out = { warnings: wb.importWarnings, active: wb.activeSheet, props: wb.props, names: [], sheets: [] };
    wb.names.forEach(function (d) { out.names.push([d.name, OX.Formula.toString(d.ast), d.sheet]); });
    wb.sheets.forEach(function (sh) {
      var cells = {};
      sh.cells.forEach(function (cell, k) {
        var r = OX.keyRow(k), c = OX.keyCol(k), v = sh.getValue(r, c);
        cells[OX.addr(r, c)] = { v: v instanceof OX.FormulaError ? v.code : v, input: sh.getInput(r, c), s: cell.s || null, n: cell.n || null };
      });
      sh.spillMap.forEach(function (a, k) { var r = OX.keyRow(k), c = OX.keyCol(k); cells[OX.addr(r, c)] = cells[OX.addr(r, c)] || { v: sh.getValue(r, c), spill: true }; });
      var mp = function (m) { var o = {}; m.forEach(function (v, k) { o[k] = v; }); return o; };
      out.sheets.push({ name: sh.name, cells: cells, merges: sh.merges, colWidths: mp(sh.colWidths), rowHeights: mp(sh.rowHeights),
        hiddenRows: Array.from(sh.hiddenRows), hiddenCols: Array.from(sh.hiddenCols), freeze: [sh.freezeRows, sh.freezeCols],
        tabColor: sh.tabColor, validations: sh.validations, condFormats: sh.condFormats, autoFilter: sh.autoFilter,
        defaultColWidth: sh.defaultColWidth, defaultRowHeight: sh.defaultRowHeight, hidden: !!sh.hidden });
    });
    return out;
  }
  var res = {};
  PATHS.forEach(function (p) { res[p] = summary(p); });
  print('@@OUT@@' + JSON.stringify(res));
})();
"""


def build_openpyxl_files():
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = 'Main'
    ws['A1'] = 'Item'
    ws['B1'] = 'Qty'
    ws['C1'] = 'Price'
    ws['D1'] = 'Total'
    ws['E1'] = 'When'
    rows = [('Apple', 3, 1.25), ('Pear', 5, 0.8), ('Plum', 10, 2.5)]
    for i, (a, b, c) in enumerate(rows, start=2):
        ws.cell(i, 1, a)
        ws.cell(i, 2, b)
        ws.cell(i, 3, c)
        ws.cell(i, 4, '=B%d*C%d' % (i, i))
    ws['E2'] = datetime.datetime(2024, 3, 1)
    ws['E3'] = datetime.datetime(2024, 3, 1, 12, 30)
    ws['E3'].number_format = 'yyyy-mm-dd hh:mm'
    ws['E4'] = datetime.date(1999, 12, 31)
    ws['D5'] = '=SUM(D2:D4)'
    ws['D6'] = '=_xlfn.XLOOKUP("Pear",A2:A4,B2:B4)'
    ws['D7'] = '=IF(D5>10,"big","small")'
    ws['D8'] = '=Rate*100'
    ws['D9'] = '=Other!B1*2'
    ws['A10'] = True
    ws['B10'] = '=1/0'
    ws['C10'] = 0.125
    ws['C10'].number_format = '0.0%'
    ws['C2'].number_format = '#,##0.00'
    ws['A1'].font = Font(bold=True, italic=True, size=14, name='Arial', color='FF0000FF')
    ws['B1'].font = Font(underline='single', strike=True, color=Color(theme=4))
    ws['A1'].fill = PatternFill('solid', fgColor='FFFFFF00')
    ws['C1'].fill = PatternFill('solid', fgColor=Color(theme=4, tint=0.3999755851924192))
    ws['A1'].alignment = Alignment(horizontal='center', vertical='top', wrap_text=True)
    thin = Side(style='thin', color='FF000000')
    ws['D1'].border = Border(left=thin, right=Side(style='medium', color='FFFF0000'), top=thin, bottom=Side(style='double'))
    ws['A2'].comment = Comment('Fruit note', 'Tester')
    ws.merge_cells('F1:G2')
    ws['F1'] = 'Merged'
    ws.column_dimensions['A'].width = 25
    ws.column_dimensions['H'].hidden = True
    ws.row_dimensions[3].height = 30
    ws.row_dimensions[12].hidden = True
    ws.freeze_panes = 'B2'
    ws.sheet_properties.tabColor = 'FF00B050'
    dv = DataValidation(type='list', formula1='"Apple,Pear,Plum"', allow_blank=True)
    dv.error = 'Choose a fruit'
    dv.errorTitle = 'Oops'
    ws.add_data_validation(dv)
    dv.add('A2:A20')
    dv2 = DataValidation(type='whole', operator='between', formula1='0', formula2='100')
    ws.add_data_validation(dv2)
    dv2.add('B2:B20')
    red = PatternFill(start_color='FFFFC7CE', end_color='FFFFC7CE', fill_type='solid')
    ws.conditional_formatting.add('B2:B4', CellIsRule(operator='greaterThan', formula=['4'], fill=red, font=Font(color='FF9C0006')))
    ws.conditional_formatting.add('C2:C4', ColorScaleRule(start_type='min', start_color='FFF8696B', end_type='max', end_color='FF63BE7B'))
    ws.conditional_formatting.add('A2:A4', FormulaRule(formula=['LEN(A2)>4'], font=Font(bold=True)))
    ws.conditional_formatting.add('D2:D4', DataBarRule(start_type='min', end_type='max', color='FF638EC6'))
    ws.auto_filter.ref = 'A1:E4'
    other = wb.create_sheet('Other')
    other['A1'] = 'x'
    other['B1'] = 21
    other['C1'] = '=Main!B2+B1'
    other['D1'] = '=LocalName'
    wb.defined_names['Rate'] = DefinedName('Rate', attr_text='Main!$C$10')
    other.defined_names['LocalName'] = DefinedName('LocalName', attr_text='Other!$B$1')
    wb.properties.title = 'From openpyxl'
    wb.properties.creator = 'pytest'
    p1 = os.path.join(OUT, 'openpyxl.xlsx')
    wb.save(p1)

    wb2 = openpyxl.Workbook()
    wb2.epoch = openpyxl.utils.datetime.CALENDAR_MAC_1904
    s = wb2.active
    s['A1'] = datetime.datetime(2024, 1, 15)
    s['A2'] = datetime.datetime(2000, 2, 29, 6, 0)
    s['A3'] = datetime.time(12, 0)
    s['B1'] = '=A1+1'
    s['C1'] = 42
    p2 = os.path.join(OUT, 'openpyxl1904.xlsx')
    wb2.save(p2)
    return p1, p2


def serial(dt):
    base = datetime.datetime(1899, 12, 30)
    return (dt - base).total_seconds() / 86400.0


def verify_import():
    print('(b) openpyxl -> OpenSheet import')
    p1, p2 = build_openpyxl_files()
    rel = [os.path.relpath(p, ROOT) for p in (p1, p2)]
    driver = 'var PATHS = ' + json.dumps(rel) + ';\n' + IMPORT_DRIVER
    res = json.loads(run_jsc(driver, 'import_driver.js'))
    r = res[rel[0]]
    eq(r['warnings'], [], 'import warnings')
    eq([s['name'] for s in r['sheets']], ['Main', 'Other'], 'sheet names')
    main, other = r['sheets']
    c = main['cells']

    def v(a, sheet=None):
        return (sheet or c).get(a, {}).get('v')

    eq(v('A1'), 'Item', 'A1')
    eq(v('B3'), 5, 'B3')
    eq(v('D2'), 3.75, 'D2 computed')
    eq(v('D5'), 3.75 + 4 + 25, 'D5 SUM')
    eq(v('D6'), 5, 'D6 XLOOKUP (prefix stripped)')
    eq(c['D6']['input'], '=XLOOKUP("Pear",A2:A4,B2:B4)', 'D6 input')
    eq(v('D7'), 'big', 'D7 IF')
    eq(v('D8'), 12.5, 'D8 global defined name')
    eq(v('D9'), 42, 'D9 cross-sheet')
    eq(v('A10'), True, 'A10 bool')
    eq(v('B10'), '#DIV/0!', 'B10 error')
    eq(v('C10'), 0.125, 'C10')
    eq(c['C10']['s']['nf'], '0.0%', 'C10 format')
    eq(c['C2']['s']['nf'], '#,##0.00', 'C2 format')
    eq(v('E2'), serial(datetime.datetime(2024, 3, 1)), 'E2 date serial')
    eq(c['E2']['s']['nf'], 'yyyy-mm-dd h:mm:ss', 'E2 date format')
    eq(c['E2']['input'], '3/1/2024', 'E2 input')
    eq(v('E3'), serial(datetime.datetime(2024, 3, 1, 12, 30)), 'E3 datetime serial')
    eq(v('E4'), serial(datetime.datetime(1999, 12, 31)), 'E4 date')
    a1 = c['A1']['s']
    eq((a1.get('b'), a1.get('i'), a1.get('font'), a1.get('sz'), a1.get('color'), a1.get('fill')), (True, True, 'Arial', 14, '#0000FF', '#FFFF00'), 'A1 font/fill')
    eq((a1.get('ha'), a1.get('va'), a1.get('wrap')), ('center', 'top', True), 'A1 alignment')
    b1 = c['B1']['s']
    eq((b1.get('u'), b1.get('st'), b1.get('color')), (True, True, '#4F81BD'), 'B1 underline/strike/theme color (openpyxl ships the Office 2007 theme)')
    eq(c['C1']['s'].get('fill'), '#95B3D7', 'C1 theme+tint fill (Accent 1, lighter 40%)')
    d1 = c['D1']['s']
    eq((d1['bl']['s'], d1['br']['s'], d1['br']['c'], d1['bt']['s'], d1['bb']['s']), ('thin', 'medium', '#FF0000', 'thin', 'double'), 'D1 borders')
    eq(c['A2']['n'], 'Fruit note', 'comment')
    eq(main['merges'], [{'r1': 0, 'c1': 5, 'r2': 1, 'c2': 6}], 'merges')
    eq(v('F1'), 'Merged', 'merged value')
    eq(main['colWidths'].get('0'), 175, 'col A width (stored 25 -> 175px)')
    check(7 in main['hiddenCols'], 'col H hidden')
    eq(main['rowHeights'].get('2'), 40, 'row 3 height (30pt -> 40px)')
    check(11 in main['hiddenRows'], 'row 12 hidden')
    eq(main['freeze'], [1, 1], 'freeze panes')
    eq(main['tabColor'], '#00B050', 'tab color')
    eq(main['autoFilter'], {'r1': 0, 'c1': 0, 'r2': 3, 'c2': 4, 'filters': {}}, 'autofilter')
    eq((main['defaultColWidth'], main['defaultRowHeight']), (64, 20), 'default sizes')
    vals = main['validations']
    eq(len(vals), 2, 'validation count')
    eq((vals[0]['type'], vals[0]['f1'], vals[0]['ranges'], vals[0]['error'], vals[0]['errorTitle'], vals[0]['showDropdown']),
       ('list', '"Apple,Pear,Plum"', [{'r1': 1, 'c1': 0, 'r2': 19, 'c2': 0}], 'Choose a fruit', 'Oops', True), 'list validation')
    eq((vals[1]['type'], vals[1]['op'], vals[1]['f1'], vals[1]['f2']), ('whole', 'between', '0', '100'), 'whole validation')
    cfs = main['condFormats']
    eq([x['type'] for x in cfs], ['cellIs', 'colorScale', 'expression', 'dataBar'], 'cf types')
    eq((cfs[0]['op'], cfs[0]['f1'], cfs[0]['style'].get('fill'), cfs[0]['style'].get('color')), ('greaterThan', '4', '#FFC7CE', '#9C0006'), 'cellIs rule')
    eq(cfs[1]['colors'], ['#F8696B', '#63BE7B'], 'color scale colors')
    eq((cfs[2]['f1'], cfs[2]['style'].get('b')), ('LEN(A2)>4', True), 'expression rule')
    eq(cfs[3]['color'], '#638EC6', 'data bar color')
    oc = other['cells']
    eq(v('C1', oc), 24, 'Other!C1')
    eq(v('D1', oc), 21, 'Other!D1 scoped name')
    eq(sorted(map(tuple, r['names'])), [('LocalName', 'Other!$B$1', 'Other'), ('Rate', 'Main!$C$10', None)], 'defined names')
    eq((r['props'].get('title'), r['props'].get('author')), ('From openpyxl', 'pytest'), 'doc properties')

    r2 = res[rel[1]]
    eq(r2['warnings'], [], '1904 import warnings')
    c2 = r2['sheets'][0]['cells']
    eq(c2['A1']['v'], serial(datetime.datetime(2024, 1, 15)), '1904 date converted')
    eq(c2['A1']['input'], '1/15/2024', '1904 date input')
    eq(c2['A2']['v'], serial(datetime.datetime(2000, 2, 29, 6)), '1904 datetime converted')
    eq(c2['A3']['v'], 0.5, '1904 time-only unchanged')
    eq(c2['B1']['v'], serial(datetime.datetime(2024, 1, 16)), '1904 formula on converted date')
    eq(c2['C1']['v'], 42, '1904 plain number unchanged')


# ---------------------------------------------------------------------------------------------------------------------
# (c) print settings (sheet.pageSetup) in both directions
# ---------------------------------------------------------------------------------------------------------------------
PRINT_EXPORT_DRIVER = r"""
(function () {
  var wb = T.wb({ A1: 'Title', A2: '1', 'Data Sheet!A1': 'x' }, ['Sheet1', 'Data Sheet']);
  wb.sheets[1].pageSetup = {
    orientation: 'landscape', paper: 'a4', margins: { top: 1, bottom: 0.9, left: 0.5, right: 0.6, header: 0.4, footer: 0.35 },
    scale: 85, fitToPage: true, fitWidth: 1, fitHeight: 0,
    printArea: [{ r1: 0, c1: 0, r2: 19, c2: 3 }, { r1: 0, c1: 5, r2: 4, c2: 6 }],
    titleRows: { r1: 0, r2: 1 }, titleCols: { c1: 0, c2: 1 }, rowBreaks: [10, 25], colBreaks: [4],
    gridlines: true, headings: false, centerH: true, centerV: false,
    header: { left: 'R&D', center: '&[Tab]', right: 'Page &[Page] of &[Pages]' }, footer: { left: '', center: '&[File]', right: '' },
    pageOrder: 'overThenDown', firstPageNumber: null
  };
  print('@@OUT@@' + OX.Base64.encode(OX.XLSX.write(wb)));
})();
"""

PRINT_IMPORT_DRIVER = r"""
(function () {
  var wb = OX.XLSX.read(read(PATH, 'binary'));
  print('@@OUT@@' + JSON.stringify({ warnings: wb.importWarnings, ps: wb.sheets.map(function (s) { return s.pageSetup || null; }) }));
})();
"""


def verify_print_settings():
    print('(c) print settings both ways')
    path = os.path.join(OUT, 'print_export.xlsx')
    with open(path, 'wb') as f:
        f.write(base64.b64decode(run_jsc(PRINT_EXPORT_DRIVER, 'print_export_driver.js')))
    with warnings.catch_warnings(record=True) as w:
        warnings.simplefilter('always')
        wb = openpyxl.load_workbook(path)
    eq([str(x.message) for x in w], [], 'openpyxl load warnings (print)')
    ws = wb['Data Sheet']
    check(not wb['Sheet1'].print_area, 'no print area on default sheet')
    eq((ws.page_setup.orientation, str(ws.page_setup.paperSize), str(ws.page_setup.scale)), ('landscape', '9', '85'), 'orientation/paper/scale')
    eq((str(ws.page_setup.fitToWidth), str(ws.page_setup.fitToHeight)), ('1', '0'), 'fitTo width/height')
    check(ws.sheet_properties.pageSetUpPr is not None and ws.sheet_properties.pageSetUpPr.fitToPage, 'fitToPage flag')
    m = ws.page_margins
    eq((m.top, m.bottom, m.left, m.right, m.header, m.footer), (1.0, 0.9, 0.5, 0.6, 0.4, 0.35), 'margins')
    eq(ws.page_setup.pageOrder, 'overThenDown', 'page order')
    check(ws.print_options.gridLines and ws.print_options.horizontalCentered, 'print options')
    eq(ws.print_area, "'Data Sheet'!$A$1:$D$20,'Data Sheet'!$F$1:$G$5", 'print area')
    eq((ws.print_title_rows, ws.print_title_cols), ('$1:$2', '$A:$B'), 'print titles')
    eq([b.id for b in ws.row_breaks.brk], [10, 25], 'row breaks')
    eq([b.id for b in ws.col_breaks.brk], [4], 'col breaks')
    eq((ws.oddHeader.left.text, ws.oddHeader.center.text, ws.oddHeader.right.text), ('R&&D', '&A', 'Page &P of &N'), 'header sections')
    eq(ws.oddFooter.center.text, '&F', 'footer')

    # openpyxl -> OpenSheet
    wb2 = openpyxl.Workbook()
    s = wb2.active
    s.title = 'Report'
    s['A1'] = 'x'
    s.page_setup.orientation = 'landscape'
    s.page_setup.paperSize = s.PAPERSIZE_LEGAL
    s.page_setup.fitToWidth = 2
    s.page_setup.fitToHeight = 0
    s.sheet_properties.pageSetUpPr.fitToPage = True
    s.page_margins.left = 0.25
    s.page_margins.right = 0.25
    s.page_margins.top = 0.75
    s.page_margins.bottom = 0.75
    s.page_margins.header = 0.3
    s.page_margins.footer = 0.3
    s.print_area = 'A1:F30'
    s.print_title_rows = '1:3'
    s.print_title_cols = 'A:A'
    s.print_options.headings = True
    from openpyxl.worksheet.pagebreak import Break  # noqa: E402
    s.row_breaks.append(Break(id=15))
    s.col_breaks.append(Break(id=3))
    s.oddHeader.center.text = 'Sales & Co'
    s.oddFooter.right.text = 'Page &P of &N'
    p2 = os.path.join(OUT, 'openpyxl_print.xlsx')
    wb2.save(p2)
    with zipfile.ZipFile(p2) as z:
        sx = z.read('xl/worksheets/sheet1.xml').decode()
    rel = os.path.relpath(p2, ROOT)
    res = json.loads(run_jsc('var PATH = ' + json.dumps(rel) + ';\n' + PRINT_IMPORT_DRIVER, 'print_import_driver.js'))
    ps = res['ps'][0]
    check(ps is not None, 'pageSetup imported')
    eq((ps['orientation'], ps['paper'], ps['fitToPage'], ps['fitWidth'], ps['fitHeight']), ('landscape', 'legal', True, 2, 0), 'openpyxl page setup')
    eq((ps['margins']['left'], ps['margins']['top']), (0.25, 0.75), 'openpyxl margins')
    eq(ps['printArea'], [{'r1': 0, 'c1': 0, 'r2': 29, 'c2': 5}], 'openpyxl print area')
    eq((ps['titleRows'], ps['titleCols']), ({'r1': 0, 'r2': 2}, {'c1': 0, 'c2': 0}), 'openpyxl print titles')
    eq(ps['headings'], True, 'openpyxl headings')
    eq(res['warnings'], [], 'openpyxl print import warnings (empty even/first headers ignored)')
    # openpyxl writes <brk id="15" .../>; man attribute decides whether it is a manual break
    want_rb = [15] if 'man="1"' in sx else []
    eq((ps['rowBreaks'], ps['colBreaks']), (want_rb, [3] if want_rb else []), 'openpyxl breaks (brk id == first row of the new page, 0-based)')
    eq((ps['header']['center'], ps['footer']['right']), ('Sales & Co', 'Page &[Page] of &[Pages]'), 'openpyxl header/footer')


if __name__ == '__main__':
    verify_export()
    verify_import()
    verify_print_settings()
    print('verify_xlsx: %d checks, %d failed' % (checks, len(failures)))
    sys.exit(1 if failures else 0)
