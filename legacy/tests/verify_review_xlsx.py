"""Cross-check protection, hyperlinks, threaded comments and drawings in .xlsx against openpyxl, both directions.

Run:  python3 -I tests/verify_review_xlsx.py
 (a) OpenSheet writes sheet/workbook protection (password hash), cell locked/hidden flags, external + internal
     hyperlinks, a threaded comment (with its legacy-comment fallback), a picture and shapes -> openpyxl must load it
     without warnings and see the same settings; the package must contain the threadedComments, persons and
     drawing parts with valid relationships.
 (b) openpyxl writes hyperlinks, sheet protection with a password and locked/hidden cells -> OpenSheet imports them
     and accepts the password.
"""
import base64
import os
import site
import subprocess
import sys
import warnings
import zipfile

if site.getusersitepackages() not in sys.path:
    sys.path.append(site.getusersitepackages())

import openpyxl  # noqa: E402
from openpyxl.styles import Protection  # noqa: E402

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


def run_jsc(src, name):
    path = os.path.join(OUT, name)
    with open(path, 'w', encoding='utf-8') as f:
        f.write(src)
    res = subprocess.run([os.path.join(ROOT, 'tests', 'run.sh'), os.path.relpath(path, ROOT)], cwd=ROOT, capture_output=True, text=True)
    for ln in res.stdout.splitlines():
        if ln.startswith('@@OUT@@'):
            return ln[len('@@OUT@@'):]
    print(res.stdout[-3000:], res.stderr[-3000:])
    raise SystemExit('no output from %s' % name)


EXPORT = r"""
(function () {
  var wb = OX.Workbook.create(2), sh = wb.sheets[0];
  wb.tx('x', function () {
    wb.setInput(sh, 0, 0, 'Docs'); wb.setInput(sh, 1, 0, 'Jump'); wb.setInput(sh, 0, 2, '=1+1');
    wb.setStyle(sh, 0, 2, OX.Style.intern({ unlocked: true, hideFormula: true }));
    wb.setStyle(sh, 0, 3, OX.Style.intern({ unlocked: true }));
  });
  sh.hyperlinks = new Map([[0, { url: 'https://example.com/a?b=1&c=2', tip: 'Read the docs' }], [16384, { loc: "'Sheet2'!B3" }]]);
  sh.comments = new Map([[16385 + 1, { id: 't', resolved: false, items: [{ id: 'a', author: 'Ann Lee', text: 'Is this right?', t: '2024-05-01T10:00:00.000Z' }, { id: 'b', author: 'Bob', text: 'Yes', t: '2024-05-02T11:30:00.000Z' }] }]]);
  sh.protection = { hash: OX.Hash.makePassword('secret', 1000), allow: Object.assign({}, OX.XLSXExtras.DEFAULT_ALLOW, { formatCells: true, sort: true, autoFilter: true }) };
  wb.protection = { structure: true, hash: OX.Hash.makePassword('wb', 1000) };
  sh.objects = [{ id: 'p', type: 'picture', src: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', x: 100, y: 40, w: 30, h: 20, alt: 'dot' },
    { id: 's', type: 'shape', shape: 'ellipse', x: 200, y: 80, w: 120, h: 60, fill: '#FF0000', line: '#000000', lineW: 2, text: 'Hi' },
    { id: 't', type: 'textbox', x: 300, y: 300, w: 100, h: 40, text: 'Box', fill: '#FFFFFF', line: null }];
  print('@@OUT@@' + OX.Base64.encode(OX.XLSX.write(wb)));
})();
"""

print('(a) OpenSheet export -> openpyxl')
path = os.path.join(OUT, 'review_export.xlsx')
with open(path, 'wb') as f:
    f.write(base64.b64decode(run_jsc(EXPORT, 'review_export_driver.js')))
with warnings.catch_warnings(record=True) as w:
    warnings.simplefilter('always')
    wb = openpyxl.load_workbook(path)
    eq([str(x.message) for x in w if 'extension' not in str(x.message).lower()], [], 'openpyxl warnings')
