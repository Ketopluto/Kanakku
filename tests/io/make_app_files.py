#!/usr/bin/env python3
# SPDX-License-Identifier: MIT OR Apache-2.0
"""Files for tests/app/io_rust.js (Rust file I/O in the app), written to the folder given:
  data.csv      the table run_app_check.sh opens (any small CSV)
  records.json  records with every kind of value: numbers, big numbers, text, ISO dates, booleans, nulls, nested
  big.json      ROWS records of six fields, for the timings
  big.csv       CSV_ROWS rows of eight typed columns, for the timings; sj.csv: Shift_JIS text
  big.ods       ODS_ROWS rows of six typed columns; rt.ods: a placeholder the check writes a workbook to
  out.json, out2.json   placeholders the check saves over (valid, since the app opens them)
Usage: python3 -I tests/io/make_app_files.py DIR [JSON_ROWS] [CSV_ROWS] [ODS_ROWS]"""
import json
import os
import random
import sys

d = sys.argv[1]
rows = int(sys.argv[2]) if len(sys.argv) > 2 else 100000
text_rows = int(sys.argv[3]) if len(sys.argv) > 3 else 200000
os.makedirs(d, exist_ok=True)
r = random.Random(5)
with open(os.path.join(d, 'data.csv'), 'w') as f:
    f.write('id,amount,word,flag,price,note\n')
    for i in range(12):
        f.write('%d,%d,%s,%s,%.2f,n%d\n' % (i, i * 7, r.choice(['alpha', 'beta', 'gamma']), i % 2 == 0, i * 1.5, i))
recs = '''[
 {"id": 1, "name": "Ann", "price": 12.5, "when": "2024-01-15", "ok": true, "tags": ["a", "b"], "addr": {"city": "Chennai", "pin": "600001"}},
 {"id": 2, "name": "Bé ✓", "price": 123456789012345678901, "when": "2024-01-15T13:45:30", "ok": false, "note": null},
 {"id": 3, "name": "say \\"hi\\"\\nline", "price": -0.5, "when": "13:45", "extra": 1e-7, "addr": {"city": "Madurai"}},
 {"name": "=SUM(A1)", "price": "007", "when": "2024-02-30", "__proto__": 5, "toString": "x"}
]
'''
with open(os.path.join(d, 'records.json'), 'w', encoding='utf-8') as f:
    f.write(recs)
with open(os.path.join(d, 'big.json'), 'w') as f:
    f.write('[\n')
    for i in range(rows):
        rec = {'id': i, 'name': 'item %d' % i, 'price': round(r.uniform(0, 1000), 2),
               'date': '2024-%02d-%02d' % (1 + i % 12, 1 + i % 28), 'active': i % 3 == 0, 'qty': r.randint(0, 500)}
        f.write(json.dumps(rec) + (',\n' if i < rows - 1 else '\n'))
    f.write(']\n')
# delimited text: a 200k-row CSV (numbers, grouped numbers, dates, times, currencies, quoted text with commas and
# line breaks, leading zeros) and a Shift_JIS file without a byte-order mark (read with the app's TextDecoder)
with open(os.path.join(d, 'big.csv'), 'w', encoding='utf-8', newline='') as f:
    f.write('id,name,amount,date,time,price,code,note\r\n')
    for i in range(text_rows):
        f.write('%d,item %d,"%s",%s,%d:%02d,$%.2f,%05d,%s\r\n' % (
            i, i, '{:,}'.format(r.randint(0, 9999999)), '%d/%d/20%02d' % (1 + i % 12, 1 + i % 28, i % 30), i % 24, i % 60,
            r.uniform(0, 5000), i % 100000, '"says ""hi"", ok"' if i % 7 == 0 else 'plain'))
with open(os.path.join(d, 'sj.csv'), 'wb') as f:
    f.write('名前,数量,日付\r\n東京,12,2024/1/5\r\n大阪,"1,234",2024/2/29\r\nこんにちは,−3,13:45\r\n'.encode('shift_jis'))
