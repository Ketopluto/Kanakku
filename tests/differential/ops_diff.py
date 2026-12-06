# SPDX-License-Identifier: MIT OR Apache-2.0
"""Differential test of sort/filter/distinct/find/export: v0 JS data-table engine (Chrome, OPFS) vs the native Rust engine
(cli), applying the same steps in sequence and comparing every displayed cell after each step.
Usage: python3 -I ops_diff.py <legacy-dir> <cli> <csv> <steps.json>
A step is {"sort": [{"col":c,"asc":b},...]} | {"filter": {col: filter} | null} | {"distinct": col}
| {"find": {"text": t, "opts": {...}}} | {"export": delimiter}
| {"insertRows": [row, n]} | {"deleteRows": [row, n]} | {"addColumn": [name, at]} | {"deleteColumns": [c0, c1]}
| {"setCells": [[row, col, value], ...]} | {"setColumnFormula": [col, formula | null]}
| {"replaceAll": [text, replacement, {matchCase, wholeCell}]} (the counts are compared, then the cells)
| {"expectError": <step>} (the step must fail in both engines with the same message).
In a filter, "values": {"pick": col, "n": k} picks the first k displays of distinct(col) from the JS engine.
Find and export are compared with references built from the v0 engine's rows (REF_FIND, REF_EXPORT) that apply
the native engine's documented rule for numbers: General numbers also match / are written at their full value."""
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

JS_ROWS = r"""
(async function (id, r0, n) {
  const store = await OX.BigStore.open(), t = store.table(id), info = await t.info(), nc = info.cols.length;
  const f64 = new Float64Array(1), u8 = new Uint8Array(f64.buffer);
  const hex = v => { f64[0] = v; let s = ''; for (let i = 7; i >= 0; i--) s += (u8[i] < 16 ? '0' : '') + u8[i].toString(16); return s; };
  const g = await t.getRows(r0, n, 0, nc - 1);
  return g.values.map(row => row.map(x => x === null ? '' : typeof x === 'number' ? 'n' + hex(x) : typeof x === 'string' ? 's' + x : typeof x === 'boolean' ? 'b' + (x ? 1 : 0) : 'e' + OX.ERRORS.indexOf(x.e)));
})"""

