#!/usr/bin/env python3
# SPDX-License-Identifier: MIT OR Apache-2.0
"""Random formulas and sheet changes for run_adjust.sh: references of every kind (cells, ranges, whole rows
and columns, absolute parts, other sheets in any case, the sheet's last rows and columns, #REF!, qualified
names) and changes (rows or columns inserted or deleted, blocks moved, sheets renamed or deleted).
Usage: gen_adjust.py <count> <seed>  (one JSON object per line)"""
import json, random, sys

N, SEED = int(sys.argv[1]), int(sys.argv[2])
rnd = random.Random(SEED)
MAXR, MAXC = 1048576, 16384
SHEETS = ["Sheet1", "sheet1", "SHEET1", "Sheet2", "'My Sheet'", "'my sheet'"]


def colname(c):
    s = ""
    c += 1
    while c:
        c, m = divmod(c - 1, 26)
        s = chr(65 + m) + s
    return s


def idx(maxv):
    k = rnd.random()
    if k < .6: return rnd.randrange(12)
    if k < .8: return rnd.randrange(40)
    return maxv - 1 - rnd.randrange(6)


def d(): return "$" if rnd.random() < .25 else ""


def ref():
    sh = rnd.choice(SHEETS) + "!" if rnd.random() < .35 else ""
    k = rnd.random()
    if k < .35: return f"{sh}{d()}{colname(idx(MAXC))}{d()}{idx(MAXR) + 1}"
    if k < .7:
        return f"{sh}{d()}{colname(idx(MAXC))}{d()}{idx(MAXR) + 1}:{d()}{colname(idx(MAXC))}{d()}{idx(MAXR) + 1}"
    if k < .8: return f"{sh}{d()}{colname(idx(MAXC))}:{d()}{colname(idx(MAXC))}"
    if k < .9: return f"{sh}{d()}{idx(MAXR) + 1}:{d()}{idx(MAXR) + 1}"
    if k < .95: return rnd.choice(["#REF!", "Sheet1!#REF!", "Sheet2!#REF!"])
    return rnd.choice(["Rate", "Sheet1!Rate", "'My Sheet'!Rate", "sheet2!Local"])


def formula(dep=0):
    k = rnd.random()
    if dep > 2 or k < .4: return ref()
    if k < .7: return f"SUM({formula(dep + 1)},{formula(dep + 1)})"
    if k < .85: return f"{formula(dep + 1)}+{formula(dep + 1)}"
    return f"IF({formula(dep + 1)}>1,{formula(dep + 1)},{rnd.randint(0, 9)})"


def target(): return rnd.choice(["Sheet1", "sheet1", "Sheet2", "My Sheet"])


out = []
for _ in range(N):
    f = formula()
    host = rnd.choice(["Sheet1", "Sheet2", "My Sheet"])
    k = rnd.random()
    if k < .6:
        axis = rnd.choice(["row", "col"])
        mx = MAXR if axis == "row" else MAXC
        at = idx(mx)
        count = rnd.choice([1, 2, 3, 5, -1, -2, -3, -5, 1000, -1000])
        if count < 0: count = max(count, -(mx - at))
        op = {"op": "structure", "sheet": target(), "host": host, "axis": axis, "at": at, "count": count}
    elif k < .8:
        r1, c1 = rnd.randrange(20), rnd.randrange(20)
        r2, c2 = r1 + rnd.randrange(6), c1 + rnd.randrange(6)
        if rnd.random() < .2: r2 = MAXR - 1
        op = {"op": "move", "sheet": target(), "host": host, "rect": [r1, c1, r2, c2], "dr": rnd.randint(-3, 5),
              "dc": rnd.randint(-3, 5), "to": rnd.choice([None, None, "Sheet2", "Sheet1", "Other"])}
    elif k < .9:
        op = {"op": "rename", "old": target(), "new": rnd.choice(["New", "My Sheet", "x y"])}
    else:
        op = {"op": "delete", "name": target()}
    op["f"] = f
    out.append(json.dumps(op))
print("\n".join(out))
