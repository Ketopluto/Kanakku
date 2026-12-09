#!/usr/bin/env python3
# SPDX-License-Identifier: MIT OR Apache-2.0
"""File-format differential test: the page's readers and writers (v0 JavaScript in JavaScriptCore, the engine the
app's WebKit view runs) against the Rust ones (crates/io-json, io-csv, io-ods), on every fixture the JavaScript
tests use (captured while they run) and on generated inputs. Outputs must be identical, byte for byte (ODS files:
each part of the package, unzipped).

Usage: python3 -I tests/io/run.py [--formats json,csv,text,ods] [--count N] [--seed S] [--keep DIR]
"""
import argparse
import json
import os
import random
import re
import shutil
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
T = os.path.join(ROOT, 'tests', 'io')
JSC = '/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc'
sys.path.insert(0, T)
import gen_inputs  # noqa: E402  (tests/io/gen_inputs.py)


def legacy_files():
    """The engine and io scripts in the order legacy/tests/run.sh loads them (paths relative to legacy/)."""
    L = os.path.join(ROOT, 'legacy')
    files = ['js/core/util.js', 'js/core/dates.js', 'js/core/numfmt.js', 'js/core/parser.js', 'js/core/engine.js',
             'js/core/functions/base.js', 'js/core/ops.js']
    for f in sorted(os.listdir(os.path.join(L, 'js/core/functions'))):
        p = 'js/core/functions/' + f
        if p not in files:
            files.append(p)
    for f in sorted(os.listdir(os.path.join(L, 'js/core'))):
        p = 'js/core/' + f
        if p.endswith('.js') and p not in files:
            files.append(p)
    for f in sorted(os.listdir(os.path.join(L, 'js/io'))):
        if f.endswith('.js'):
            files.append('js/io/' + f)
    return files


def run_js(jobs_path, extra=()):
    cmd = [JSC] + legacy_files() + list(extra) + [os.path.join(T, 'js_gen.js'), os.path.join(T, 'js_oracle.js'), '--', jobs_path]
    r = subprocess.run(cmd, cwd=os.path.join(ROOT, 'legacy'), capture_output=True, text=True)
    if r.returncode != 0:
        sys.exit('v0 side failed:\n' + r.stdout[-3000:] + r.stderr[-3000:])


EXAMPLES = {'json': ('io-json', 'json_lines'), 'csv': ('io-csv', 'csv_lines'), 'text': ('io-csv', 'csv_lines'),
            'ods': ('io-ods', 'ods_lines')}


def build(formats):
    done = set()
    for f in formats:
        crate, ex = EXAMPLES[f]
        if (crate, ex) in done:
            continue
        subprocess.run(['cargo', 'build', '-q', '--release', '-p', crate, '--example', ex], cwd=ROOT, check=True)
        done.add((crate, ex))


def run_rs(fmt, jobs_path):
    crate, ex = EXAMPLES[fmt]
    subprocess.run([os.path.join(ROOT, 'target', 'release', 'examples', ex), jobs_path], cwd=ROOT, check=True,
                   stdout=subprocess.DEVNULL)


def capture_fixtures(d):
    """Runs the JavaScript io tests with the readers wrapped, saving every input they get (the repository's
    fixtures are built inside those tests)."""
    cap = os.path.join(d, 'capture')
    os.makedirs(cap, exist_ok=True)
    tests = [os.path.join(ROOT, 'legacy', 'tests', t) for t in
             ('harness.js', 'io.test.js', 'json.test.js', 'ods.test.js', 'review-io.test.js', 'textimport.test.js')]
    prelude = os.path.join(T, 'js_capture.js')
    cmd = [JSC] + legacy_files() + [prelude] + tests + ['--', cap]
    r = subprocess.run(cmd, cwd=os.path.join(ROOT, 'legacy'), capture_output=True, text=True)
    if 'PASSED' not in r.stdout and r.returncode != 0:
        print('note: capture run output:', r.stdout[-500:], r.stderr[-500:])
    return cap


LONE = re.compile(rb'\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f][0-9a-f]{2})|(?<![0-9a-f]{2})\\ud[c-f][0-9a-f]{2}')


