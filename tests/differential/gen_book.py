#!/usr/bin/env python3
# SPDX-License-Identifier: MIT OR Apache-2.0
"""Random edit sequences for the workbook differential test (run_book.sh): typed constants, formulas over
cells, ranges, other sheets, spills (A1#), names, volatile INDIRECT/OFFSET, SUBTOTAL over hidden and filtered
rows; number formats set before typing ('@' keeps text, an implied format applies only without one), merges
(they block spills), row and column styles, style patches, clearing, Ctrl+Enter fills, fill series, copy and paste, sort, remove duplicates, text to
columns, replace, sheets renamed, deleted and moved, notes, borders, clipboard text, conditional formats, data validation, rows, columns and cells inserted
and deleted, and several edits in one
transaction.

Even seeds build no circular references: a formula refers only to rows above it on its sheet (Sheet1 may
also read Sheet2, never the reverse; names read Sheet2's first rows and only Sheet1 uses them), so every value
must match. Seeds 3 mod 4 refer anywhere, so circular chains appear and mostly stay; inside one, which cell
reads the unfinished 0 depends on the order a function reads its range, which isn't part of the contract.
Seeds 1 mod 4 are acyclic but one formula in 25 refers anywhere, so chains come and go and the steps between
them are compared exactly.
With a third argument `tables`, a quarter of the steps work on Excel tables and filters instead: tables
created over typed headers, typing in and around them (auto-expansion, calculated columns, header and totals
cells), structured references, resizing, header and totals rows, table rows and columns inserted and
deleted, renaming, converting, removing, sorting, removing duplicates, table filters and the AutoFilter.
Structured references read the same row's columns ([@Qty]) or whole columns from below the tables, so even
seeds stay acyclic as long as tables keep to the top rows; the comparison treats them like the others.
Usage: gen_book.py <steps> <seed> [tables]  (JSON list on stdout)"""
import json, random, sys

N, SEED = int(sys.argv[1]), int(sys.argv[2])
TABLES = len(sys.argv) > 3 and sys.argv[3] == "tables"
rnd = random.Random(SEED)
ROWS, COLS = 14, 8
ACYCLIC = SEED % 4 != 3
RARE_FREE = SEED % 4 == 1   # the odd formula refers anywhere
LIM = {"rows": ROWS, "sheet2": True, "names": True}   # rows a formula may read, other sheet, names


def row(): return rnd.randrange(LIM["rows"])


def col(c): return "ABCDEFGH"[c]
def cell(): return f"{col(rnd.randrange(COLS))}{row() + 1}"
def absc(rows=ROWS): return f"${col(rnd.randrange(COLS))}${rnd.randrange(rows) + 1}"


def rng():
    c1, c2 = sorted([rnd.randrange(COLS), rnd.randrange(COLS)])
    r1, r2 = sorted([row(), row()])
    return f"{col(c1)}{r1 + 1}:{col(c2)}{r2 + 1}"


def colrng():
    c = col(rnd.randrange(COLS))
    r1, r2 = sorted([row(), row()])
    return f"{c}{r1 + 1}:{c}{r2 + 1}"


def sh():
    if ACYCLIC:
        # Sheet2 is read whole by Sheet1 formulas (its own formulas read only rows above them)
        return ""
    return rnd.choice(["", "", "", "Sheet2!", "'Sheet2'!", "Sheet1!"])


def rng_any():
    c1, c2 = sorted([rnd.randrange(COLS), rnd.randrange(COLS)])
    r1, r2 = sorted([rnd.randrange(ROWS), rnd.randrange(ROWS)])
    return f"{col(c1)}{r1 + 1}:{col(c2)}{r2 + 1}"


def sheet2_cell(): return f"Sheet2!{col(rnd.randrange(COLS))}{rnd.randrange(ROWS) + 1}"


CONSTS = ["1", "2", "3", "-4", "2.5", "0", "10", "100", "1e3", "5%", "1/2/2026", "12:30", "TRUE", "FALSE", "abc", "Abc", "x",
          "", "", "'12", "#N/A", "#DIV/0!", " 3 ", "$1,234.50", "1,000", "=", "-0", "(5)",
          # what fill series continue
          "Jan", "MARCH", "may", "Mon", "friday", "Q2", "q4", "Item 1", "Item 3", "item 09", "x10", "2/29/2024",
          "1/31/2024", "3/31/2024"]