REF_COMMON = r"""
  const valueText = v => (Number.isInteger(v) && Math.abs(v) < 9007199254740992) ? String(v) : String(parseFloat(v.toPrecision(15)));
  const general = nf => !nf || nf === 'General';
  const disp = (x, nf) => x === null ? '' : typeof x === 'number' ? ((!nf || nf === 'General') ? ((x === Math.floor(x) && x < 1e11 && x > -1e11) ? String(x) : OX.formatGeneral(x)) : OX.NumFmt.format(x, nf).text) : typeof x === 'string' ? x : typeof x === 'boolean' ? (x ? 'TRUE' : 'FALSE') : x.e;
  async function allRows(t, info) { const out = []; for (let r = 0; r < info.rows; r += 10000) { const g = await t.getRows(r, 10000, 0, info.cols.length - 1); g.values.forEach(v => out.push(v)); } return out; }
"""
REF_EXPORT = r"""(async function (id, delim) {""" + REF_COMMON + r"""
  const s = await OX.BigStore.open(), t = s.table(id), info = await t.info(), rows = await allRows(t, info);
  const needQ = v => v.indexOf(delim) >= 0 || /["\r\n]/.test(v), q = v => needQ(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
  let out = info.cols.map(c => q(c.name)).join(delim) + '\r\n';
  for (const row of rows) out += row.map((x, j) => { const nf = info.cols[j].nf; if (typeof x === 'number' && general(nf)) return valueText(x); return x === null ? '' : q(disp(x, nf)); }).join(delim) + '\r\n';
  const u = new TextEncoder().encode(out); let h = 0x811c9dc5; for (let i = 0; i < u.length; i++) { h ^= u[i]; h = Math.imul(h, 16777619) >>> 0; } return [u.length, h];
})"""
REF_FIND = r"""(async function (id, text, opts) {""" + REF_COMMON + r"""
  const s = await OX.BigStore.open(), t = s.table(id), info = await t.info(), rows = await allRows(t, info), total = rows.length, nc = info.cols.length;
  if (!total || !nc || text === '') return null;
  const mc = !!opts.matchCase, whole = !!opts.wholeCell, back = !!opts.backwards, needle = mc ? text : text.toLowerCase();
  let re = null; if (OX.FH.hasWildcard(needle)) { const r = OX.FH.wildcardToRegex(needle).source.slice(1, -1); re = new RegExp(whole ? '^' + r + '$' : r, mc ? '' : 'i'); }
  const match = s => { if (re) return re.test(s); if (!mc) s = s.toLowerCase(); return whole ? s === needle : s.indexOf(needle) >= 0; };
  const test = (r, j) => { const x = rows[r][j]; if (x === null) return false; if (match(disp(x, info.cols[j].nf))) return true; return typeof x === 'number' && match(valueText(x)); };
  const fr = opts.fromRow === undefined ? (back ? total - 1 : 0) : Math.max(0, Math.min(total - 1, opts.fromRow));
  const fc = opts.fromCol === undefined ? (back ? nc : -1) : opts.fromCol;
  for (let step = 0; step <= total; step++) {
    const r = back ? ((fr - step) % total + total) % total : (fr + step) % total;
    if (back) { const sC = step === 0 ? Math.min(nc - 1, fc - 1) : nc - 1, eC = step === total ? fc : 0; for (let j = sC; j >= Math.max(0, eC); j--) if (test(r, j)) return [r, j]; }
    else { const sC = step === 0 ? fc + 1 : 0, eC = step === total ? fc : nc - 1; for (let j = Math.max(0, sC); j <= eC; j++) if (test(r, j)) return [r, j]; }
  }
  return null;
})"""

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
        if "find" in st:
            text, opts = st["find"]["text"], st["find"].get("opts", {})
            # reference: v0's search order and matcher, where numbers also match their full value (the native
            # engine's documented rule; v0 matched only the displayed text)
            a = c.ev(REF_FIND + "(%s, %s, %s)" % (json.dumps(tid), json.dumps(text), json.dumps(opts)))
            b = json.loads(rust("find", d, text, json.dumps(opts)))
            same = a == b
            ok_all &= same
            print("step %d find %r %s: js %s rust %s, %s" % (k, text, json.dumps(opts), a, b, "SAME" if same else "DIFFERENT"))
            continue
        if "export" in st:
            delim = st["export"]
            # reference: v0's CSV layout, with General numbers written at full value (documented rule)
            a = c.ev(REF_EXPORT + "(%s, %s)" % (json.dumps(tid), json.dumps(delim)))
            out = os.path.join(tmp, "out.csv")
            rust("export", d, out, "\\t" if delim == "\t" else delim)
            data = open(out, "rb").read()
            h = 0x811c9dc5
            for x in data:
                h = ((h ^ x) * 16777619) & 0xFFFFFFFF
            same = a == [len(data), h]
            ok_all &= same
            print("step %d export %r: js %d bytes rust %d bytes, %s" % (k, delim, a[0], len(data), "IDENTICAL" if same else "DIFFERENT"))
            continue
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
        if "expectError" in st:
            # both engines must refuse the step with the same message and leave the table unchanged
            inner = st["expectError"]
            if "setColumnFormula" in inner:
                col, f = inner["setColumnFormula"]
                js_call = "setColumnFormula(%d, %s)" % (col, json.dumps(f))
                rs_args = ("formula", d, str(col), "null" if f is None else f)
            else:
                cells = inner["setCells"]
                js_call = "setCells(%s)" % json.dumps([{"row": r, "col": col, "value": v} for r, col, v in cells])
                rs_args = ("shape", d, json.dumps(inner))
            a = c.ev("OX.BigStore.open().then(s => s.table(%s).%s).then(() => 'no error', e => e.message)" % (json.dumps(tid), js_call))
            r = subprocess.run([CLI, *rs_args], capture_output=True, text=True)
            b = r.stderr.strip().split("error: ", 1)[-1] if r.returncode else "no error"
            same = a == b
            ok_all &= same
            print("step %d %s: js %r rust %r, %s" % (k, label, a, b, "SAME" if same else "DIFFERENT"))
            continue
        if "replaceAll" in st:
            text, repl, opts = (st["replaceAll"] + [{}])[:3]
            a = c.ev("OX.BigStore.open().then(s => s.table(%s).replaceAll(%s, %s, %s))" % (json.dumps(tid), json.dumps(text), json.dumps(repl), json.dumps(opts)))
            b = int(rust("replace", d, text, repl, json.dumps(opts)).strip())
            if a != b:
                ok_all = False
            print("   replaced: js %s rust %s, %s" % (a, b, "SAME" if a == b else "DIFFERENT"))
        if "setColumnFormula" in st:
            col, f = st["setColumnFormula"]
            c.ev("OX.BigStore.open().then(s => s.table(%s).setColumnFormula(%d, %s)).then(() => 1)" % (json.dumps(tid), col, json.dumps(f)))
            rust("formula", d, str(col), "null" if f is None else f)
            info_js = c.ev("OX.BigStore.open().then(s => s.table(%s).info()).then(i => i.cols.map(c => c.formula))" % json.dumps(tid))
            info_rs = [x.get("formula") for x in json.loads(rust("info", d))["cols"]]
            if info_js != info_rs:
                ok_all = False
                print("   formulas differ: js %s rust %s" % (info_js, info_rs))
        shape = next((k for k in ("insertRows", "deleteRows", "addColumn", "deleteColumns", "setCells") if k in st), None)
        if shape:
            a = st[shape]
            if shape == "setCells":
                js_call = "setCells(%s)" % json.dumps([{"row": r, "col": col, "value": v} for r, col, v in a])
            elif shape == "addColumn":
                js_call = "addColumn(%s, %s)" % (json.dumps(a[0]), json.dumps(a[1]))
            else:
                js_call = "%s(%d, %d)" % (shape, a[0], a[1])
            c.ev("OX.BigStore.open().then(s => s.table(%s).%s).then(() => 1)" % (json.dumps(tid), js_call))
            rust("shape", d, json.dumps({shape: a}))
            ncols = len(json.load(open(os.path.join(d, "table.json")))["cols"])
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
        rows_r = meta.get("view_rows", meta.get("live", meta["rows"]))
        hb = canon_rust(d, rows_r, ncols)
        bad = [i for i, (x, y) in enumerate(zip(ja["hashes"], hb)) if x != y]
        same = ja["rows"] == rows_r and not bad and len(ja["hashes"]) == len(hb)
        ok_all &= same
        print("step %d %s: rows js %d rust %d, %s%s" % (k, label, ja["rows"], rows_r, "IDENTICAL" if same else "DIFFERENT", (" (first differing chunk at row %d)" % (bad[0] * CH)) if bad else ""))
        if bad:
            # the first differing row, cell by cell (numbers as hex bits)
            r0 = bad[0] * CH
            js_rows = c.ev(JS_ROWS + "(%s, %d, %d)" % (json.dumps(tid), r0, CH))
            p = json.loads(rust("rows", d, str(r0), str(CH)))
            for i in range(p["count"]):
                rr = []
                for j in range(ncols):
                    col = p["cols"][j] if j < len(p["cols"]) else None
                    t = col["t"][i] if col else 0
                    rr.append("" if t == 0 else "n" + struct.pack(">d", col["v"][i]).hex() if t == 1 else "s" + col["s"][i] if t == 2 else "b%d" % int(col["v"][i]) if t == 3 else "e%d" % int(col["v"][i]))
                if rr != js_rows[i]:
                    print("   row %d js   %s" % (r0 + i, js_rows[i]))
                    print("   row %d rust %s" % (r0 + i, rr))
                    break
    print("RESULT:", "ALL IDENTICAL" if ok_all else "DIFFERENCES FOUND")
finally:
    c.__exit__(); srv.close(); shutil.rmtree(tmp, ignore_errors=True)
