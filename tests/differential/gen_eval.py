# SPDX-License-Identifier: MIT OR Apache-2.0
import random, sys
random.seed(int(sys.argv[2]))
FNS = sys.argv[3].split(',')
CELLS = [f"{c}{r}" for c in "ABCDEF" for r in range(1, 13)] + ["Sheet2!A1", "Sheet2!B2", "G20", "Sheet2!A5"]
RANGES = ["A1:F1", "A1:A12", "A1:F12", "B2:C4", "A6:F6", "A7:C7", "A8:F8", "D1:D4", "A9:F9", "A12:F12", "A:A", "B:B", "1:1",
          "Sheet2!A1:A3", "Sheet2!A1:B3", "E1:F4", "A10:F11", "C3:C3", "A5:F5", "H1:H5"]
LITS = ["0", "1", "2", "-1", "3.7", "-2.5", "0.5", "100", "1E+20", "\"\"", "\"a\"", "\"apple\"", "\"10\"", "\" 5 \"", "\"TRUE\"",
        "TRUE", "FALSE", "#N/A", "#DIV/0!", "{1,2,3}", "{1;2;3}", "{1,\"a\";TRUE,#N/A}", "\">2\"", "\"<>apple\"", "\"a*\"",
        "\"?pple\"", "\"<=0.3\"", "\"=\"", "\"<>\"", "\"*e*\"", "\"~*\"", "\">=b\"", "\"#N/A\"", "\"50%\"", "0.25", "-0.9", "1999", "12", "36", "16", "\"MCMXC\"", "\"-xiv\"", "\"ff\"", "\"1A\"", "\"2024-02-29\"", "\"1/31/2024\"", "\"12:30 PM\"", "\"1111100\"", "\"0000011\"", "45000", "43890.75", "\"MD\"", "\"YD\"", "\"ym\"", "36526", "60", "\"15-Mar-2023 14:05\"", "2", "21", "{1,2;3,4}", "{2,0;1,3}", "0.05", "0.95", "{1,2,3,4,5}", "{2;4;5;4;5}", "A8:F8", "101", "109", "6", "\"Hello World\"", "\"a-b-c\"", "\"-\"", "\"  two  spaces \"", "\"ÀÉÎ ßtraße\"", "\"😀x😀\"", "\"0.00\"", "\"#,##0.00\"", "\"yyyy-mm-dd\"", "\"$#,##0;(0)\"", "\"0%\"", "\"h:mm AM/PM\"", "\"1.234,5\"", "\",\"", "\".\"", "{\"-\",\" \"}", "\"o\"", "\"L*o\"", "\"x?y\"", "\"a\"\"b\"", "-1", "65", "1.5E+3"]