def expr(d=0):
    k = rnd.randrange(40 if d < 2 else 12)
    if k < 4: return cell()
    if k < 6: return sheet2_cell() if ACYCLIC and LIM["sheet2"] else (cell() if ACYCLIC else sh() + cell())
    if k < 8: return str(rnd.choice([1, 2, 3, 0.5, -1, 10]))
    if k < 9: return rnd.choice(['"a"', '"b"', '""', "TRUE"])
    if k < 10:
        if not LIM["names"]: return cell()
        return "Rate" if rnd.random() < .5 else "Local"
    if k < 12: return f"{cell()}#"
    if k == 12: return f"SUM({sh()}{rng()})"
    if k == 13: return f"AVERAGE({rng()})"
    if k == 14: return f"IF({expr(d + 1)}>{expr(d + 1)},{expr(d + 1)},{expr(d + 1)})"
    if k == 15: return f"({expr(d + 1)}{rnd.choice('+-*/&^')}{expr(d + 1)})"
    if k == 16: return f"COUNTA({rng()})"
    if k == 17: return f"SEQUENCE({rnd.randint(1, 4)},{rnd.randint(1, 3)})"
    if k == 18: return f"SORT({colrng()})"
    if k == 19: return f"UNIQUE({colrng()})"
    if k == 20: return f"FILTER({colrng()},{colrng()}>{rnd.randint(0, 5)})"
    if k == 21: return f"TRANSPOSE({rng()})"
    if k == 22:
        # INDIRECT's text doesn't move when rows are inserted or deleted: acyclic seeds point it at Sheet2
        if ACYCLIC: return f'INDIRECT("{sheet2_cell()}")' if LIM["sheet2"] else cell()
        return f'INDIRECT("{cell()}")'
    if k == 23:
        if ACYCLIC:
            # nor do OFFSET's row offsets: stay on the base row, which is above the formula
            return f"OFFSET({cell()},0,{rnd.randint(0, 2)},1,{rnd.randint(1, 2)})"
        return f"OFFSET({cell()},{rnd.randint(0, 2)},{rnd.randint(0, 2)},{rnd.randint(1, 3)},{rnd.randint(1, 2)})"
    if k == 24: return f"SUBTOTAL({rnd.choice([9, 109, 3, 103])},{colrng()})"
    if k == 25: return f"VLOOKUP({expr(d + 1)},{rng()},{rnd.randint(1, 2)},FALSE)"
    if k == 26: return f"INDEX({rng()},{rnd.randint(1, 3)},{rnd.randint(1, 2)})"
    if k == 27: return f"MATCH({expr(d + 1)},{colrng()},0)"
    if k == 28: return f"LET(x,{expr(d + 1)},x*2)"
    if k == 29: return f'CELL("address",{cell()})'
    if k == 30: return rnd.choice(["ROW()", "COLUMN()", f"ROWS({rng()})"])
    if k == 31: return f'TEXT({expr(d + 1)},"0.00")'
    if k == 32: return f"SUMPRODUCT({colrng()},{colrng()})"
    if k == 33: return f'COUNTIF({rng()},">1")'
    if k == 34: return f"ISFORMULA({cell()})"
    if k == 35: return f"MAX(Sheet2!{rng_any()})" if ACYCLIC and LIM["sheet2"] else f"MAX({sh()}{rng()})"
    if k == 36: return f"SUM({cell()}:{cell()})"
    if k == 37: return f"XLOOKUP({expr(d + 1)},{colrng()},{colrng()})"
    if k == 38:
        if ACYCLIC: return f"SUM({sheet2_cell()}:{col(rnd.randrange(COLS))}{rnd.randrange(ROWS) + 1})" if LIM["sheet2"] else cell()
        return f"SUM({col(rnd.randrange(COLS))}:{col(rnd.randrange(COLS))})"
    return f'CELL("format",{cell()})' if rnd.random() < .5 else f"N({cell()})"


