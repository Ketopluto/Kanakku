# SPDX-License-Identifier: MIT OR Apache-2.0
import random, sys
random.seed(5)
vals = ['1', '-0', '0.5', '1.', '007', '123456789012345', '1234567890123456789', '1e5', '-2.5E-3', '$1,234.50', '(12)', '-$5', '12.5%',
        '1,234', '1 1/2', '12:30', '6:00 PM', '25:00', '2024-02-29', '2023-02-29', '2/20/24', '20-Feb-2024', 'Feb 20, 2024', '3/4',
        'Sept-24', '2/20/2024 6:00 PM', 'TRUE', 'false', '#N/A', '#div/0!', "'0042", '=A1+1', '=', ' padded ', ' TRUE', 'TRUE ',
        'tru', 'abc', 'STOP & SHOP', 'Épée', '日本語', 'x9', '', '   ', '"q,1"', '"a""b"', '"line\nbreak"', '"cr\r\nlf"', '"x"junk',
        '7 " inch', '""', '"  5 "', '"2024-01-01"', '"TRUE"', 'mixed"quote']
out = ['name,num,"q,h",date,flag,misc\r\n']
for i in range(200000):
    n = random.choice([6, 6, 6, 6, 3, 7, 1])
    row = ','.join(random.choice(vals) for _ in range(n))
    out.append(row + random.choice(['\r\n', '\r\n', '\n', '\r']))
    if i % 9973 == 0:
        out.append('\n')
sys.stdout.write(''.join(out))