OPS = ["+", "-", "*", "/", "^", "&", "=", "<>", "<", ">", "<=", ">="]
ARITY = {"SUM": (1, 3), "PRODUCT": (1, 3), "AVERAGE": (1, 3), "MIN": (1, 3), "MAX": (1, 3), "COUNT": (1, 3), "COUNTA": (1, 3),
         "COUNTBLANK": (1, 1), "ABS": (1, 1), "SIGN": (1, 1), "INT": (1, 1), "TRUNC": (1, 2), "ROUND": (2, 2), "ROUNDUP": (2, 2),
         "ROUNDDOWN": (2, 2), "MOD": (2, 2), "POWER": (2, 2), "SQRT": (1, 1), "PI": (0, 0), "SUMPRODUCT": (1, 3), "SUMIF": (2, 3),
         "COUNTIF": (2, 2), "AVERAGEIF": (2, 3), "SUMIFS": (3, 5), "AVERAGEIFS": (3, 5), "MAXIFS": (3, 5), "MINIFS": (3, 5),
         "COUNTIFS": (2, 4), "IF": (1, 3), "IFS": (2, 4), "IFERROR": (2, 2), "IFNA": (2, 2), "AND": (1, 3), "OR": (1, 3), "XOR": (1, 3),
         "NOT": (1, 1), "TRUE": (0, 0), "FALSE": (0, 0), "SWITCH": (3, 6), "CHOOSE": (2, 4), "ISBLANK": (1, 1), "ISNUMBER": (1, 1),
         "ISTEXT": (1, 1), "ISNONTEXT": (1, 1), "ISLOGICAL": (1, 1), "ISERROR": (1, 1), "ISERR": (1, 1), "ISNA": (1, 1), "ISEVEN": (1, 1),
         "ISODD": (1, 1), "ISREF": (1, 1), "NA": (0, 0), "ERROR.TYPE": (1, 1), "TYPE": (1, 1), "N": (1, 1), "ROW": (0, 1),
         "COLUMN": (0, 1), "ROWS": (1, 1), "COLUMNS": (1, 1), "INDEX": (2, 3), "MATCH": (2, 3), "VLOOKUP": (3, 4), "HLOOKUP": (3, 4),
         "SUMSQ": (1, 3), "SUMX2MY2": (2, 2), "SUMX2PY2": (2, 2), "SUMXMY2": (2, 2), "QUOTIENT": (2, 2), "GCD": (1, 3), "LCM": (1, 3), "FACT": (1, 1), "FACTDOUBLE": (1, 1), "COMBIN": (2, 2), "COMBINA": (2, 2), "PERMUT": (2, 2), "PERMUTATIONA": (2, 2), "MULTINOMIAL": (1, 3), "EXP": (1, 1), "LN": (1, 1), "LOG10": (1, 1), "LOG": (1, 2), "CEILING": (2, 2), "FLOOR": (2, 2), "CEILING.PRECISE": (1, 2), "ISO.CEILING": (1, 2), "FLOOR.PRECISE": (1, 2), "CEILING.MATH": (1, 3), "FLOOR.MATH": (1, 3), "MROUND": (2, 2), "EVEN": (1, 1), "ODD": (1, 1), "SIN": (1, 1), "COS": (1, 1), "TAN": (1, 1), "COT": (1, 1), "CSC": (1, 1), "SEC": (1, 1), "ASIN": (1, 1), "ACOS": (1, 1), "ATAN": (1, 1), "ATAN2": (2, 2), "ACOT": (1, 1), "SINH": (1, 1), "COSH": (1, 1), "TANH": (1, 1), "COTH": (1, 1), "CSCH": (1, 1), "SECH": (1, 1), "ASINH": (1, 1), "ACOSH": (1, 1), "ATANH": (1, 1), "ACOTH": (1, 1), "DEGREES": (1, 1), "RADIANS": (1, 1), "SQRTPI": (1, 1), "ROMAN": (1, 2), "ARABIC": (1, 1), "BASE": (2, 3), "DECIMAL": (2, 2), "SERIESSUM": (4, 4), "MDETERM": (1, 1), "MINVERSE": (1, 1), "MMULT": (2, 2), "MUNIT": (1, 1),
         "MEDIAN": (1, 3), "MODE.SNGL": (1, 3), "MODE": (1, 3), "MODE.MULT": (1, 3), "AVERAGEA": (1, 3), "MAXA": (1, 3), "MINA": (1, 3), "STDEV.S": (1, 3), "STDEV.P": (1, 3), "VAR.S": (1, 3), "VAR.P": (1, 3), "STDEV": (1, 3), "STDEVP": (1, 3), "VAR": (1, 3), "VARP": (1, 3), "STDEVA": (1, 3), "STDEVPA": (1, 3), "VARA": (1, 3), "VARPA": (1, 3), "DEVSQ": (1, 3), "AVEDEV": (1, 3), "GEOMEAN": (1, 3), "HARMEAN": (1, 3), "KURT": (1, 3), "SKEW": (1, 3), "SKEW.P": (1, 3), "STANDARDIZE": (3, 3), "TRIMMEAN": (2, 2), "LARGE": (2, 2), "SMALL": (2, 2), "PERCENTILE.INC": (2, 2), "PERCENTILE.EXC": (2, 2), "QUARTILE.INC": (2, 2), "QUARTILE.EXC": (2, 2), "PERCENTILE": (2, 2), "QUARTILE": (2, 2), "RANK.EQ": (2, 3), "RANK": (2, 3), "RANK.AVG": (2, 3), "PERCENTRANK.INC": (2, 3), "PERCENTRANK.EXC": (2, 3), "PERCENTRANK": (2, 3), "FREQUENCY": (2, 2), "PROB": (3, 4), "CORREL": (2, 2), "PEARSON": (2, 2), "RSQ": (2, 2), "COVARIANCE.P": (2, 2), "COVAR": (2, 2), "COVARIANCE.S": (2, 2), "SLOPE": (2, 2), "INTERCEPT": (2, 2), "STEYX": (2, 2), "FORECAST.LINEAR": (3, 3), "FORECAST": (3, 3), "LINEST": (1, 4), "LOGEST": (1, 4), "TREND": (1, 4), "GROWTH": (1, 4), "NORM.DIST": (4, 4), "NORMDIST": (4, 4), "NORM.INV": (3, 3), "NORMINV": (3, 3), "NORM.S.DIST": (2, 2), "NORMSDIST": (1, 1), "NORM.S.INV": (1, 1), "NORMSINV": (1, 1), "PHI": (1, 1), "GAUSS": (1, 1), "FISHER": (1, 1), "FISHERINV": (1, 1), "LOGNORM.DIST": (4, 4), "LOGNORMDIST": (3, 3), "LOGNORM.INV": (3, 3), "LOGINV": (3, 3), "BINOM.DIST": (4, 4), "BINOMDIST": (4, 4), "BINOM.DIST.RANGE": (3, 4), "BINOM.INV": (3, 3), "CRITBINOM": (3, 3), "NEGBINOM.DIST": (4, 4), "NEGBINOMDIST": (3, 3), "HYPGEOM.DIST": (5, 5), "HYPGEOMDIST": (4, 4), "POISSON.DIST": (3, 3), "POISSON": (3, 3), "EXPON.DIST": (3, 3), "EXPONDIST": (3, 3), "WEIBULL.DIST": (4, 4), "WEIBULL": (4, 4), "GAMMA": (1, 1), "GAMMALN": (1, 1), "GAMMALN.PRECISE": (1, 1), "GAMMA.DIST": (4, 4), "GAMMADIST": (4, 4), "GAMMA.INV": (3, 3), "GAMMAINV": (3, 3), "CHISQ.DIST": (3, 3), "CHISQ.DIST.RT": (2, 2), "CHIDIST": (2, 2), "CHISQ.INV": (2, 2), "CHISQ.INV.RT": (2, 2), "CHIINV": (2, 2), "CHISQ.TEST": (2, 2), "CHITEST": (2, 2), "T.DIST": (3, 3), "T.DIST.2T": (2, 2), "T.DIST.RT": (2, 2), "TDIST": (3, 3), "T.INV": (2, 2), "T.INV.2T": (2, 2), "TINV": (2, 2), "T.TEST": (4, 4), "TTEST": (4, 4), "F.DIST": (4, 4), "F.DIST.RT": (3, 3), "FDIST": (3, 3), "F.INV": (3, 3), "F.INV.RT": (3, 3), "FINV": (3, 3), "F.TEST": (2, 2), "FTEST": (2, 2), "BETA.DIST": (4, 6), "BETADIST": (3, 5), "BETA.INV": (3, 5), "BETAINV": (3, 5), "CONFIDENCE.NORM": (3, 3), "CONFIDENCE": (3, 3), "CONFIDENCE.T": (3, 3), "Z.TEST": (2, 3), "ZTEST": (2, 3), "SUBTOTAL": (2, 4), "AGGREGATE": (3, 5),
         "CONCATENATE": (1, 4), "CONCAT": (1, 3), "TEXTJOIN": (3, 5), "LEFT": (1, 2), "LEFTB": (1, 2), "RIGHT": (1, 2), "RIGHTB": (1, 2), "MID": (3, 3), "MIDB": (3, 3), "LEN": (1, 1), "LENB": (1, 1), "UPPER": (1, 1), "LOWER": (1, 1), "PROPER": (1, 1), "TRIM": (1, 1), "CLEAN": (1, 1), "SUBSTITUTE": (3, 4), "REPLACE": (4, 4), "REPLACEB": (4, 4), "REPT": (2, 2), "FIND": (2, 3), "FINDB": (2, 3), "SEARCH": (2, 3), "SEARCHB": (2, 3), "EXACT": (2, 2), "TEXT": (2, 2), "VALUE": (1, 1), "NUMBERVALUE": (1, 3), "FIXED": (1, 3), "DOLLAR": (1, 2), "CHAR": (1, 1), "CODE": (1, 1), "UNICHAR": (1, 1), "UNICODE": (1, 1), "T": (1, 1), "TEXTBEFORE": (2, 6), "TEXTAFTER": (2, 6), "TEXTSPLIT": (2, 6), "VALUETOTEXT": (1, 2), "ARRAYTOTEXT": (1, 2), "ENCODEURL": (1, 1), "HYPERLINK": (1, 2),
         "DATE": (3, 3), "TIME": (3, 3), "YEAR": (1, 1), "MONTH": (1, 1), "DAY": (1, 1), "HOUR": (1, 1), "MINUTE": (1, 1), "SECOND": (1, 1), "WEEKDAY": (1, 2), "WEEKNUM": (1, 2), "ISOWEEKNUM": (1, 1), "DATEVALUE": (1, 1), "TIMEVALUE": (1, 1), "EDATE": (2, 2), "EOMONTH": (2, 2), "DAYS": (2, 2), "DAYS360": (2, 3), "DATEDIF": (3, 3), "YEARFRAC": (2, 3), "NETWORKDAYS": (2, 3), "NETWORKDAYS.INTL": (2, 4), "WORKDAY": (2, 3), "WORKDAY.INTL": (2, 4)}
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
