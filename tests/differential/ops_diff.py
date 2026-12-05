# SPDX-License-Identifier: MIT OR Apache-2.0
"""Differential test of sort/filter/distinct: v0 JS data-table engine (Chrome, OPFS) vs the native Rust engine
(cli), applying the same steps in sequence and comparing every displayed cell after each step.
Usage: python3 -I ops_diff.py <legacy-dir> <cli> <csv> <steps.json>
A step is {"sort": [{"col":c,"asc":b},...]} | {"filter": {col: filter} | null} | {"distinct": col}.
In a filter, "values": {"pick": col, "n": k} picks the first k displays of distinct(col) from the JS engine."""
import hashlib, json, os, struct, subprocess, sys, tempfile, shutil
LEGACY, CLI, CSV, STEPS = sys.argv[1:5]
steps = json.load(open(STEPS))
sys.path.insert(0, os.path.join(LEGACY, "tests", "big")); sys.path.insert(0, os.path.join(LEGACY, "tests", "e2e"))
from run_tests import Server, navigate, free_port  # noqa
from cdp import Chrome  # noqa
CH = 10000

def rust(*a):
    r = subprocess.run([CLI, *a], capture_output=True, text=True)
    if r.returncode: raise SystemExit("cli failed: %s %s" % (a, r.stderr))
    return r.stdout

def canon_rust(d, rows, ncols):
    out = []
    for r0 in range(0, rows, CH):
        p = json.loads(rust("rows", d, str(r0), str(CH)))
        h = hashlib.sha256()
        for i in range(p["count"]):
            cells = []
            for j in range(ncols):
                c = p["cols"][j] if j < len(p["cols"]) else None
                t = c["t"][i] if c else 0
                if t == 0: cells.append("")
                elif t == 1: cells.append("n" + struct.pack(">d", c["v"][i]).hex())
                elif t == 2: cells.append("s" + c["s"][i])
                elif t == 3: cells.append("b%d" % int(c["v"][i]))
                else: cells.append("e%d" % int(c["v"][i]))
            h.update(("\x1f".join(cells) + "\x1e").encode("utf-8", "surrogatepass"))
        out.append(h.hexdigest())
    return out

JS_HASH = r"""
(async function (id) {
  const store = await OX.BigStore.open(), t = store.table(id), info = await t.info(), nc = info.cols.length, hashes = [];
  const f64 = new Float64Array(1), u8 = new Uint8Array(f64.buffer);
  const hex = v => { f64[0] = v; let s = ''; for (let i = 7; i >= 0; i--) s += (u8[i] < 16 ? '0' : '') + u8[i].toString(16); return s; };
  for (let r0 = 0; r0 < info.rows; r0 += %d) {
    const g = await t.getRows(r0, %d, 0, nc - 1);
    let s = '';
    for (const row of g.values) s += row.map(x => x === null ? '' : typeof x === 'number' ? 'n' + hex(x) : typeof x === 'string' ? 's' + x : typeof x === 'boolean' ? 'b' + (x ? 1 : 0) : 'e' + OX.ERRORS.indexOf(x.e)).join('\x1f') + '\x1e';
    const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
    hashes.push([...new Uint8Array(d)].map(b => (b < 16 ? '0' : '') + b.toString(16)).join(''));
  }
  return { rows: info.rows, hashes: hashes };
})""" % (CH, CH)

srv = Server(); c = Chrome(os.path.join(LEGACY, "tests", "big", "test.html"), port=free_port())
tmp = tempfile.mkdtemp(prefix="opsdiff-"); d = os.path.join(tmp, "t"); ok_all = True
try:
    navigate(c, srv.base + "/tests/big/test.html")
    c.ev("(function(){ const i = document.createElement('input'); i.type='file'; i.id='__f'; document.body.appendChild(i); return 1; })()")
    c.call("DOM.enable"); root = c.call("DOM.getDocument")["result"]["root"]["nodeId"]
    node = c.call("DOM.querySelector", {"nodeId": root, "selector": "#__f"})["result"]["nodeId"]
    c.call("DOM.setFileInputFiles", {"files": [CSV], "nodeId": node})
    tid = c.ev("OX.BigStore.open().then(s => s.importCSV(document.getElementById('__f').files[0], { name: 'diff' })).then(i => i.id)")
    rust("import", CSV, d, "--piece-mb", "4")
    ncols = len(json.load(open(os.path.join(d, "table.json")))["cols"])
    for k, st in enumerate(steps):
        label = json.dumps(st)[:110]
        if "distinct" in st:
            col = st["distinct"]
            a = c.ev("OX.BigStore.open().then(s => s.table(%s).distinct(%d, 10000))" % (json.dumps(tid), col))
            b = json.loads(rust("distinct", d, str(col)))
            ja = [(v["display"], v["count"]) for v in a["values"]]
            jb = [(v["display"], v["count"]) for v in b["values"]]
            same = ja == jb and a["truncated"] == b["truncated"]
            print("step %d %s: %d values, %s" % (k, label, len(ja), "SAME" if same else "DIFFERENT"))
            if not same:
                ok_all = False
                for i, (x, y) in enumerate(zip(ja, jb)):
                    if x != y: print("   first difference at %d: js %r rust %r" % (i, x, y)); break
                print("   lengths", len(ja), len(jb))
            continue
        if "sort" in st:
            c.ev("OX.BigStore.open().then(s => s.table(%s).sort(%s)).then(() => 1)" % (json.dumps(tid), json.dumps(st["sort"])))
            rust("sort", d, ",".join("%d:%s" % (x["col"], "asc" if x.get("asc", True) else "desc") for x in st["sort"]))
        if "filter" in st:
            f = st["filter"]
            if f:
                for col, flt in f.items():
                    if isinstance(flt.get("values"), dict):
                        p = flt["values"]
                        vals = c.ev("OX.BigStore.open().then(s => s.table(%s).distinct(%d, 10000)).then(r => r.values.map(v => v.display))" % (json.dumps(tid), p["pick"]))
                        flt["values"] = vals[p.get("skip", 0):p.get("skip", 0) + p["n"]] + p.get("plus", [])
            c.ev("OX.BigStore.open().then(s => s.table(%s).filter(%s)).then(() => 1)" % (json.dumps(tid), json.dumps(f)))
            rust("filter", d, json.dumps(f))
            label = json.dumps({"filter": f})[:110]
        ja = c.ev(JS_HASH + "(%s)" % json.dumps(tid))
        meta = json.load(open(os.path.join(d, "table.json")))
        rows_r = meta.get("view_rows", meta["rows"])
        hb = canon_rust(d, rows_r, ncols)
        bad = [i for i, (x, y) in enumerate(zip(ja["hashes"], hb)) if x != y]
        same = ja["rows"] == rows_r and not bad and len(ja["hashes"]) == len(hb)
        ok_all &= same
        print("step %d %s: rows js %d rust %d, %s%s" % (k, label, ja["rows"], rows_r, "IDENTICAL" if same else "DIFFERENT", (" (first differing chunk at row %d)" % (bad[0] * CH)) if bad else ""))
    print("RESULT:", "ALL IDENTICAL" if ok_all else "DIFFERENCES FOUND")
finally:
    c.__exit__(); srv.close(); shutil.rmtree(tmp, ignore_errors=True)
