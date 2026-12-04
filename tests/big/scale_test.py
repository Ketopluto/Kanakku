#!/usr/bin/env python3
"""Scale benchmark for data tables: generate an N-row CSV (default 100,000,000 rows x 6 columns), import it
into OPFS in headless Chrome and time the main operations. Writes a markdown report.

Usage: python3 tests/big/scale_test.py [rows] [--report tests/big/RESULTS.md]
Needs a C compiler (cc) for the generator, and ~2.5x the CSV size of free disk. Generated files, the Chrome
profile (which holds the OPFS data) and the local http server are removed at the end."""
import json, os, shutil, subprocess, sys, tempfile, threading, time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, HERE)
from run_tests import Server, navigate, free_port, Chrome  # noqa: E402


class RSS(threading.Thread):
    """Samples RSS of the Chrome process tree every 0.5 s; tracks the peak per phase."""
    def __init__(self, root_pid):
        super().__init__(daemon=True)
        self.root = root_pid; self.stop = False; self.phase = "start"; self.peaks = {}; self.lock = threading.Lock()

    def sample(self):
        out = subprocess.run(["ps", "-A", "-o", "pid=,ppid=,rss=,command="], capture_output=True, text=True).stdout
        procs = {}
        for line in out.splitlines():
            parts = line.split(None, 3)
            if len(parts) < 4:
                continue
            procs[int(parts[0])] = (int(parts[1]), int(parts[2]), parts[3])
        tree = {self.root}
        changed = True
        while changed:
            changed = False
            for pid, (ppid, _, _) in procs.items():
                if ppid in tree and pid not in tree:
                    tree.add(pid); changed = True
        total = sum(procs[p][1] for p in tree if p in procs)
        rend = max([procs[p][1] for p in tree if p in procs and "--type=renderer" in procs[p][2]] or [0])
        return total // 1024, rend // 1024

    def run(self):
        while not self.stop:
            try:
                tot, rend = self.sample()
                with self.lock:
                    pk = self.peaks.setdefault(self.phase, [0, 0])
                    pk[0] = max(pk[0], tot); pk[1] = max(pk[1], rend)
            except Exception:
                pass
            time.sleep(0.5)

    def set(self, phase):
        with self.lock:
            self.phase = phase


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    rows = int(args[0]) if args else 100_000_000
    report = None
    if "--report" in sys.argv:
        report = sys.argv[sys.argv.index("--report") + 1]
    work = tempfile.mkdtemp(prefix="bigscale-")
    res = {"rows": rows}
    srv = c = None
    try:
        gen = os.path.join(work, "gen_csv")
        subprocess.check_call(["cc", "-O2", "-o", gen, os.path.join(HERE, "gen_csv.c")])
        csv = os.path.join(work, "data.csv")
        t0 = time.time()
        chk = json.loads(subprocess.check_output([gen, str(rows), csv]))
        res["gen_s"] = round(time.time() - t0, 1)
        res["csv_bytes"] = os.path.getsize(csv)
        res["check"] = chk
        print("generated %s rows, %.2f GB in %.1fs" % (f"{rows:,}", res["csv_bytes"] / 1e9, res["gen_s"]), flush=True)

        srv = Server()
        c = Chrome(os.path.join(HERE, "test.html"), port=free_port())
        rss = RSS(c.proc.pid); rss.start()
        url = srv.base + "/tests/big/test.html"
        navigate(c, url, "typeof Scale === 'object'")
        res["backend"] = c.ev("Scale.open()")
        doc = c.call("DOM.getDocument")["result"]["root"]["nodeId"]
        node = c.call("DOM.querySelector", {"nodeId": doc, "selector": "#file"})["result"]["nodeId"]
        c.call("DOM.setFileInputFiles", {"nodeId": node, "files": [csv]})

        out = os.path.join(HERE, "scale_results.json")

        def step(name, expr):
            rss.set(name)
            t = time.time()
            r = c.ev(expr)
            print("%-28s %8.1fs  %s" % (name, time.time() - t, json.dumps(r)[:300]), flush=True)
            res[name] = r
            res["rss_peaks_MB"] = dict(rss.peaks)
            with open(out, "w") as fh:
                json.dump(res, fh, indent=1)
            return r

        imp = step("import", "Scale.importFile()")
        res["import_MBps"] = round(imp["bytes"] / 1e6 / (imp["ms"] / 1000), 1)
        res["import_rows_per_s"] = round(rows / (imp["ms"] / 1000))
        step("stats_after_import", "Scale.stats()")
        step("screens_identity", "Scale.screens(20, 1)")
        agg = step("aggregate_amount", "Scale.aggregate(1)")
        res["aggregate_ok"] = abs(agg["r"]["sum"] * 100 - chk["sumCents"]) < max(1.0, abs(chk["sumCents"]) * 1e-12) * 100 \
            and agg["r"]["numCount"] == rows and round(agg["r"]["min"] * 100) == chk["minCents"] and round(agg["r"]["max"] * 100) == chk["maxCents"]
        aq = step("aggregate_qty", "Scale.aggregate(4)")
        res["aggregate_qty_ok"] = aq["r"]["sum"] == chk["sumQty"] and aq["r"]["numCount"] == chk["qtyCount"]
        step("distinct_category", "Scale.distinct(2)")
        step("sort_numeric", "Scale.sort([{col: 1, asc: true}])")
        step("screens_after_numeric_sort", "Scale.screens(20, 2)")
        step("sort_text", "Scale.sort([{col: 5, asc: false}])")
        step("screens_after_text_sort", "Scale.screens(20, 3)")
        flt = step("filter_amount_gt_50000", "Scale.filter({1: {cond: {op: 'gt', v: 50000}}})")
        res["filter_ok"] = flt["rows"] == chk["gt50k"]
        step("filter_text_values", "Scale.filter({1: {cond: {op: 'gt', v: 50000}}, 2: {values: ['alpha', 'kilo']}})")
        step("screens_filtered", "Scale.screens(20, 4)")
        step("filter_clear", "Scale.filter(null)")
        step("formula_fast", "Scale.addFormula('amount_x2', '=B2*1.1+1')")
        step("formula_mixed", "Scale.addFormula('value', '=B2*E2')")
        step("set_cell_recalc", "Scale.setCell(12345, 4, 7)")
        step("export_1M", "Scale.exportFirst(1000000)")
        step("find_rare_text", "Scale.find('zzzz')")
        step("stats_end", "Scale.stats()")
        # reload: page cache and worker are fresh; data must still be there
        rss.set("reload")
        navigate(c, url, "typeof Scale === 'object'")
        step("reopen", "Scale.reopen()")
        step("screens_after_reload", "Scale.screens(20, 5)")
        rss.stop = True
        res["rss_peaks_MB"] = rss.peaks
        step("drop", "Scale.drop()")
    finally:
        if c:
            c.proc.kill()
            shutil.rmtree(c.prof, ignore_errors=True)
        if srv:
            srv.close()
        shutil.rmtree(work, ignore_errors=True)
    out = os.path.join(HERE, "scale_results.json")
    with open(out, "w") as fh:
        json.dump(res, fh, indent=1)
    print("raw results:", out)
    if report:
        write_report(res, report)