def lone_surrogates_replaced(a):
    """JavaScript strings can hold unpaired surrogates (written as \\udXXX escapes in JSON, or as the bytes
    ED A0 80.. in text); Rust strings can't and hold U+FFFD instead (the one explained difference)."""
    a = LONE.sub('�'.encode(), a)
    return re.sub(rb'\xed[\xa0-\xbf][\x80-\xbf]', '�'.encode(), a)


FRAC = re.compile(rb'\[(-?\d+)(?:\.\d+)?,(-?\d+)(?:\.\d+)?,\{')


def fractional_keys_cut(a):
    """A damaged .ods with a fractional repeat count (columns-repeated="2.5") puts later cells at fractional
    columns in JavaScript (key r*16384+2.5); the book model's integer keys hold the whole part (the other
    explained difference)."""
    return FRAC.sub(lambda m: b'[' + m.group(1) + b',' + m.group(2) + b',{', a)


def compare(jobs, label):
    bad = []
    explained = 0
    frac = 0
    for j in jobs:
        a = open(j['out'], 'rb').read() if os.path.exists(j['out']) else b'<missing>'
        b = open(j['out'] + '.rs', 'rb').read() if os.path.exists(j['out'] + '.rs') else b'<missing>'
        if a != b:
            if lone_surrogates_replaced(a) == b:
                explained += 1
                continue
            if fractional_keys_cut(a) == b:
                frac += 1
                continue
            bad.append((j, a, b))
    print(f'{label}: {len(jobs)} cases, {len(bad)} differences' +
          (f' ({explained} more only in unpaired UTF-16 surrogates, which Rust strings hold as U+FFFD)' if explained else '') +
          (f' ({frac} more only in fractional cell positions from fractional repeat counts, which the book model'
           ' holds as whole numbers)' if frac else ''))
    for j, a, b in bad[:8]:
        i = next((k for k in range(min(len(a), len(b))) if a[k] != b[k]), min(len(a), len(b)))
        print('  case', json.dumps({k: v for k, v in j.items() if k not in ('out',)})[:300])
        print('    js:', a[max(0, i - 120):i + 200])
        print('    rs:', b[max(0, i - 120):i + 200])
    return len(bad)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--formats', default='json,csv,text,ods')
    ap.add_argument('--count', type=int, default=300)
    ap.add_argument('--seed', type=int, default=1)
    ap.add_argument('--keep')
    a = ap.parse_args()
    formats = a.formats.split(',')
    d = a.keep or tempfile.mkdtemp(prefix='io-diff-')
    os.makedirs(d, exist_ok=True)
    build(formats)
    cap = capture_fixtures(d)
    total = 0
    for fmt in formats:
        jobs = gen_inputs.jobs(fmt, d, cap, a.count, a.seed)
        # rust_only jobs make inputs for phase-2 jobs, which the v0 side runs after the Rust side
        jp = os.path.join(d, fmt + '_jobs.txt')
        both = [j for j in jobs if not j.get('rust_only') and j.get('phase') != 2]
        with open(jp, 'w') as f:
            for j in both:
                f.write(json.dumps(j) + '\n')
        run_js(jp)
        with open(jp + '.rs', 'w') as f:
            for j in jobs:
                if j.get('rust_only'):
                    f.write(json.dumps(j) + '\n')
                elif j.get('phase') != 2:
                    f.write(json.dumps(dict(j, out=j['out'] + '.rs')) + '\n')
        run_rs(fmt, jp + '.rs')
        later = [j for j in jobs if j.get('phase') == 2]
        if later:
            with open(jp + '.2', 'w') as f:
                for j in later:
                    f.write(json.dumps(j) + '\n')
            run_js(jp + '.2')
            for j in later:
                with open(j['out'] + '.rs', 'w') as f:
                    f.write('SAME')
        total += compare(both + later, fmt)
    print('RESULT:', 'ALL IDENTICAL' if total == 0 else f'{total} DIFFERENCES', '(' + d + ')')
    if not a.keep and total == 0:
        shutil.rmtree(d, ignore_errors=True)
    sys.exit(1 if total else 0)


if __name__ == '__main__':
    main()