# .ods: ODS_ROWS rows of six typed columns (numbers, text, dates, percentages, formulas), as LibreOffice
# writes them, and a placeholder the check fills with a workbook the page writes
ods_rows = int(sys.argv[4]) if len(sys.argv) > 4 else 100000
NS = ('xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" '
      'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" '
      'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" xmlns:number="urn:oasis:names:tc:opendocument:xmlns:datastyle:1.0" '
      'xmlns:of="urn:oasis:names:tc:opendocument:xmlns:of:1.2"')
parts = ['<?xml version="1.0" encoding="UTF-8"?><office:document-content %s office:version="1.2"><office:automatic-styles>'
         '<number:date-style style:name="N37"><number:year number:style="long"/><number:text>-</number:text><number:month number:style="long"/>'
         '<number:text>-</number:text><number:day number:style="long"/></number:date-style>'
         '<number:percentage-style style:name="N11"><number:number number:decimal-places="1" number:min-integer-digits="1"/><number:text>%%</number:text></number:percentage-style>'
         '<style:style style:name="ce1" style:family="table-cell" style:data-style-name="N37"/>'
         '<style:style style:name="ce2" style:family="table-cell" style:data-style-name="N11"><style:text-properties fo:font-weight="bold"/></style:style>'
         '</office:automatic-styles><office:body><office:spreadsheet><table:table table:name="Data">' % NS]
parts.append('<table:table-row>' + ''.join('<table:table-cell office:value-type="string"><text:p>%s</text:p></table:table-cell>' % h
                                         for h in ('id', 'name', 'amount', 'date', 'share', 'double')) + '</table:table-row>')
for i in range(ods_rows):
    parts.append('<table:table-row><table:table-cell office:value-type="float" office:value="%d"><text:p>%d</text:p></table:table-cell>'
                 '<table:table-cell office:value-type="string"><text:p>item %d &amp; co</text:p></table:table-cell>'
                 '<table:table-cell office:value-type="float" office:value="%.2f"><text:p>x</text:p></table:table-cell>'
                 '<table:table-cell table:style-name="ce1" office:value-type="date" office:date-value="2024-%02d-%02d"><text:p>d</text:p></table:table-cell>'
                 '<table:table-cell table:style-name="ce2" office:value-type="percentage" office:value="%.3f"><text:p>p</text:p></table:table-cell>'
                 '<table:table-cell table:formula="of:=[.C%d]*2" office:value-type="float" office:value="0"><text:p>0</text:p></table:table-cell></table:table-row>'
                 % (i, i, i, r.uniform(0, 1e5), 1 + i % 12, 1 + i % 28, r.random(), i + 2))
parts.append('</table:table></office:spreadsheet></office:body></office:document-content>')
import zipfile
with zipfile.ZipFile(os.path.join(d, 'big.ods'), 'w', zipfile.ZIP_DEFLATED) as z:
    z.writestr(zipfile.ZipInfo('mimetype'), 'application/vnd.oasis.opendocument.spreadsheet', compress_type=zipfile.ZIP_STORED)
    z.writestr('content.xml', ''.join(parts))
    z.writestr('META-INF/manifest.xml', '<?xml version="1.0" encoding="UTF-8"?><manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2"/>')
with zipfile.ZipFile(os.path.join(d, 'rt.ods'), 'w', zipfile.ZIP_DEFLATED) as z:
    z.writestr(zipfile.ZipInfo('mimetype'), 'application/vnd.oasis.opendocument.spreadsheet', compress_type=zipfile.ZIP_STORED)
    z.writestr('content.xml', '<?xml version="1.0" encoding="UTF-8"?><office:document-content %s><office:body><office:spreadsheet>'
               '<table:table table:name="Sheet1"><table:table-row><table:table-cell office:value-type="float" office:value="1"/>'
               '</table:table-row></table:table></office:spreadsheet></office:body></office:document-content>' % NS)
for n in ('out.json', 'out2.json'):
    with open(os.path.join(d, n), 'w') as f:
        f.write('[{"a": 1}]\n')
print('wrote', d)