def pct(a, p):
    a = sorted(a); return a[min(len(a) - 1, int(round(p / 100 * (len(a) - 1))))]


def write_report(res, path):
    def scr(k):
        s = res[k]
        return "cold median %d / max %d ms; warm median %d / max %d ms; scrolling p50 %d / p95 %d ms" % (
            pct(s["cold"], 50), max(s["cold"]), pct(s["warm"], 50), max(s["warm"]), pct(s["scroll"], 50), pct(s["scroll"], 95))
    lines = ["| Operation | Result |", "|---|---|"]
    lines.append("| CSV import (%.2f GB) | %.1f s, **%.1f MB/s**, %s rows/s |" % (res["csv_bytes"] / 1e9, res["import"]["ms"] / 1000, res["import_MBps"], f"{res['import_rows_per_s']:,}"))
    lines.append("| getRows, 50 rows x 6 cols, import order | %s |" % scr("screens_identity"))
    lines.append("| getRows after numeric sort | %s |" % scr("screens_after_numeric_sort"))
    lines.append("| getRows after text sort | %s |" % scr("screens_after_text_sort"))
    lines.append("| getRows on filtered view | %s |" % scr("screens_filtered"))
    lines.append("| getRows after page reload (fresh worker) | %s |" % scr("screens_after_reload"))
    lines.append("| aggregate, full float column | %.1f s (checksum %s) |" % (res["aggregate_amount"]["ms"] / 1000, "ok" if res["aggregate_ok"] else "MISMATCH"))
    lines.append("| aggregate, int column with blanks | %.1f s (checksum %s) |" % (res["aggregate_qty"]["ms"] / 1000, "ok" if res["aggregate_qty_ok"] else "MISMATCH"))
    lines.append("| distinct, text column | %.1f s |" % (res["distinct_category"]["ms"] / 1000))
    lines.append("| sort, numeric key | %.1f s (%d unsorted pairs in sampled windows) |" % (res["sort_numeric"]["ms"] / 1000, res["sort_numeric"]["unsortedPairs"]))
    lines.append("| sort, text key (on top of the previous order) | %.1f s (%d unsorted pairs) |" % (res["sort_text"]["ms"] / 1000, res["sort_text"]["unsortedPairs"]))
    lines.append("| filter amount > 50000 | %.1f s, %s rows (%s) |" % (res["filter_amount_gt_50000"]["ms"] / 1000, f"{res['filter_amount_gt_50000']['rows']:,}", "ok" if res["filter_ok"] else "MISMATCH"))
    lines.append("| filter + text values filter | %.1f s, %s rows |" % (res["filter_text_values"]["ms"] / 1000, f"{res['filter_text_values']['rows']:,}"))
    lines.append("| clear filter | %.1f s |" % (res["filter_clear"]["ms"] / 1000))
    lines.append("| calculated column `=B2*1.1+1` (fast path) | %.1f s |" % (res["formula_fast"]["ms"] / 1000))
    lines.append("| calculated column `=B2*E2` (5%% blanks fall back) | %.1f s |" % (res["formula_mixed"]["ms"] / 1000))
    lines.append("| setCells of one input + recompute dependents | %d ms |" % res["set_cell_recalc"]["ms"])
    lines.append("| export first 1M rows to CSV | %.1f s (%.1f MB) |" % (res["export_1M"]["ms"] / 1000, res["export_1M"]["bytes"] / 1e6))
    lines.append("| find `zzzz` from the top of the sorted view (hit at row %s) | %.1f s |" % (res["find_rare_text"]["hit"] and res["find_rare_text"]["hit"]["row"], res["find_rare_text"]["ms"] / 1000))
    pk = res["rss_peaks_MB"]
    mem = ", ".join("%s %d/%d" % (k, v[1], v[0]) for k, v in pk.items())
    body = open(path).read() if os.path.exists(path) else ""
    marker = "<!-- scale-table -->"
    table = marker + "\n" + "\n".join(lines) + "\n\nPeak RSS per phase, renderer (worker) / whole Chrome tree, MB: " + mem + "\n" + marker
    if marker in body:
        a = body.index(marker); b = body.index(marker, a + 1) + len(marker)
        body = body[:a] + table + body[b:]
    else:
        body += "\n" + table + "\n"
    with open(path, "w") as fh:
        fh.write(body)
    print("report updated:", path)


if __name__ == "__main__":
    main()
