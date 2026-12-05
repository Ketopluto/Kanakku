# SPDX-License-Identifier: MIT OR Apache-2.0
import random, sys
random.seed(int(sys.argv[2]))
FNS = sys.argv[3].split(',')
CELLS = [f"{c}{r}" for c in "ABCDEF" for r in range(1, 13)] + ["Sheet2!A1", "Sheet2!B2", "G20", "Sheet2!A5"]
RANGES = ["A1:F1", "A1:A12", "A1:F12", "B2:C4", "A6:F6", "A7:C7", "A8:F8", "D1:D4", "A9:F9", "A12:F12", "A:A", "B:B", "1:1",
          "Sheet2!A1:A3", "Sheet2!A1:B3", "E1:F4", "A10:F11", "C3:C3", "A5:F5", "H1:H5"]
LITS = ["0", "1", "2", "-1", "3.7", "-2.5", "0.5", "100", "1E+20", "\"\"", "\"a\"", "\"apple\"", "\"10\"", "\" 5 \"", "\"TRUE\"",
        "TRUE", "FALSE", "#N/A", "#DIV/0!", "{1,2,3}", "{1;2;3}", "{1,\"a\";TRUE,#N/A}", "\">2\"", "\"<>apple\"", "\"a*\"",
        "\"?pple\"", "\"<=0.3\"", "\"=\"", "\"<>\"", "\"*e*\"", "\"~*\"", "\">=b\"", "\"#N/A\"", "\"50%\""]
OPS = ["+", "-", "*", "/", "^", "&", "=", "<>", "<", ">", "<=", ">="]
ARITY = {"SUM": (1, 3), "PRODUCT": (1, 3), "AVERAGE": (1, 3), "MIN": (1, 3), "MAX": (1, 3), "COUNT": (1, 3), "COUNTA": (1, 3),
         "COUNTBLANK": (1, 1), "ABS": (1, 1), "SIGN": (1, 1), "INT": (1, 1), "TRUNC": (1, 2), "ROUND": (2, 2), "ROUNDUP": (2, 2),
         "ROUNDDOWN": (2, 2), "MOD": (2, 2), "POWER": (2, 2), "SQRT": (1, 1), "PI": (0, 0), "SUMPRODUCT": (1, 3), "SUMIF": (2, 3),
         "COUNTIF": (2, 2), "AVERAGEIF": (2, 3), "SUMIFS": (3, 5), "AVERAGEIFS": (3, 5), "MAXIFS": (3, 5), "MINIFS": (3, 5),
         "COUNTIFS": (2, 4), "IF": (1, 3), "IFS": (2, 4), "IFERROR": (2, 2), "IFNA": (2, 2), "AND": (1, 3), "OR": (1, 3), "XOR": (1, 3),
         "NOT": (1, 1), "TRUE": (0, 0), "FALSE": (0, 0), "SWITCH": (3, 6), "CHOOSE": (2, 4), "ISBLANK": (1, 1), "ISNUMBER": (1, 1),
         "ISTEXT": (1, 1), "ISNONTEXT": (1, 1), "ISLOGICAL": (1, 1), "ISERROR": (1, 1), "ISERR": (1, 1), "ISNA": (1, 1), "ISEVEN": (1, 1),
         "ISODD": (1, 1), "ISREF": (1, 1), "NA": (0, 0), "ERROR.TYPE": (1, 1), "TYPE": (1, 1), "N": (1, 1), "ROW": (0, 1),
         "COLUMN": (0, 1), "ROWS": (1, 1), "COLUMNS": (1, 1), "INDEX": (2, 3), "MATCH": (2, 3), "VLOOKUP": (3, 4), "HLOOKUP": (3, 4)}
def arg(d):
    r = random.random()
    if r < 0.3: return random.choice(CELLS)
    if r < 0.5: return random.choice(RANGES)
    if r < 0.75 or d <= 0: return random.choice(LITS)
    return expr(d - 1)
def call(d):
    f = random.choice(FNS)
    lo, hi = ARITY.get(f, (1, 3))
    n = random.randint(lo, hi + (1 if random.random() < 0.05 else 0))
    if f == "LET": return "LET(x," + arg(d) + ",y,x*2," + random.choice(["x+y", "x&y", "SUM(x,y)", "IF(x,y,0)"]) + ")"
    args = [arg(d) if random.random() > 0.05 else "" for _ in range(n)]
    return f + "(" + ",".join(args) + ")"
def expr(d):
    r = random.random()
    if d <= 0 or r < 0.2: return arg(0)
    if r < 0.7: return call(d - 1)
    if r < 0.8: return "-" + expr(d - 1)
    if r < 0.85: return "(" + expr(d - 1) + ")%"
    return expr(d - 1) + random.choice(OPS) + expr(d - 1)
print("\n".join(("=" + expr(random.randint(1, 3))).encode().hex() for _ in range(int(sys.argv[1]))))
