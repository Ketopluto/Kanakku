#!/usr/bin/env python3
# SPDX-License-Identifier: MIT OR Apache-2.0
"""Adds a function group to the differential generator: arities into gen_eval.py ARITY, extra literals into
LITS, and the names to fns_<group>.txt. Usage: add_fns.py <group> '<json {name: [min, max]}>' '<json [literal]>'"""
import json, sys
import os; os.chdir(os.path.dirname(os.path.abspath(__file__)))
group, ar, extra = sys.argv[1], json.loads(sys.argv[2]), json.loads(sys.argv[3])
p = 'gen_eval.py'
s = open(p).read()
i = s.index('ARITY = {'); j = s.index('}', i)
new = [f'"{k}": ({a}, {b})' for k, (a, b) in ar.items() if f'"{k}":' not in s[i:j]]
if new:
    s = s[:j] + ',\n         ' + ', '.join(new) + s[j:]
anchor = '"\\"1A\\"", '
lits = [json.dumps(x) for x in extra if json.dumps(x) not in s]
if lits:
    s = s.replace(anchor, anchor + ', '.join(lits) + ', ', 1)
open(p, 'w').write(s)
open(f'fns_{group}.txt', 'w').write(','.join(ar) + '\n')