def cell_edit(s):
    """A typed constant or formula for some cell of sheet s (None: nothing this time)."""
    global ACYCLIC
    if rnd.random() < .6:
        return {"op": "set", "s": s, "r": rnd.randrange(ROWS), "c": rnd.randrange(COLS), "t": rnd.choice(CONSTS)}
    r = rnd.randrange(ROWS)
    if RARE_FREE and rnd.random() < .04:
        ACYCLIC = False
        out = {"op": "set", "s": s, "r": r, "c": rnd.randrange(COLS), "t": "=" + expr()}
        ACYCLIC = True
        return out
    if ACYCLIC:
        if r == 0:
            return None
        LIM.update(rows=r, sheet2=(s == 0), names=(s == 0))
    out = {"op": "set", "s": s, "r": r, "c": rnd.randrange(COLS), "t": "=" + expr()}
    LIM.update(rows=ROWS, sheet2=True, names=True)
    return out


def small_rect():
    r, c = rnd.randrange(ROWS), rnd.randrange(COLS)
    return [r, c, min(ROWS - 1, r + rnd.randint(0, 2)), min(COLS - 1, c + rnd.randint(0, 2))]


HEADS = ["Qty", "Price", "Name", "Total", "Qty", "Date", "Region", "Amt"]
TNAMES = ["Table1", "Table2", "Sales", "T_x"]


def table_formula():
    h, h2 = rnd.choice(HEADS), rnd.choice(HEADS)
    t = rnd.choice(TNAMES + [""])
    return rnd.choice([f"=[@{h}]*2", f"=[@{h}]+[@{h2}]", f"={t}[[#This Row],[{h}]]&\"x\"", f"=[@{h}]", f"=ROW()+[@[{h}]]",
                       f"=IFERROR([@{h}]/2,0)", f'=TEXT([@{h}],"0.0")', "=1+1", f"=[@{h}]>2"])


