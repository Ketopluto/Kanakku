"""100M-row end-to-end test through the real UI (served over localhost so OPFS disk storage is used).
Generate the data first:  cc -O2 -o gen_csv tests/big/gen_csv.c && ./gen_csv 100000000 data.csv > checksums.json
Usage: python3 -I tests/e2e/datatable_100m_test.py <repo-root> <data.csv> <checksums.json>"""
import os, sys, time, json, socket, subprocess
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cdp import Chrome

ROOT, CSV, SUMS = sys.argv[1], os.path.abspath(sys.argv[2]), json.load(open(sys.argv[3]))
N = SUMS["rows"]
results, T = [], {}


def check(name, got, want):
    ok = got == want
    results.append(ok)
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f"  got={got!r} want={want!r}"), flush=True)


def rss_mb():
    out = subprocess.run(["ps", "-axo", "rss,command"], capture_output=True, text=True).stdout
    return round(sum(int(l.split()[0]) for l in out.splitlines()[1:] if "remote-debugging-port=9461" in l or "--type=renderer" in l and "9461" in l) / 1024)


s = socket.socket(); s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]; s.close()
srv = subprocess.Popen([sys.executable, "-m", "http.server", str(port), "--bind", "127.0.0.1", "--directory", ROOT], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try:
    time.sleep(0.8)
    with Chrome("x", port=9461) as c:
        c.call("Page.navigate", {"url": f"http://127.0.0.1:{port}/index.html"})
        c.wait_ready()

        def wait(expr, timeout):
            t0 = time.time()
            while time.time() - t0 < timeout:
                try:
                    if c.ev(expr): return True
                except Exception:
                    pass
                time.sleep(0.02)
            return False

        def frame():
            c.ev("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))")

        def visible_loaded():
            return c.ev("(function(){const g=OX.app.grid, sh=OX.app.sheet; return g.visible.rowsMain.every(r => sh.isLoaded(r.r));})()")

        sh = "OX.app.sheet"
        check("disk storage (OPFS)", c.ev("OX.BigUI.store().then(s => s.backend)"), "opfs")
        # hand the on-disk file to the page exactly like the file picker does
        c.ev("(function(){ const i = document.createElement('input'); i.type = 'file'; i.id = 'big-test-input'; document.body.appendChild(i); return 1; })()")
        doc = c.call("DOM.getDocument")["result"]["root"]["nodeId"]
        node = c.call("DOM.querySelector", {"nodeId": doc, "selector": "#big-test-input"})["result"]["nodeId"]
        c.call("DOM.setFileInputFiles", {"nodeId": node, "files": [CSV]})
        check("file handed to the page", c.ev("document.getElementById('big-test-input').files[0].size"), os.path.getsize(CSV))

        t0 = time.time()
        c.ev("OX.BigUI.importCSV(OX.app, document.getElementById('big-test-input').files[0]); 1")
        ok = wait(f"OX.app.sheet.kind === 'table' && OX.app.sheet.info.rows === {N}", 1800)
        T["import s"] = round(time.time() - t0, 1)
        T["import MB/s"] = round(os.path.getsize(CSV) / 1e6 / max(0.001, T["import s"]), 1)
        check(f"imported {N:,} rows", ok, True)
        check("columns", c.ev(f"{sh}.info.cols.length"), 6)
        T["RSS after import MB"] = rss_mb()

        # first screen
        t0 = time.time(); frame(); wait("(function(){const sh=OX.app.sheet; return sh.isLoaded(1) && sh.isLoaded(40);})()", 10)
        T["first screen ms"] = round((time.time() - t0) * 1000)
        check("first data row", c.ev(f"{sh}.getValue(1,0)"), 1)

        # Ctrl/Cmd+Down to the last row: time until the visible rows are loaded and drawn
        c.ev("OX.app.grid.select(1,0); OX.app.focusGrid(); 1")
        t0 = time.time(); c.key("ArrowDown", "ArrowDown", 4, None, 40); frame()
        wait("(function(){const g=OX.app.grid, sh=OX.app.sheet; return g.visible && g.visible.rowsMain.every(r => sh.isLoaded(r.r));})()", 10)
        T["jump to row 100,000,000 ms"] = round((time.time() - t0) * 1000)
        check("last row value", c.ev(f"{sh}.getValue({N},0)"), N)

        # random jumps (cold pages) via the name box path
        lat = []
        for target in [12345678, 87654321, 50000000, 99999000, 3]:
            t0 = time.time()
            c.ev(f"OX.app.gotoRef('A{target + 1}'); 1"); frame()
            wait("(function(){const g=OX.app.grid, sh=OX.app.sheet; return g.visible.rowsMain.every(r => sh.isLoaded(r.r));})()", 10)
            lat.append(round((time.time() - t0) * 1000))
            if c.ev(f"{sh}.getValue({target + 1},0)") != target + 1:
                results.append(False); print("FAIL random jump value", target, flush=True)
        T["random jump ms (cold)"] = lat
        # smooth wheel scrolling: 60 ticks, each must render within a frame or two once data is loaded
        c.ev("OX.app.gotoRef('A60000000'); 1"); frame(); wait("true", 1)
        t0 = time.time()
        for i in range(60):
            c.call("Input.dispatchMouseEvent", {"type": "mouseWheel", "x": 500, "y": 400, "deltaX": 0, "deltaY": 120})
        frame()
        T["60 wheel ticks ms"] = round((time.time() - t0) * 1000)

        # status bar: total of the amount column (100M values), compared with the generator's checksum
        t0 = time.time()
        c.ev(f"OX.app.grid.selectRect({{r1:1,c1:1,r2:{N},c2:1}}); 1")
        wait("/Sum:/.test(OX.app.statusStats.textContent)", 600)
        T["status-bar sum of 100M ms"] = round((time.time() - t0) * 1000)
        agg = c.ev(f"OX.app.sheet.t.aggregate(1, 0, {N - 1})")
        check("aggregate sum matches checksum", round(agg["sum"] * 100), SUMS["sumCents"])
        check("aggregate max", round(agg["max"] * 100), SUMS["maxCents"])

        # sort descending by amount through the command
        c.ev("OX.app.grid.select(5,1); OX.app.focusGrid(); 1")
        t0 = time.time(); c.ev("OX.app.cmd('sortDesc'); 1")
        wait("!document.querySelector('.progress-bar') && OX.app.sheet.info.sort", 1800)
        T["sort 100M s"] = round(time.time() - t0, 1)
        wait(f"{sh}.isLoaded(1)", 20)
        check("sorted: max first", round(c.ev(f"{sh}.getValue(1,1)") * 100), SUMS["maxCents"])
        check("sorted: descending", c.ev(f"{sh}.getValue(1,1) >= {sh}.getValue(2,1) && {sh}.getValue(2,1) >= {sh}.getValue(3,1)"), True)
        T["RSS after sort MB"] = rss_mb()

        # filter amount > 50000
        t0 = time.time(); c.ev("OX.BigUI.setFilter(OX.app, 1, {cond:{op:'gt', v:'50000'}}); 1")
        wait(f"{sh}.info.rows === {SUMS['gt50k']}", 1800)
        T["filter 100M s"] = round(time.time() - t0, 1)
        check("filter row count matches checksum", c.ev(f"{sh}.info.rows"), SUMS["gt50k"])
        c.ev("OX.app.cmd('clearFilter'); 1"); wait(f"{sh}.info.rows === {N}", 1800)

        # calculated column over 100M rows, typed into the grid
        c.ev(f"{sh}.t.addColumn('Double', 6).then(() => {sh}.refreshInfo()); 1"); wait(f"{sh}.ncols === 7", 30)
        c.ev("OX.app.grid.select(1,6); OX.app.focusGrid(); 1")
        c.typ("=B2*2"); c.key("Enter", "Enter", 0, "\r", 13)
        wait("!!document.querySelector('.dialog .btn.primary')", 10)
        c.ev("[...document.querySelectorAll('.dialog .btn.primary')].pop().click(); 1")
        t0 = time.time()
        ok = wait(f"{sh}.info.cols[6].formula && {sh}.isLoaded(1) && Math.abs({sh}.getValue(1,6) - 2*{sh}.getValue(1,1)) < 1e-9", 1800)
        T["calculated column 100M s"] = round(time.time() - t0, 1)
        check("calculated column over 100M rows", ok, True)

        # typing latency on a data table cell
        c.ev("OX.app.grid.select(10,4); OX.app.focusGrid(); 1")
        t0 = time.time(); c.typ("7"); c.key("Enter", "Enter", 0, "\r", 13)
        wait(f"{sh}.getValue(10,4) === 7", 10)
        T["edit cell ms"] = round((time.time() - t0) * 1000)
        check("edit stored", c.ev(f"{sh}.getValue(10,4)"), 7)
        T["page JS heap MB"] = round(c.call("Runtime.getHeapUsage")["result"]["usedSize"] / 1048576)
        T["RSS end MB"] = rss_mb()
        check("no uncaught errors", c.ev("(window.__errs||[]).length"), 0)
        # cleanup stored table (GBs of OPFS data)
        c.ev("OX.BigUI.store().then(s => s.listTables().then(ts => Promise.all(ts.map(t => s.deleteTable(t.id))))).then(() => 1)")
finally:
    srv.kill()
print("timings:", json.dumps(T, indent=1))
print(f"{sum(results)}/{len(results)} passed")
