#!/usr/bin/env python3
# SPDX-License-Identifier: MIT OR Apache-2.0
"""Files for tests/app/io_rust.js (Rust file I/O in the app), written to the folder given:
  data.csv      the table run_app_check.sh opens (any small CSV)
  records.json  records with every kind of value: numbers, big numbers, text, ISO dates, booleans, nulls, nested
  big.json      ROWS records of six fields, for the timings
  big.csv       CSV_ROWS rows of eight typed columns, for the timings; sj.csv: Shift_JIS text
  out.json, out2.json   placeholders the check saves over (valid, since the app opens them)
Usage: python3 -I tests/io/make_app_files.py DIR [JSON_ROWS] [CSV_ROWS]"""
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
for n in ('out.json', 'out2.json'):
    with open(os.path.join(d, n), 'w') as f:
        f.write('[{"a": 1}]\n')
print('wrote', d)