ws = wb['Sheet1']
eq(ws.protection.sheet, True, 'sheet protected')
eq(ws.protection.algorithmName, 'SHA-512', 'hash algorithm')
check(bool(ws.protection.hashValue) and bool(ws.protection.saltValue), 'hash + salt written')
eq(int(ws.protection.spinCount), 1000, 'spin count')
eq(ws.protection.formatCells, False, 'formatCells allowed (not protected)')
eq(ws.protection.sort, False, 'sort allowed')
eq(ws.protection.insertRows, True, 'insertRows protected')
eq(ws.protection.objects, True, 'objects protected')
eq(ws['C1'].protection.locked, False, 'C1 unlocked')
eq(ws['C1'].protection.hidden, True, 'C1 formula hidden')
eq(ws['D1'].protection.locked, False, 'D1 unlocked')
eq(ws['A1'].protection.locked, True, 'A1 locked (default)')
eq(wb.security.lockStructure, True, 'workbook structure locked')
eq(ws['A1'].hyperlink.target, 'https://example.com/a?b=1&c=2', 'external hyperlink target')
eq(ws['A1'].hyperlink.tooltip, 'Read the docs', 'hyperlink tooltip')
eq(ws['A2'].hyperlink.location, "'Sheet2'!B3", 'internal hyperlink location')
check(ws['C2'].comment is not None and ws['C2'].comment.text.startswith('[Threaded comment]') and 'Is this right?' in ws['C2'].comment.text, 'legacy comment fallback for the thread')
with zipfile.ZipFile(path) as z:
    names = z.namelist()
    for part in ['xl/threadedComments/threadedComment1.xml', 'xl/persons/person.xml', 'xl/drawings/drawing1.xml', 'xl/media/image1.png', 'xl/drawings/_rels/drawing1.xml.rels']:
        check(part in names, 'part ' + part)
    ct = z.read('[Content_Types].xml').decode()
    check('threadedcomments+xml' in ct and 'person+xml' in ct and 'drawing+xml' in ct and 'image/png' in ct, 'content types')
    rels = z.read('xl/worksheets/_rels/sheet1.xml.rels').decode()
    check('TargetMode="External"' in rels and 'relationships/threadedComment' in rels and 'relationships/drawing' in rels, 'sheet relationships')
    tc = z.read('xl/threadedComments/threadedComment1.xml').decode()
    check(tc.count('<threadedComment ') == 2 and 'parentId=' in tc, 'thread root + reply')
    check('Ann Lee' in z.read('xl/persons/person.xml').decode(), 'person written')
    sx = z.read('xl/worksheets/sheet1.xml').decode()
    order = [sx.find(t) for t in ['</sheetData>', '<sheetProtection', '<hyperlinks>', '<pageMargins', '<drawing ', '<legacyDrawing']]
    check(all(i >= 0 for i in order) and order == sorted(order), 'worksheet element order %r' % order)
    dr = z.read('xl/drawings/drawing1.xml').decode()
    check(dr.count('<xdr:oneCellAnchor>') == 3 and 'prst="ellipse"' in dr and 'txBox="1"' in dr and 'r:embed=' in dr, 'drawing anchors')

print('(b) openpyxl -> OpenSheet import')
from openpyxl.worksheet.protection import SheetProtection  # noqa: E402
src = openpyxl.Workbook()
s = src.active
s.title = 'Main'
src.create_sheet('Other')
s['A1'] = 'Example'
s['A1'].hyperlink = 'https://example.org/x'
s['A1'].hyperlink.tooltip = 'Tip text'
s['A2'] = 'Go'
s['A2'].hyperlink = openpyxl.worksheet.hyperlink.Hyperlink(ref='A2', location='Other!C5')
s['B1'] = '=1+2'
s['B1'].protection = Protection(locked=False, hidden=True)
s.protection = SheetProtection(sheet=True, formatColumns=False, deleteRows=False)
s.protection.password = 'abc'
inp = os.path.join(OUT, 'review_openpyxl.xlsx')
src.save(inp)
with open(inp, 'rb') as f:
    b64 = base64.b64encode(f.read()).decode()
IMPORT = r"""
(function () {
  var wb = OX.XLSX.read(OX.Base64.decode('%s')), s = wb.sheets[0], p = s.protection || {}, st = s.styleAt(0, 1) || {};
  print('@@OUT@@' + JSON.stringify({ l1: s.hyperlinks && s.hyperlinks.get(0), l2: s.hyperlinks && s.hyperlinks.get(16384), prot: !!s.protection,
    pw: OX.Hash.verify(p, 'abc'), bad: OX.Hash.verify(p, 'abd'), fc: p.allow && p.allow.formatColumns, dr: p.allow && p.allow.deleteRows, ir: p.allow && p.allow.insertRows,
    unl: !!st.unlocked, hid: !!st.hideFormula }));
})();
""" % b64
import json  # noqa: E402
res = json.loads(run_jsc(IMPORT, 'review_import_driver.js'))
eq(res['l1'], {'url': 'https://example.org/x', 'tip': 'Tip text'}, 'imported external link')
eq(res['l2'], {'loc': 'Other!C5'}, 'imported internal link')
eq(res['prot'], True, 'imported protection')
eq(res['pw'], True, 'openpyxl legacy password accepted')
eq(res['bad'], False, 'wrong password rejected')
eq(res['fc'], True, 'formatColumns allowed')
eq(res['dr'], True, 'deleteRows allowed')
eq(res['ir'], False, 'insertRows protected')
eq(res['unl'], True, 'unlocked flag imported')
eq(res['hid'], True, 'hidden flag imported')

print('verify_review_xlsx: %d checks, %d failed' % (checks, len(failures)))
sys.exit(1 if failures else 0)
