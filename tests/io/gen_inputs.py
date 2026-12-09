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


# ------------------------------------------------------------------------------------------------ text / csv

FIELDS = ['42', '-7', '3.25', '0.5', '.5', '-.5', '1,234', '1,234.56', '1.234,56', '1 234,5', "1'234.5", '1 234,5', '007', '0.07',
          '12345678901234567', '1234567890123456789012', '1e5', '2.5E-3', '1,5', '12,5%', '(45)', '45-', '−3', '+8', '$5', '$1,234.50',
          'US$ 3', '5 USD', '€12,50', '12,50 €', '£7', '¥100', '₹99.5', 'EUR 4', '10%', '-3.5 %', '1/2/2024', '13/2/2024', '2/13/2024',
          '2024-02-29', '2023-02-29', '2024-1-5', '24-01-05', '05.01.2024', '5-Jan-2024', '5 January 24', 'Jan 5, 2024', 'Sept 3rd 2023',
          'March 3 2024', 'Mar. 3, 2024', '3 sept. 2023', '2024-01-15T13:45', '2024-01-15 13:45:30', '1/2/2024 3:04 PM', '1/2/2024 t 5:06',
          '13:45', '1:05 am', '12:00 PM', '23:59:59.5', '24:00', '9:60', 'TRUE', 'false', 'True', '=SUM(A1)', '=', "'x", '#N/A', 'hello',
          'Hello World', 'ünïcödé', '✓', '𝄞 clef', '', '', '', ' ', '  pad  ', '-', '.', ',', '1/2', '1-2-3', '2024/13/01', '0', '0.0',
          '1.', '1.e5', '00', '0x1F', 'Infinity', '1e400', '-0', '12:30:45 pm', '31/12/99', '1/1/29', '1/1/30', '1900-02-29', '1899-12-31',
          '9999-12-31', '12.31.2024', '2024.12.31', '1 234', 'abc123', '$', '%', '(', '()', '( 5 )', '5%-', '$-5', '-$5', 'USD', '1,23,456']
ENCODED = ['shift_jis', 'gb18030', 'koi8-r', 'windows-1251', 'euc-kr', 'big5', 'windows-1250', 'euc-jp', 'windows-1253']
WORDS_ENC = {'shift_jis': 'こんにちは 東京', 'gb18030': '你好 北京', 'koi8-r': 'Привет мир', 'windows-1251': 'Привет мир', 'euc-kr': '안녕 서울',
             'big5': '你好 台北', 'windows-1250': 'Łódź Žluť', 'euc-jp': 'こんにちは 大阪', 'windows-1253': 'Γειά σου'}


def gen_text(r, delim, qual, ncols, nrows, extra_words=()):
    nl = r.choice(['\n', '\r\n', '\r', '\n'])
    lines = []
    pool = FIELDS + list(extra_words)
    for i in range(nrows):
        row = []
        for _ in range(ncols + (r.randint(-1, 1) if r.random() < 0.15 else 0)):
            f = r.choice(pool) if i or r.random() < 0.3 else r.choice(['id', 'Name', 'amount', 'date', 'Total ✓', 'x', 'X', 'when', 'note'])
            k = r.random()
            if qual and (k < 0.2 or delim in f or qual in f or '\n' in f):
                f = qual + f.replace(qual, qual * 2) + qual
                if r.random() < 0.05:
                    f += 'junk'
            elif k < 0.25 and qual:
                f = qual + f + nl + 'more' + qual
            row.append(f)
        lines.append(delim.join(row))
    text = nl.join(lines)
    if r.random() < 0.5:
        text += nl
    if r.random() < 0.05 and qual:
        text += qual + 'unterminated' + nl + 'x'
    if r.random() < 0.05:
        text += nl + nl
    return text


