# SPDX-License-Identifier: MIT OR Apache-2.0
import json, sys
D = sys.argv[1]
src = [bytes.fromhex(x).decode() for x in open(D + '/f.hex').read().split('\n') if x]
js = open(D + '/f_js.out').read().split('\n'); rs = open(D + '/f_rs.out').read().split('\n')
def norm(n):
    if isinstance(n, dict):
        d = {k: norm(v) for k, v in n.items()}
        if d.get('t') == 'name': d.setdefault('sheet', None)
        if d.get('t') == 'sref': d.pop('file', None)
        return d
    if isinstance(n, list): return [norm(x) for x in n]
    return n
bad = 0; errs = 0
for s, a, b in zip(src, js, rs):
    if a == 'ERR' or b == 'ERR':
        errs += a == 'ERR'
        if a != b:
            bad += 1
            if bad <= 6: print('ERROR MISMATCH', repr(s), '| js:', a[:80], '| rs:', b[:80])
        continue
    ja, ta = a.split('\t', 1); jb, tb = b.split('\t', 1)
    if norm(json.loads(ja)) != norm(json.loads(jb)) or ta != tb:
        bad += 1
        if bad <= 6: print('MISMATCH', repr(s), '\n  js', ta, ja[:200], '\n  rs', tb, jb[:200])
print('formulas', len(src), '| rejected by both:', errs, '| mismatches', bad)
