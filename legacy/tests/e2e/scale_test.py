"""Open a large .xlsx in the real app (headless Chrome) and measure open time, edit latency and memory.
Usage: python3 tests/e2e/scale_test.py <repo-root> <path-to-big.xlsx>"""
import os, sys, time, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cdp import Chrome, file_url  # noqa

root, xlsx = sys.argv[1], os.path.abspath(sys.argv[2])
with Chrome(os.path.join(root, "index.html"), extra=["--allow-file-access-from-files", "--js-flags=--max-old-space-size=8192"]) as c:
    time.sleep(1.0)
    def heap():
        c.call("HeapProfiler.collectGarbage")
        u = c.call("Runtime.getHeapUsage")["result"]
        return round(u["usedSize"] / 1048576)
    print("heap at start:", heap(), "MB")
    t0 = time.time()
    r = c.ev("""fetch('%s').then(r => r.arrayBuffer()).then(b => {
        const t = performance.now();
        const wb = OX.XLSX.read(new Uint8Array(b));
        const tRead = performance.now() - t;
        OX.app.setWorkbook(wb); OX.app.dirty = false;
        return new Promise(res => requestAnimationFrame(() => requestAnimationFrame(() => res({read: Math.round(tRead), total: Math.round(performance.now() - t), cells: wb.sheets[0].cells.size, k1: wb.sheets[0].getValue(0, 10)}))));
    })""" % file_url(xlsx))
    print("open:", json.dumps(r), "| wall %.1fs" % (time.time() - t0))
    print("heap after open:", heap(), "MB")
    c.ev("OX.app.grid.select(0,0); OX.app.focusGrid(); 1")
    lat = []
    for i in range(5):
        t = time.time()
        c.typ(str(100 + i)); c.key("Enter", "Enter", 0, "\r", 13)
        c.ev("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))")
        lat.append(round((time.time() - t) * 1000))
    print("type+Enter -> rendered (ms):", lat, "| K1 =", c.ev("OX.app.sheet.getValue(0,10)"), "J1 =", c.ev("OX.app.sheet.getValue(0,9)"))
    t = time.time()
    c.ev("OX.app.grid.select(4,0); for (let i = 0; i < 30; i++) OX.app.cmd('insertRows'); 1")
    print("30 row inserts: %.1fs" % (time.time() - t), "| K1 =", c.ev("OX.app.sheet.getValue(0,10)"), "| undo depth", c.ev("OX.app.wb.undoStack.length"))
    print("heap after 30 inserts:", heap(), "MB")
    t = time.time()
    c.ev("for (let i = 0; i < 30; i++) OX.app.undo(); 1")
    print("30 undos: %.1fs" % (time.time() - t), "| row 5 J =", c.ev("OX.app.sheet.getInput(4,9)"))
    t = time.time()
    n = c.ev("OX.app.buildFile('xlsx').data.length")
    print("save as xlsx: %.1fs, %d bytes" % (time.time() - t, n))
    t = time.time()
    c.ev("OX.app.grid.scrollTo(150000, 5); new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))")
    print("jump to row 150000 + render: %d ms" % round((time.time() - t) * 1000))
    print("errors:", c.ev("(window.__errs||[]).length"))