def table_step():
    s = 0 if rnd.random() < .85 else 1
    k = rnd.random()
    t = rnd.randrange(2)
    if k < .12:
        r, c = rnd.randrange(7), rnd.randrange(COLS - 1)
        h, w = rnd.randint(1, 4), rnd.randint(1, 4)
        rect = [r, c, min(9, r + h), min(COLS - 1, c + w - 1)]
        heads = [{"op": "set", "s": s, "r": r, "c": cc, "t": rnd.choice(HEADS + ["", "5", "a\nb"])} for cc in range(rect[1], rect[3] + 1)]
        out = [{"op": "multi", "sets": heads}] if rnd.random() < .8 else []
        fresh = rnd.random() < .5
        if fresh:
            # an empty body, then a formula typed in it fills its column (a calculated column)
            out.insert(0, {"op": "clear", "s": s, "rect": [rect[0] + 1, rect[1], rect[2], rect[3]], "what": "contents"})
        out.append({"op": "tcreate", "s": s, "rect": rect, "headers": True if fresh else rnd.random() < .8,
                    "name": rnd.choice([None, None, None, "Sales", "T_x", "Bad Name", "A1", "Table1"]),
                    "style": rnd.choice([None, None, "TableStyleLight9", "TableStyleDark2", "TableStyleMedium7", "None"])})
        if fresh and rect[2] > rect[0]:
            for cc in range(rect[1], rect[3] + 1):
                if rnd.random() < .6:
                    out.append({"op": "tset", "s": s, "r": rect[0] + 1, "c": cc, "t": rnd.choice(CONSTS[:12])})
            out.append({"op": "tset", "s": s, "r": rnd.randint(rect[0] + 1, rect[2]), "c": rnd.randint(rect[1], rect[3]), "t": table_formula()})
        return out
    if k < .40:
        # typing in or right below / beside a table
        r, c = rnd.randrange(11), rnd.randrange(COLS)
        text = table_formula() if rnd.random() < .45 else rnd.choice(CONSTS + HEADS)
        return [{"op": "tset", "s": s, "r": r, "c": c, "t": text}]
    if k < .46:
        # whole columns read from below the tables
        h = rnd.choice(HEADS)
        f = rnd.choice([f"=SUM({rnd.choice(TNAMES)}[{h}])", f"=COUNTA({rnd.choice(TNAMES)}[#All])", f"=SUM({rnd.choice(TNAMES)})",
                        f"=ROWS({rnd.choice(TNAMES)}[[#Headers],[{h}]])", f"=SUBTOTAL(109,{rnd.choice(TNAMES)}[{h}])",
                        f"=COUNT({rnd.choice(TNAMES)}[[{h}]:[{rnd.choice(HEADS)}]])", f"={rnd.choice(TNAMES)}[[#Totals],[{h}]]"])
        return [{"op": "set", "s": s, "r": rnd.randint(12, ROWS - 1), "c": rnd.randrange(COLS), "t": f}]
    if k < .50:
        r, c = rnd.randrange(7), rnd.randrange(COLS - 1)
        return [{"op": "tresize", "s": s, "t": t, "rect": [r, c, min(10, r + rnd.randint(1, 5)), min(COLS - 1, c + rnd.randint(0, 4))]}]
    if k < .56:
        return [{"op": "ttotals", "s": s, "t": t, "on": rnd.random() < .7}]
    if k < .59:
        return [{"op": "theader", "s": s, "t": t, "on": rnd.random() < .5}]
    if k < .63:
        return [{"op": "ttotalfn", "s": s, "t": t, "i": rnd.randrange(4), "fn": rnd.choice(["sum", "average", "count", "countNums", "max", "min", "stdDev", "var", "none"])}]
    if k < .66:
        key = rnd.choice(["showBandedRows", "showBandedColumns", "showFirstColumn", "showLastColumn", "showFilterButton", "style"])
        value = rnd.choice(["TableStyleLight1", "TableStyleMedium9", "None"]) if key == "style" else rnd.random() < .5
        return [{"op": "toption", "s": s, "t": t, "key": key, "value": value}]
    if k < .72:
        op = rnd.choice(["tinsrows", "tdelrows", "tinscols", "tdelcols"])
        a, b = sorted([rnd.randrange(10), rnd.randrange(10)])
        if op == "tinsrows": return [{"op": op, "s": s, "t": t, "at": rnd.randrange(10), "n": rnd.randint(1, 2)}]
        if op == "tdelrows": return [{"op": op, "s": s, "t": t, "r1": a, "r2": b}]
        if op == "tinscols": return [{"op": op, "s": s, "t": t, "at": rnd.randrange(COLS), "n": rnd.randint(1, 2)}]
        return [{"op": op, "s": s, "t": t, "c1": a % COLS, "c2": max(a % COLS, b % COLS)}]
    if k < .75:
        return [{"op": "trename", "s": s, "t": t, "name": rnd.choice(["Sales", "Table9", "T_x", "Bad Name", "R1C1", "Rate", "Table1", "  Tbl  "])}]
    if k < .77:
        return [{"op": rnd.choice(["tconvert", "tconvert", "tremove"]), "s": s, "t": t}]
    if k < .80:
        return [{"op": "tsort", "s": s, "t": t, "keys": [{"col": rnd.randrange(COLS), "asc": rnd.random() < .6}]}]
    if k < .82:
        return [{"op": "tdedup", "s": s, "t": t, "offs": sorted(rnd.sample(range(3), rnd.randint(1, 2)))}]
    flt = rnd.choice([
        {"values": rnd.sample(["1", "2", "abc", "Qty", "", "3", "x", "TRUE", "100"], 3)},
        {"cond": {"op": rnd.choice(["gt", "lt", "ge", "le", "eq", "ne"]), "v": rnd.choice(["2", "5", "1/2/2026", "a*", "?bc"])}},
        {"cond": {"op": rnd.choice(["contains", "notContains", "begins", "ends", "notBegins", "notEnds"]), "v": rnd.choice(["a", "1", "x"])}},
        {"cond": {"op": "gt", "v": "1"}, "cond2": {"op": "lt", "v": "50"}, "join": rnd.choice(["and", "or"])},
        {"dyn": rnd.choice(["aboveAverage", "belowAverage", "Q1", "M1", "M12"])},
        {"top": {"n": rnd.choice([1, 2, 3, 0]), "percent": rnd.random() < .3, "bottom": rnd.random() < .4}},
        {"color": {"by": rnd.choice(["fill", "font"]), "color": rnd.choice(["#ff0000", "#00F", ""])}},
        None])
    if k < .90:
        return [{"op": "tfilter", "s": s, "t": t, "off": rnd.randrange(4), "filter": flt}]
    if k < .92:
        return [{"op": "tclear", "s": s, "t": t}]
    if k < .95:
        r, c = rnd.randrange(8), rnd.randrange(COLS - 1)
        return [{"op": "autofilter", "s": s, "rect": rnd.choice([None, [r, c, min(ROWS - 1, r + rnd.randint(1, 8)), min(COLS - 1, c + rnd.randint(0, 3))]])}]
    if k < .98:
        return [{"op": "afcol", "s": s, "off": rnd.randrange(4), "filter": flt}]
    return [{"op": "afvalues", "s": s, "off": rnd.randrange(4), "values": rnd.choice([None, ["1", "abc", ""]]),
             "cond": rnd.choice([None, {"op": "gt", "v": "2"}, {"op": "contains", "v": "a"}])}]


