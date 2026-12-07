"""Status bar: the selection's row and column counts next to Average, Count, Min, Max and Sum.

Usage: python3 -I tests/e2e/status_test.py <legacy dir>
"""
import os, sys, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cdp import Chrome

root = sys.argv[1]
results = []


def check(name, got, want):
    ok = got == want
    results.append(ok)
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f"  got={got!r} want={want!r}"))


with Chrome(os.path.join(root, "index.html"), port=9364) as c:
    c.wait_ready()
    c.ev("OX.app.dirty = false; OX.app.newWorkbook(); OX.app.wb.tx('d', function () { for (let r = 0; r < 10; r++) for (let k = 0; k < 4; k++)"
         " OX.app.wb.setInput(OX.app.sheet, r, k, String(r * 10 + k)); }); 1")

    def status(js):
        c.ev(js + "; OX.app.onSelectionChange(); OX.app.updateStatus(); 1")
        return c.ev("OX.app.statusStats.textContent")

    check("one cell: nothing", status("OX.app.grid.select(0, 0)"), "")
    s = status("OX.app.grid.selectRect({r1: 0, c1: 0, r2: 4, c2: 2}, {r: 0, c: 0})")
    check("a range: rows and columns first", s.split("    ")[:2], ["Rows: 5", "Columns: 3"])
    check("then the usual figures", "Sum: " in s and "Average: " in s and "Count: 15" in s, True)
    check("empty cells still give the size", status("OX.app.grid.selectRect({r1: 20, c1: 5, r2: 22, c2: 6}, {r: 20, c: 5})"), "Rows: 3    Columns: 2")
    check("whole rows: row count only", status("OX.app.grid.selectRect({r1: 2, c1: 0, r2: 5, c2: OX.MAX_COLS - 1}, {r: 2, c: 0})").split("    ")[0], "Rows: 4")
    s = status("OX.app.grid.selectRect({r1: 0, c1: 1, r2: OX.ROWS() - 1, c2: 3}, {r: 0, c: 1})")
    check("whole columns: column count only", (s.split("    ")[0], "Rows:" in s), ("Columns: 3", False))
    # two areas, overlapping rows: rows counted once
    s = status("OX.app.grid.sel.ranges = [{r1: 0, c1: 0, r2: 3, c2: 0}, {r1: 2, c1: 2, r2: 5, c2: 3}]; OX.app.grid.sel.active = {r: 0, c: 0}")
    check("several areas: union of rows and columns", s.split("    ")[:2], ["Rows: 6", "Columns: 3"])
    # hidden rows are not counted
    c.ev("OX.app.grid.select(3, 0); OX.app.cmd('hideRows'); 1")
    s = status("OX.app.grid.selectRect({r1: 0, c1: 0, r2: 4, c2: 1}, {r: 0, c: 0})")
    check("hidden rows left out", s.split("    ")[:2], ["Rows: 4 visible of 5", "Columns: 2"])

    print(f"{sum(results)}/{len(results)} passed")
    sys.exit(0 if all(results) else 1)
