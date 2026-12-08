# SPDX-License-Identifier: MIT OR Apache-2.0
"""Inputs for the file-format differential test (tests/io/run.py): the fixtures captured from the JavaScript
tests, plus generated files that cover every feature of each format (and malformed ones)."""
import json
import os
import random

# ------------------------------------------------------------------------------------------------ shared


def captured(cap, fn):
    m = os.path.join(cap, 'manifest.jsonl')
    if not os.path.exists(m):
        return []
    out = []
    for line in open(m, encoding='utf-8'):
        e = json.loads(line)
        if e['fn'] == fn:
            out.append(e)
    return out


WORDS = ['alpha', 'beta', 'Gamma', 'delta', 'ünïcödé', '✓ check', '𝄞', 'a,b', 'say "hi"', 'x\ny', 'tab\tz', '', ' ',
         'TRUE', 'false', 'null', '0', '007', '1e5', '-', '=SUM(A1)', '#N/A', 'Ω', 'toString', '__proto__', 'constructor',
         '2023', '10', '4294967295', '4294967294', '01', 'a.b', 'emoji 😀', ' sep', ' nb', '\\', '/', '\u0001ctl']
DATES = ['2024-01-15', '2024-02-29', '2023-02-29', '1899-12-31', '1900-01-01', '1900-02-28', '1900-03-01',
         '2024-01-15T13:45', '2024-01-15 13:45:30', '2024-01-15T13:45:30.250', '2024-01-15T24:00', '2024-13-01',
         '2024-01-15T13:45:30Z', '2024-1-5', '9999-12-31', '2024-01-15T13:45:60', '0001-01-01']


def jstr(r, s):
    """A JSON string literal, sometimes with escapes the writer chose."""
    t = json.dumps(s, ensure_ascii=r.random() < 0.3)
    if r.random() < 0.1:
        t = t.replace('/', '\\/')
    return t


def jnum(r):
    k = r.random()
    if k < 0.25:
        return str(r.randint(-1000, 100000))
    if k < 0.4:
        return repr(round(r.uniform(-1e6, 1e6), r.randint(0, 6)))
    if k < 0.5:
        return ''.join(r.choice('123456789') for _ in range(1)) + ''.join(r.choice('0123456789') for _ in range(r.randint(14, 25)))
    if k < 0.55:
        return '0.' + ''.join(r.choice('0123456789') for _ in range(r.randint(10, 22)))
    if k < 0.6:
        return r.choice(['1e400', '-1e400', '1E-400', '-0', '0', '0.0', '1.5e+300', '123456789012345', '1234567890123456',
                         '9007199254740993', '12345678901234567890e3', '1.000000000000000000001', '100000000000000000000.00'])
    if k < 0.7:
        return repr(r.uniform(-1, 1) * 10 ** r.randint(-20, 20))
    return str(r.randint(0, 10))


def jval(r, depth=0):
    k = r.random()
    if depth > 3 or k < 0.35:
        c = r.random()
        if c < 0.3:
            return jnum(r)
        if c < 0.55:
            return jstr(r, r.choice(WORDS))
        if c < 0.7:
            return jstr(r, r.choice(DATES))
        return r.choice(['true', 'false', 'null'])
    if k < 0.55:
        return '[' + ','.join(jval(r, depth + 1) for _ in range(r.randint(0, 4))) + ']'
    return jobj(r, depth + 1)


def jkey(r):
    return jstr(r, r.choice(WORDS + ['id', 'name', 'value', 'price', 'qty', 'date', 'a', 'b', 'c', 'x.y']))


def jobj(r, depth=0, n=None):
    n = r.randint(0, 5) if n is None else n
    ws = r.choice(['', ' ', '\n  ', '\t'])
    return '{' + ws + (',' + ws).join(jkey(r) + ws + ':' + ws + jval(r, depth + 1) for _ in range(n)) + ws + '}'