def chart_step():
    """A chart over a range written as the UI writes it, or as a file might (absolute, whole rows or columns,
    another sheet's, a PivotChart's empty one)."""
    s = 0 if rnd.random() < .85 else 1
    r, c = rnd.randrange(10), rnd.randrange(COLS)
    a = f"{chr(65 + c)}{r + 1}"
    b = f"{chr(65 + min(COLS - 1, c + rnd.randrange(3)))}{min(10, r + 1 + rnd.randrange(5))}"
    rng = rnd.choice([f"{a}:{b}", a, f"${a[0]}${a[1:]}:{b}", f"{a[0]}:{b[0]}", f"{r + 1}:{r + 3}", f"Sheet2!{a}:{b}", "", "nonsense"])
    return [{"op": "chart", "s": s, "range": rng}]


steps = []
for _ in range(N):
    if TABLES and rnd.random() < .04:
        steps.extend(chart_step())
        continue
    if TABLES and rnd.random() < .25:
        steps.extend(table_step())
        continue
    k = rnd.random()
    special = rnd.random()
    if special < .03:
        k = .977   # copy and paste: 3% of the steps
    s = 0 if rnd.random() < .8 else 1
    if .08 <= special < .095:
        # sheets (renamed, deleted and added back, moved), notes, borders. Acyclic seeds keep the first sheet's
        # names away from the second's (a reference by name would then read the other way) and don't move
        kind = rnd.random()
        if kind < .3:
            if ACYCLIC: name = rnd.choice(["Sheet1", "Main"] if s == 0 else ["Sheet2", "Data", "My Sheet", "sheet2"])
            else: name = rnd.choice(["Sheet1", "Sheet2", "Data", "Main", "My Sheet", " Pad ", "Bad:Name", "History", "'Q'"])
            steps.append({"op": "rename", "s": s, "name": name})
        elif kind < .4:
            steps.append({"op": "resheet", "s": s})
        elif kind < .45 and not ACYCLIC:
            steps.append({"op": "movesheet", "s": s})
        elif kind < .75:
            steps.append({"op": "note", "s": s, "r": rnd.randrange(ROWS), "c": rnd.randrange(COLS), "note": rnd.choice(["hi", "x", "", None])})
        else:
            rect = small_rect()
            if rnd.random() < .15: rect = [0, rect[1], 1048575, rect[3]]
            steps.append({"op": "borders", "s": s, "rect": rect,
                          "preset": rnd.choice(["none", "all", "outer", "thickOuter", "inner", "top", "bottom", "left", "right", "bottomDouble"]),
                          "color": rnd.choice([None, "#ff0000"]), "line": rnd.choice([None, "dashed"])})
    elif .095 <= special < .11:
        # clipboard text: a block's shown text pasted elsewhere (toTSV, parseTSV, pasteText), or TSV typed in
        ts = s if ACYCLIC else (0 if rnd.random() < .8 else 1)
        if rnd.random() < .5:
            steps.append({"op": "copytext", "s": s, "rect": small_rect(), "ts": ts, "at": [rnd.randrange(ROWS), rnd.randrange(COLS)]})
        else:
            parts = ["1", "abc", "", '"a\tb"', '"x ""y"""', '"line\nbreak"', "2.5", "TRUE", "Item 3", "#N/A", 'q"t', "5%", "=", " 7 "]
            text = "".join(rnd.choice(parts) + rnd.choice(["\t", "\t", "\n", "\r\n"]) for _ in range(rnd.randint(1, 6)))
            if rnd.random() < .5: text = text[:-1]
            steps.append({"op": "pastetext", "s": ts, "text": text, "at": [rnd.randrange(ROWS), rnd.randrange(COLS)]})
    elif .11 <= special < .125:
        # conditional formats and data validation (rules over one or two areas)
        ranges = [dict(zip(("r1", "c1", "r2", "c2"), small_rect())) for _ in range(rnd.randint(1, 2))]
        if rnd.random() < .6:
            t = rnd.choice(["cellIs", "cellIs", "expression", "containsText", "notContainsText", "beginsWith", "endsWith", "blanks",
                            "notBlanks", "errors", "noErrors", "duplicate", "unique", "top10", "aboveAverage", "colorScale", "dataBar", "iconSet"])
            rule = {"type": t, "ranges": ranges, "style": rnd.choice([{"b": True}, {"fill": "#ff0"}, None])}
            if t == "cellIs":
                rule.update(op=rnd.choice(["greaterThan", "lessThan", "greaterThanOrEqual", "lessThanOrEqual", "equal", "notEqual", "between", "notBetween"]),
                            f1=rnd.choice(["5", "=A1", "2", '"abc"', "=$A$1*2", "=B2+1", 3, "=Sheet2!B2", "=$A1", "C3"]),
                            f2=rnd.choice(["9", "=B1", None, "x", "=Sheet2!$C$3"]))
            elif t == "expression": rule["f1"] = rnd.choice(["=A1>2", "=ISNUMBER(A1)", "=MOD(ROW(),2)=0", "=$B$1", "=A1=", "=TRUE", None,
                                                            "=Sheet2!A1>0", "=$A1>1", "=SUM($A$1:A1)>3", "=Sheet1!B$2=1", "B2<>0"])
            elif t in ("containsText", "notContainsText", "beginsWith", "endsWith"): rule["text"] = rnd.choice(["a", "1", "x", "", "TEM"])
            elif t == "top10": rule.update(rank=rnd.choice([1, 3, 10, 2.5]), percent=rnd.random() < .3, bottom=rnd.random() < .3)
            elif t == "aboveAverage": rule["below"] = rnd.random() < .5
            elif t == "colorScale" and rnd.random() < .6: rule["colors"] = rnd.choice([["#FF0000", "#00FF00"], ["#F8696B", "#FFEB84", "#63BE7B"]])
            elif t == "dataBar" and rnd.random() < .5: rule["color"] = "#ABCDEF"
            if rnd.random() < .2: rule["stopIfTrue"] = True
            steps.append({"op": "cf", "s": s, "rule": rule})
        else:
            t = rnd.choice(["whole", "decimal", "list", "list", "textLength", "custom", "any", "date"])
            rule = {"type": t, "ranges": ranges}
            if t == "list": rule["f1"] = rnd.choice(["a,b,c", '"x, y"', "A1:A5", "=Sheet2!A1:A3", "=$B$1:$B$3", "1, 2 ,3", "", "A1,B2", "Sheet2!A1:A3"])
            elif t == "custom": rule["f1"] = rnd.choice(["=A1>0", "=LEN(A1)<3", "=$B$2", None, "=Sheet2!A1>0", "=COUNTIF($A$1:$A$9,A1)<2"])
            elif t != "any":
                rule.update(op=rnd.choice(["between", "notBetween", "equal", "notEqual", "greaterThan", "lessThan", "greaterThanOrEqual", "lessThanOrEqual", None]),
                            f1=rnd.choice(["1", "=A1", "5%", 4, None, "x", "=Sheet2!B1"]), f2=rnd.choice(["10", "=B1", None, "=$C$2"]))
            if rnd.random() < .3: rule["allowBlank"] = False
            if rnd.random() < .3: rule["error"] = "Nope"
            steps.append({"op": "dv", "s": s, "rule": rule})
    elif .06 <= special < .08:
        # range commands: sort, remove duplicates, text to columns, replace
        kind = rnd.random()
        r, c = rnd.randrange(ROWS - 1), rnd.randrange(COLS)
        rect = [r, c, min(ROWS - 1, r + rnd.randint(1, 5)), min(COLS - 1, c + rnd.randint(0, 3))]
        if kind < .35:
            keys = []
            for _ in range(rnd.randint(1, 2)):
                k = {"col": rnd.randint(rect[1], rect[3]), "asc": rnd.random() < .6}
                if rnd.random() < .15: k.update(by=rnd.choice(["fill", "font"]), color=rnd.choice(["#FF0000", "#00F"]))
                keys.append(k)
            steps.append({"op": "sort", "s": s, "rect": rect, "keys": keys, "header": rnd.random() < .3})
        elif kind < .55:
            cols = sorted(rnd.sample(range(rect[1], rect[3] + 1), rnd.randint(1, rect[3] - rect[1] + 1)))
            steps.append({"op": "dedup", "s": s, "rect": rect, "cols": cols, "header": rnd.random() < .3})
        elif kind < .7:
            steps.append({"op": "t2c", "s": s, "rect": rect, "d": rnd.choice([",", " ", "/", "-", ":"])})
        else:
            # acyclic seeds don't replace digits (references would move to other rows)
            qs = ["a", "A", "Item", "x", "*m", "?b", "SUM", "B", "Q", "e"] + ([] if ACYCLIC else ["1", "2", "A1", "1*", "?"])
            rs = ["x", "Box", "", "C", "q", "TRUE"] + ([] if ACYCLIC else ["2", "B2", "=1"])
            opts = {"matchCase": rnd.random() < .3, "wholeCell": rnd.random() < .2, "allSheets": rnd.random() < .3}
            steps.append({"op": "replace", "s": s, "q": rnd.choice(qs), "repl": rnd.choice(rs), "opts": opts})
    elif .03 <= special < .06:
        # fill from a block into a larger one extending it one way (series, or copies); acyclic seeds don't
        # fill up (absolute references would then point below)
        src = small_rect()
        dirs = ["down", "right", "left"] + ([] if ACYCLIC else ["up"])
        d = rnd.choice(dirs)
        r1, c1, r2, c2 = src
        n = rnd.randint(1, 5)
        if d == "down": tgt = [r1, c1, min(ROWS - 1, r2 + n), c2]
        elif d == "up": tgt = [max(0, r1 - n), c1, r2, c2]
        elif d == "right": tgt = [r1, c1, r2, min(COLS - 1, c2 + n)]
        else: tgt = [r1, max(0, c1 - n), r2, c2]
        steps.append({"op": "fill", "s": s, "rect": src, "target": tgt, "copy": rnd.random() < .15})
    elif k < .77:
        e = cell_edit(s)
        if e: steps.append(e)
    elif k < .83:
        # several edits in one transaction (v0 recalculates them together)
        sets = [e for e in (cell_edit(s) for _ in range(rnd.randint(2, 4))) if e]
        if sets: steps.append({"op": "multi", "sets": sets})
    elif k < .87:
        steps.append({"op": "style", "s": s, "r": rnd.randrange(ROWS), "c": rnd.randrange(COLS),
                      "nf": rnd.choice(["@", "0.00", "0%", "yyyy-mm-dd", "#,##0", None])})
    elif k < .90:
        scope = rnd.choice([None, None, "Sheet1", "Sheet2"])
        name = "Local" if scope else rnd.choice(["Rate", "Local"])
        if ACYCLIC:
            # names read Sheet2's first three rows (Sheet2 formulas don't use names)
            body = rnd.choice(["Sheet2!" + absc(3), str(rnd.randint(1, 9)), f"SUM(Sheet2!A1:C3)", "Sheet2!" + absc(3) + "*2"])
        else:
            body = rnd.choice([absc(), "Sheet2!" + absc(), str(rnd.randint(1, 9)), f"SUM({rng()})", "Rate*2", rng()])
        steps.append({"op": "name", "n": name, "f": "=" + body, "scope": scope})
    elif k < .91:
        steps.append({"op": "delname", "n": rnd.choice(["Rate", "Local"]), "scope": rnd.choice([None, "Sheet1"])})
    elif k < .925:
        steps.append({"op": "hide", "s": 0, "r": rnd.randrange(ROWS), "on": rnd.random() < .6})
    elif k < .94:
        steps.append({"op": "filter", "s": 0, "r": rnd.randrange(ROWS), "on": rnd.random() < .6})
    elif k < .95:
        steps.append({"op": "merge", "s": s, "rect": small_rect()})
    elif k < .955:
        steps.append({"op": "unmerge", "s": s, "rect": small_rect()})
    elif k < .965:
        axis = rnd.choice(["row", "col"])
        steps.append({"op": "bandstyle", "s": s, "axis": axis, "i": rnd.randrange(ROWS if axis == "row" else COLS),
                      "nf": rnd.choice(["@", "0.00", "0%", None])})
    elif k < .968:
        # a style patch on a rectangle, whole columns or whole rows
        rect = small_rect()
        kind = rnd.random()
        if kind < .25: rect = [0, rect[1], 1048575, rect[3]]
        elif kind < .5: rect = [rect[0], 0, rect[2], 16383]
        patch = rnd.choice([{"nf": "@"}, {"nf": "0.00"}, {"nf": None}, {"b": True}, {"nf": "0%", "b": True}, {"b": None},
                            {"fill": "#ff0000"}, {"color": "#00f"}, {"nf": "m/d/yyyy"}, {"nf": "h:mm"}])
        steps.append({"op": "applystyle", "s": s, "rect": rect, "patch": patch})
    elif k < .972:
        rect = small_rect()
        if rnd.random() < .2: rect = [0, rect[1], 1048575, rect[3]]
        steps.append({"op": "clear", "s": s, "rect": rect, "what": rnd.choice(["contents", "formats", "notes", "all"])})
    elif k < .976:
        # the same input in every cell of a rectangle (Ctrl+Enter), formulas moved from the top-left cell
        rect = small_rect()
        e = None
        if rnd.random() < .6 and rect[0] > 0:
            if ACYCLIC: LIM.update(rows=rect[0], sheet2=(s == 0), names=(s == 0))
            e = "=" + expr()
            LIM.update(rows=ROWS, sheet2=True, names=True)
        steps.append({"op": "fillinput", "s": s, "rect": rect, "t": e or rnd.choice(CONSTS), "r0": rect[0], "c0": rect[1]})
    elif .976 <= k < .978:
        # copy and paste (all, values, formulas, formats, transposed; tiled when the target is a multiple), or
        # cut and paste. Acyclic seeds keep formulas from moving up (absolute references would then point
        # below them): same sheet, target not above the source (transposed: below its last row), cuts sideways
        src = small_rect()
        h, w = src[2] - src[0] + 1, src[3] - src[1] + 1
        cut = rnd.random() < .3
        mode = "all" if cut else rnd.choice(["all", "values", "formulas", "formats", "transpose"])
        bh, bw = (w, h) if mode == "transpose" else (h, w)
        ts = s if ACYCLIC else (0 if rnd.random() < .8 else 1)
        if ACYCLIC and cut:
            r0 = src[0]
        elif ACYCLIC:
            lo = src[0] + (h - 1 if mode == "transpose" else 0)
            if lo >= ROWS: continue
            r0 = rnd.randrange(lo, ROWS)
        else:
            r0 = rnd.randrange(ROWS)
        c0 = rnd.randrange(COLS)
        ny, nx = (1, 1) if cut or rnd.random() < .7 else (rnd.randint(1, 2), rnd.randint(1, 2))
        target = [r0, c0, r0 + bh * ny - 1, c0 + bw * nx - 1]
        steps.append({"op": "paste", "s": s, "rect": src, "ts": ts, "target": target, "mode": mode, "cut": cut})
    elif k < .98:
        # cells inserted or deleted, the rest shifting; up and down could put a formula inside a range above
        # it that didn't move, so acyclic seeds shift sideways only
        dirs = ["right", "left"] if ACYCLIC else ["down", "right", "up", "left"]
        steps.append({"op": "shiftcells", "s": s, "rect": small_rect(), "dir": rnd.choice(dirs)})
    else:
        # rows or columns inserted or deleted (references move with the cells)
        axis = rnd.choice(["row", "col"])
        steps.append({"op": "shift", "s": s, "axis": axis, "at": rnd.randrange(ROWS if axis == "row" else COLS),
                      "count": rnd.choice([1, 2, 3, -1, -2, -3])})
print(json.dumps(steps))
