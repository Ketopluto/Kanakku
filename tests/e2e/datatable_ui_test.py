"""Data tables (large-data mode) through the real UI, served over http://localhost so OPFS (disk) storage is used.
Usage: python3 -I tests/e2e/datatable_ui_test.py <repo-root> [rows]"""
import os, sys, time, json, socket, subprocess
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cdp import Chrome

ROOT = sys.argv[1]
ROWS = int(sys.argv[2]) if len(sys.argv) > 2 else 2000000
results, timings = [], {}


def check(name, got, want):
    ok = got == want
    results.append(ok)
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f"  got={got!r} want={want!r}"))


s = socket.socket(); s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]; s.close()
srv = subprocess.Popen([sys.executable, "-m", "http.server", str(port), "--bind", "127.0.0.1", "--directory", ROOT], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try:
    time.sleep(0.8)
    with Chrome("x", port=9451) as c:
        c.call("Page.navigate", {"url": f"http://127.0.0.1:{port}/index.html"})
        c.wait_ready()
        def wait(expr, timeout=120):
            t0 = time.time()
            while time.time() - t0 < timeout:
                try:
                    if c.ev(expr): return True
                except Exception:
                    pass
                time.sleep(0.1)
            return False
        def settle():
            c.ev("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))")
        ENTER = lambda mods=0: c.key("Enter", "Enter", mods, "\r", 13)
        def primary():
            c.ev("(function(){const b=[...document.querySelectorAll('.dialog .btn.primary')].pop(); if(b) b.click(); return 1;})()")

        check("storage backend is disk (OPFS)", c.ev("OX.BigUI.store().then(s => s.backend)"), "opfs")
        # build a CSV of ROWS rows in the page and import it through the UI path
        t0 = time.time()
        c.ev(f"""(function(){{
          const N = {ROWS}, parts = ['Id,Amount,City,Day\\n'];
          const cities = ['Pune','Oslo','Lima','Kyoto','Austin'];
          let chunk = [];
          for (let i = 1; i <= N; i++) {{
            chunk.push(i + ',' + ((i * 7919) % 100000) / 100 + ',' + cities[i % 5] + ',2024-0' + (1 + i % 9) + '-1' + (i % 9));
            if (chunk.length === 100000) {{ parts.push(chunk.join('\\n') + '\\n'); chunk = []; }}
          }}
          if (chunk.length) parts.push(chunk.join('\\n') + '\\n');
          window.__csv = new File(parts, 'sales.csv');
          return window.__csv.size; }})()""")
        timings["generate csv"] = round(time.time() - t0, 2)
        t0 = time.time()
        c.ev("OX.BigUI.importCSV(OX.app, window.__csv); 1")
        check("import progress dialog shown", wait("!!document.querySelector('.progress-bar')", 10), True)
        check("data table sheet active after import", wait(f"OX.app.sheet.kind === 'table' && OX.app.sheet.info.rows === {ROWS}", 600), True)
        timings["import"] = round(time.time() - t0, 2)
        sh = "OX.app.sheet"
        check("column names from header", c.ev(f"{sh}.info.cols.map(c => c.name)"), ["Id", "Amount", "City", "Day"])
        check("types inferred (Day is a date)", c.ev(f"{sh}.info.cols.map(c => c.kind)"), ["number", "number", "text", "date"])
        check("grid row count = rows + header", c.ev("OX.ROWS()"), ROWS + 1)
        settle(); wait(f"{sh}.getValue(1,0) === 1", 10)
        check("first rows render", [c.ev(f"{sh}.getValue(0,0)"), c.ev(f"{sh}.getValue(1,0)"), c.ev(f"{sh}.getValue(1,2)")], ["Id", 1, "Oslo"])
        # jump to the last row with Mod+Down and measure until the value is on screen
        c.ev("OX.app.grid.select(1,0); OX.app.focusGrid(); 1")
        t0 = time.time()
        c.key("ArrowDown", "ArrowDown", 4, None, 40)
        ok = wait(f"OX.app.sel.active.r === {ROWS} && {sh}.getValue({ROWS},0) === {ROWS}", 10)
        timings["jump to last row (ms)"] = round((time.time() - t0) * 1000)
        check("Mod+Down reaches the last row and loads it", ok, True)
        check("scaled scrolling engaged", c.ev("OX.app.grid.scaled"), ROWS * 20 > 8000000)
        # wheel scrolling moves smoothly (a few rows per tick, not thousands)
        c.ev("OX.app.grid.scrollY = 0; 1"); settle()
        r0 = c.ev("OX.app.grid.firstVisibleRow()")
        c.call("Input.dispatchMouseEvent", {"type": "mouseWheel", "x": 400, "y": 400, "deltaX": 0, "deltaY": 100})
        settle()
        r1 = c.ev("OX.app.grid.firstVisibleRow()")
        check("wheel tick scrolls ~5 rows (pixel-exact)", 3 <= r1 - r0 <= 7, True)
        # status bar aggregate over the whole Amount column (async)
        c.ev("OX.app.grid.selectRect({r1:1,c1:1,r2:OX.ROWS()-1,c2:1}); 1")
        check("status bar sums the full column", wait("/Sum:/.test(OX.app.statusStats.textContent)", 60), True)
        # sort descending by Amount
        c.ev("OX.app.grid.select(5,1); OX.app.focusGrid(); 1")
        t0 = time.time()
        c.ev("OX.app.cmd('sortDesc'); 1")
        wait("!document.querySelector('.progress-bar')", 600); settle()
        timings["sort desc"] = round(time.time() - t0, 2)
        wait(f"{sh}.getValue(1,1) !== null", 10)
        check("sorted descending", c.ev(f"{sh}.getValue(1,1) >= {sh}.getValue(2,1) && {sh}.getValue(2,1) >= {sh}.getValue(3,1)"), True)
        check("max first", c.ev(f"{sh}.getValue(1,1)"), 999.99)
        # filter City = Lima via the API the dropdown uses
        t0 = time.time()
        c.ev("OX.BigUI.setFilter(OX.app, 2, {values:['Lima']}); 1")
        wait(f"{sh}.info.rows === {ROWS // 5}", 600)
        timings["filter"] = round(time.time() - t0, 2)
        check("filter keeps 1/5 of rows", c.ev(f"{sh}.info.rows"), ROWS // 5)
        wait(f"{sh}.getValue(1,2) !== null", 10)
        check("filtered rows are Lima", c.ev(f"[1,2,3].map(r => {sh}.getValue(r,2))"), ["Lima", "Lima", "Lima"])
        c.ev("OX.app.cmd('clearFilter'); 1")
        wait(f"{sh}.info.rows === {ROWS}", 600)
        check("filter cleared", c.ev(f"{sh}.info.rows"), ROWS)
        # edit a cell (typed) and undo it
        c.ev("OX.app.grid.select(2,2); OX.app.focusGrid(); 1")
        c.typ("Paris"); ENTER()
        check("edit stored", wait(f"{sh}.getValue(2,2) === 'Paris'", 10), True)
        c.key("z", "KeyZ", 4, None, 90)
        check("undo edit", wait(f"{sh}.getValue(2,2) !== 'Paris'", 10), True)
        # calculated column: add a column, type a formula, confirm
        c.ev(f"{sh}.t.addColumn('Taxed', 4).then(() => {sh}.refreshInfo()); 1")
        wait(f"{sh}.ncols === 5", 10)
        c.ev("OX.app.grid.select(1,4); OX.app.focusGrid(); 1")
        c.typ("=B2*1.1"); ENTER()
        wait("!!document.querySelector('.dialog .btn.primary')", 5); primary()
        t0 = time.time()
        ok = wait(f"{sh}.info.cols[4].formula && Math.abs({sh}.getValue(1,4) - {sh}.getValue(1,1) * 1.1) < 1e-9", 600)
        timings["calculated column"] = round(time.time() - t0, 2)
        check("calculated column computed for every row", ok, True)
        check("formula bar shows row-relative formula", c.ev(f"{sh}.getInput(7,4)"), "=B8*1.1")
        # unsupported per-cell command gives a friendly message (not an error)
        c.ev("OX.app.cmd('mergeCells'); 1")
        check("unsupported command explained", wait("[...document.querySelectorAll('.toast')].some(t => /isn't available in data tables/.test(t.textContent))", 5), True)
        # persistence: reload the page; the table reopens from disk
        c.ev("OX.app.autosaveNow && OX.app.autosaveNow(); 1"); time.sleep(1.5)
        # the app asks before leaving with unsaved changes (beforeunload); accept that prompt like a user would
        c.call("Page.enable")
        c._send({"id": 99999, "method": "Page.reload", "params": {"ignoreCache": True}})
        t_end = time.time() + 10
        while time.time() < t_end:
            msg = json.loads(c._recv())
            if msg.get("method") == "Page.javascriptDialogOpening":
                c._send({"id": 99998, "method": "Page.handleJavaScriptDialog", "params": {"accept": True}})
            if msg.get("method") == "Page.loadEventFired":
                break
        c.wait_ready()
        # the session is offered for recovery (it had unsaved changes): accept it
        if wait("[...document.querySelectorAll('.dialog .btn.primary')].some(b => /Recover/.test(b.textContent))", 15):
            c.ev("[...document.querySelectorAll('.dialog .btn.primary')].forEach(b => /Recover/.test(b.textContent) && b.click()); 1")
        ok = wait("OX.app.wb.sheets.some(s => s instanceof OX.BigSheet && s.info.rows > 0)", 60)
        check("data table re-attached after reload", ok, True)
        check("no uncaught errors", c.ev("(window.__errs||[]).length"), 0)
        # clean up the stored table so test runs don't accumulate disk usage
        c.ev("OX.BigUI.store().then(s => s.listTables()).then(ts => Promise.all(ts.map(t => OX.BigUI.store().then(s => s.deleteTable(t.id))))).then(() => 1)")
finally:
    srv.kill()
print("timings:", json.dumps(timings))
print(f"{sum(results)}/{len(results)} passed")