def gen_json(r):
    k = r.random()
    keys = [r.choice(WORDS + ['id', 'name', 'price', 'when']) for _ in range(r.randint(1, 6))]
    if k < 0.45:  # records
        recs = []
        for _ in range(r.randint(0, 12)):
            if r.random() < 0.05:
                recs.append(jval(r))
                continue
            ks = r.sample(keys, r.randint(0, len(keys)))
            recs.append('{' + ','.join(jstr(r, kk) + ':' + jval(r, 2) for kk in ks) + '}')
        doc = '[' + ',\n'.join(recs) + ']'
    elif k < 0.55:  # wrapper object
        recs = ['{' + ','.join(jstr(r, kk) + ':' + jval(r, 2) for kk in keys) + '}' for _ in range(r.randint(1, 5))]
        parts = [jstr(r, 'data') + ':[' + ','.join(recs) + ']']
        for _ in range(r.randint(0, 7)):
            parts.append(jkey(r) + ':' + jval(r, 2))
        r.shuffle(parts)
        doc = '{' + ','.join(parts) + '}'
    elif k < 0.65:
        doc = '[' + ','.join('[' + ','.join(jval(r, 3) for _ in range(r.randint(0, 5))) + ']' for _ in range(r.randint(1, 6))) + ']'
    elif k < 0.75:
        doc = '[' + ','.join(jval(r, 3) for _ in range(r.randint(0, 8))) + ']'
    elif k < 0.85:
        doc = jobj(r, 0, r.randint(1, 6))
    else:
        doc = jval(r)
    # malformed variants
    m = r.random()
    if m < 0.08 and len(doc) > 2:
        doc = doc[:r.randint(1, len(doc) - 1)]
    elif m < 0.14:
        i = r.randint(0, len(doc))
        doc = doc[:i] + r.choice([',', '}', ']', 'x', '"', '\\q', '\u0001', '😀', '01', '+1', "'a'", 'tru']) + doc[i:]
    data = doc.encode('utf-8')
    if r.random() < 0.15:
        data = b'\xef\xbb\xbf' + data
    if r.random() < 0.03:
        data = data.replace(b'a', b'\xff', 1)
    if r.random() < 0.03:
        data = b'\xef\xbb\xbf\xef\xbb\xbf' + data
    return data


def jobs_json(d, cap, count, seed):
    r = random.Random(seed)
    out = []
    os.makedirs(os.path.join(d, 'json'), exist_ok=True)
    for i, e in enumerate(captured(cap, 'json')):
        out.append({'k': 'json_open', 'in': e['file'], 'name': 'fixture%d.json' % i, 'out': os.path.join(d, 'json', 'cap%d.out' % i)})
    names = ['data.json', 'My Data.v2.json', 'x', 'a/b:c*?.json', '.json', 'very long name ' * 4 + '.json', 'résumé 😀.json']
    for i in range(count):
        p = os.path.join(d, 'json', 'g%d.json' % i)
        with open(p, 'wb') as f:
            f.write(gen_json(r))
        out.append({'k': 'json_open', 'in': p, 'name': r.choice(names), 'out': os.path.join(d, 'json', 'g%d.out' % i)})
    # Data › Get Data › From JSON into an existing workbook: the Rust side writes each file's sheet (json_records),
    # then the v0 side compares its own import with that sheet added to the same workbook (json_import, phase 2)
    files = [j for j in out if j['k'] == 'json_open']
    for i, j in enumerate(files[::3]):
        doc = os.path.join(d, 'json', 'r%d.osheet' % i)
        out.append({'k': 'json_records', 'in': j['in'], 'name': j['name'], 'out': doc, 'rust_only': True})
        out.append({'k': 'json_import', 'in': j['in'], 'name': j['name'], 'doc': doc, 'seed': seed * 7000 + i,
                    'out': os.path.join(d, 'json', 'i%d.out' % i), 'phase': 2})
    for i in range(count):
        out.append({'k': 'json_export', 'seed': seed * 100000 + i, 'payload': os.path.join(d, 'json', 'e%d.payload' % i),
                    'out': os.path.join(d, 'json', 'e%d.out' % i)})
    return out


def jobs(fmt, d, cap, count, seed):
    if fmt == 'json':
        return jobs_json(d, cap, count, seed)
    raise SystemExit('no generator for ' + fmt)