def jobs_text(d, cap, count, seed):
    r = random.Random(seed + 11)
    out = []
    t = os.path.join(d, 'text')
    os.makedirs(t, exist_ok=True)
    for i, e in enumerate(captured(cap, 'text_parse')):
        out.append({'k': 'text_parse', 'in': e['file'], 'opts': e['opts'] or {}, 'out': os.path.join(t, 'cp%d.out' % i)})
    for i, e in enumerate(captured(cap, 'text_bytes')):
        out.append({'k': 'text_decode', 'in': e['file'], 'out': os.path.join(t, 'cb%d.out' % i)})
    for i in range(count):
        delim = r.choice([',', ',', ';', '\t', '|', ' ', '~~', '¦', '::'])
        qual = r.choice(['"', '"', '"', "'", ''])
        ncols, nrows = r.randint(1, 7), r.randint(0, 25)
        enc = r.choice(['utf-8'] * 6 + ['utf-16le', 'utf-16be', 'windows-1252', 'iso-8859-1', 'iso-8859-15'] + ENCODED)
        extra = [WORDS_ENC[enc]] if enc in WORDS_ENC else []
        text = gen_text(r, delim, qual, ncols, nrows, extra)
        job = {'k': 'text_load', 'name': r.choice(['data.csv', 'My file.tsv', 'x.txt', 'a:b*c.csv', 'résumé 😀.csv']),
               'out': os.path.join(t, 'l%d.out' % i), 'encoding': enc}
        p = os.path.join(t, 'l%d.bin' % i)
        if enc in ENCODED:
            # ASCII and the language's own words only: for symbols such as − £ ¥ Python's tables and the WHATWG ones
            # (TextDecoder, encoding_rs) disagree, which would test Python, not the app (tests/app/io_rust.js
            # compares the app's own TextDecoder with Rust)
            safe = ''.join(ch for ch in text if ord(ch) < 128 or ch in WORDS_ENC[enc])
            data = safe.encode(enc, 'ignore')
            # JavaScriptCore has no TextDecoder: the v0 side reads the same text as UTF-8
            u = os.path.join(t, 'l%d.utf8' % i)
            with open(u, 'wb') as f:
                f.write(data.decode(enc).encode('utf-8'))
            job['utf8'] = u
        elif enc.startswith('utf-16'):
            data = text.encode(enc)
            if r.random() < 0.6:
                data = (b'\xff\xfe' if enc == 'utf-16le' else b'\xfe\xff') + data
            if r.random() < 0.1:
                data += b'\x00'
        elif enc == 'utf-8':
            data = text.encode('utf-8')
            if r.random() < 0.3:
                data = b'\xef\xbb\xbf' + data
            if r.random() < 0.05:
                data = data.replace(b'a', b'\xc3', 1)
        else:
            data = text.encode('cp1252' if enc == 'windows-1252' else 'latin-1' if enc == 'iso-8859-1' else 'iso8859_15', 'ignore')
            data += bytes(r.randint(0x80, 0xff) for _ in range(r.randint(0, 6)))
        with open(p, 'wb') as f:
            f.write(data)
        job['in'] = p
        job['parse'] = {'delimiter': delim if r.random() < 0.9 else r.choice([',', ';', '']), 'consecutive': r.random() < 0.2,
                        'qualifier': qual if r.random() < 0.9 else r.choice(['"', "'", '']), 'startRow': r.choice([0, 0, 0, 1, 2]), 'maxRows': 0}
        dec, th = r.choice([('.', ','), ('.', ','), (',', '.'), ('.', ''), (',', ' '), ('.', "'"), ('.', ' '), (',', '')])
        job['conv'] = {'dateOrder': r.choice(['MDY', 'DMY', 'YMD']), 'decimal': dec, 'thousands': th}
        job['hasHeader'] = r.random() < 0.6
        job['columns'] = [r.choice(['general'] * 4 + ['text', 'number', 'date', 'skip']) for _ in range(r.randint(0, ncols + 1))]
        out.append(job)
        if i % 3 == 0:
            out.append({'k': 'text_parse', 'in': p if enc == 'utf-8' else job.get('utf8', p), 'opts': dict(job['parse'], maxRows=r.choice([0, 1, 3])),
                        'out': os.path.join(t, 'p%d.out' % i)})
        if i % 4 == 0:
            out.append({'k': 'text_decode', 'in': p, 'out': os.path.join(t, 'd%d.out' % i)})
    # encoding guesses on odd bytes
    for i in range(count // 4):
        p = os.path.join(t, 's%d.bin' % i)
        k = r.random()
        if k < 0.3:
            data = bytes(r.randint(0, 255) for _ in range(r.randint(0, 40)))
        elif k < 0.6:
            data = 'aé✓𝄞,1\n'.encode('utf-16le' if r.random() < 0.5 else 'utf-16be') * r.randint(1, 20)
        else:
            data = 'x,é,✓,𝄞\n'.encode('utf-8') * r.randint(1, 30)
            cut = r.randint(0, len(data))
            data = data[:cut]
        with open(p, 'wb') as f:
            f.write(data)
        out.append({'k': 'text_decode', 'in': p, 'out': os.path.join(t, 's%d.out' % i)})
    return out


def jobs_csv(d, cap, count, seed):
    t = os.path.join(d, 'csv')
    os.makedirs(t, exist_ok=True)
    return [{'k': 'csv_export', 'seed': seed * 300000 + i, 'delim': ',' if i % 3 else '\t', 'payload': os.path.join(t, 'e%d.payload' % i),
             'out': os.path.join(t, 'e%d.out' % i)} for i in range(count)]


def jobs_ods(d, cap, count, seed):
    """The .ods files the JavaScript tests read, and random workbooks the page writes as .ods."""
    t = os.path.join(d, 'ods')
    os.makedirs(t, exist_ok=True)
    out = []
    for i, e in enumerate(captured(cap, 'ods')):
        out.append({'k': 'ods_open', 'in': e['file'], 'out': os.path.join(t, 'c%d.out' % i)})
    for i in range(count):
        out.append({'k': 'ods_open', 'seed': seed * 500000 + i, 'in': os.path.join(t, 'g%d.ods' % i), 'out': os.path.join(t, 'g%d.out' % i)})
        out.append({'k': 'ods_open', 'seed': seed * 500000 + i, 'fuzz': True, 'in': os.path.join(t, 'f%d.ods' % i), 'out': os.path.join(t, 'f%d.out' % i)})
    # saving: random workbooks (some large enough that the read-back check samples), compared entry by entry; then
    # the page reads the file Rust wrote as it reads its own
    for i in range(count):
        opts = {'rows': 120, 'cols': 9} if i % 10 == 9 else {}
        w = {'k': 'ods_write', 'seed': seed * 600000 + i, 'opts': opts, 'payload': os.path.join(t, 'w%d.payload' % i),
             'jsods': os.path.join(t, 'w%d.js.ods' % i), 'rsods': os.path.join(t, 'w%d.rs.ods' % i), 'out': os.path.join(t, 'w%d.out' % i)}
        out.append(w)
        out.append(dict(w, k='ods_rt', out=os.path.join(t, 'w%d.rt' % i), phase=2))
    # number formats as data styles: random codes built from format pieces
    r = random.Random(seed * 77 + 5)
    bits = ['0', '#', '?', ',', '.', '%', 'E+', 'E-', 'e+', '"lit"', '"$"', '\\x', '[Red]', '[h]', '[mm]', '[ss]', '[$€-407]', '[$USD]',
            '[$-409]', 'y', 'yy', 'yyyy', 'm', 'mm', 'mmm', 'mmmm', 'mmmmm', 'd', 'dd', 'ddd', 'dddd', 'h', 'hh', 's', 'ss', '.0', '.00',
            'AM/PM', 'a/p', 'am/pm', '@', ';', '_)', '*-', '$', '€', '£', '¥', '₹', ' ', '-', '/', ':', '(', ')', '"', '\\', '[', ']',
            'General', 'x', 'ü', '0.00', '#,##0', '# ?/?', '?/8', '0.00E+00', 'h:mm', 'mm:ss', 'S', 'Y', 'D', 'M', 'H']
    nfs = []
    for i in range(count * 20):
        nfs.append(''.join(r.choice(bits) for _ in range(1 + r.randrange(7))))
    nf_in = os.path.join(t, 'nf.txt')
    with open(nf_in, 'w', encoding='utf-8') as f:
        f.write(json.dumps(nfs, ensure_ascii=False))
    out.append({'k': 'ods_nf', 'in': nf_in, 'out': os.path.join(t, 'nf.out')})
    return out


def jobs(fmt, d, cap, count, seed):
    if fmt == 'json':
        return jobs_json(d, cap, count, seed)
    if fmt == 'text':
        return jobs_text(d, cap, count, seed)
    if fmt == 'csv':
        return jobs_csv(d, cap, count, seed)
    if fmt == 'ods':
        return jobs_ods(d, cap, count, seed)
    raise SystemExit('no generator for ' + fmt)
