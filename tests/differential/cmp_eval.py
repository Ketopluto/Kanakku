# SPDX-License-Identifier: MIT OR Apache-2.0
import sys, collections
D = sys.argv[1]
src = [bytes.fromhex(x).decode() for x in open(D + '/e.hex').read().split('\n') if x]
js = open(D + '/e_js.out').read().split('\n'); rs = open(D + '/e_rs.out').read().split('\n')
bad = []; kinds = collections.Counter()
import re
nan = lambda x: re.sub(r'N[7f]ff[0-9a-f]{13}', 'NaN', x)
for s, a, b in zip(src, js, rs):
    kinds[a[:1]] += 1
    if nan(a) != nan(b): bad.append((s, a, b))
print('formulas', len(src), '| result kinds', dict(kinds), '| mismatches', len(bad))
for s, a, b in bad[:int(sys.argv[2]) if len(sys.argv) > 2 else 8]: print('  ', s, '\n     js', a[:150], '\n     rs', b[:150])
