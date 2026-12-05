# SPDX-License-Identifier: MIT OR Apache-2.0
import random, sys
random.seed(int(sys.argv[2]))
FN = ['SUM', 'IF', 'VLOOKUP', 'xlookup', '_xlfn.XLOOKUP', 'LEN', 'MID', 'TEXT', 'AND', 'NOW', 'INDEX', 'LET', 'log10', 'Sum ']
REFS = ['A1', '$A$1', 'B$2', '$C3', 'A1:B2', '$A$1:B$9', 'B9:A1', 'A:C', '$A:B', '1:3', '$2:$5', 'XFD1048576', 'XFE1', 'AB12', 'A0',
        "Sheet1!A1", "'My Sheet'!B2:C3", "'it''s'!A1", 'Sheet2!A:A', 'Sheet1!#REF!', 'A1#', 'B2#', 'Table1[Price]', 'T[@Qty]', 'T[@[Unit Price]]',
        'T[[#This Row],[Price]]', 'T[[#Headers],[A]:[B]]', '[@x]', 'T[#All]', 'T[]', 'myName', 'my.name', '_x', 'Données!A1', 'TRUE', 'false']
ATOMS = ['1', '2.5', '.5', '1.', '1e3', '1E-12', '0', '123456789012345678', '"a"', '"say ""hi"""', '""', '#N/A', '#div/0!', '#REF!', '#NAME?', 'TRUE', 'FALSE',
         '{1,2;3,4}', '{-1,"x";TRUE,#N/A}', '{1,2;3}']
OPS = ['+', '-', '*', '/', '^', '&', '=', '<>', '<', '>', '<=', '>=', ':', ' ']
def expr(d):
    r = random.random()
    if d <= 0 or r < 0.3: return random.choice(ATOMS + REFS)
    if r < 0.45: return random.choice(['-', '+', '--']) + expr(d - 1)
    if r < 0.5: return expr(d - 1) + '%'
    if r < 0.6: return '(' + expr(d - 1) + ')'
    if r < 0.75:
        n = random.randint(0, 4)
        args = [random.choice([expr(d - 1), '', expr(d - 1)]) for _ in range(n)]
        return random.choice(FN) + '(' + random.choice([',', ', ', ' ,']).join(args) + ')'
    return expr(d - 1) + random.choice(OPS) + expr(d - 1)
out = []
for _ in range(int(sys.argv[1])):
    s = random.choice(['=', '', '= ']) + expr(random.randint(0, 5))
    if random.random() < 0.05: s = s[:random.randint(0, len(s))]   # truncated: errors
    if random.random() < 0.03: s += random.choice([')', '(', '[', '!', '@', '\\', '"'])
    out.append((s or '=').encode('utf-8').hex())
print('\n'.join(out))
