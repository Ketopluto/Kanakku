"""Copy and paste between two workbooks: two tabs of one browser, each its own page with its own OX.app (as two
windows of the desktop app are), driven with real Ctrl/Cmd+C, X and V. Formulas arrive as formulas with their
relative references moved, as in a paste within one workbook; a cut there pastes as a copy here.
Usage: python3 -I tests/e2e/clipboard_test.py <repo-root> [--windows]"""
import json, os, sys, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cdp import Chrome

ROOT = sys.argv[1]
INDEX = os.path.join(ROOT, "index.html")
WIN = "--windows" in sys.argv or sys.platform == "win32"  # --windows: emulate a Windows browser on another system
MOD = 2 if WIN else 4
SHIFT = 8
results = []


def check(name, got, want):
    ok = got == want
    results.append(ok)
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f"  got={got!r} want={want!r}"))


def boot(t):
    if WIN:
        t.call("Emulation.setUserAgentOverride", {"userAgent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36", "platform": "Win32"})
        t.call("Page.reload", {"ignoreCache": True})
        time.sleep(0.5)
    t.wait_ready()


def sel(t, a):
    t.ev(f"(function(){{const r=OX.parseRange('{a}'); OX.app.grid.selectRect(r, {{r:r.r1, c:r.c1}}); OX.app.focusGrid(); return 1;}})()")


def copy(t, a, cut=False):
    t.front(); sel(t, a)
    t.key("x" if cut else "c", "KeyX" if cut else "KeyC", MOD, None, 88 if cut else 67, ["cut" if cut else "copy"])


def paste(t, a, values=False):
    t.front(); sel(t, a)
    t.ev("document.querySelectorAll('.toast').forEach(function(e){e.remove()}); 1")
    t.key("v", "KeyV", MOD | (SHIFT if values else 0), None, 86, ["paste"])
    t.ev("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))")


def inp(t, a):
    return t.ev(f"(function(){{const p=OX.parseAddr('{a}'); return OX.app.sheet.getInput(p.r,p.c);}})()")


def val(t, a):
    return t.ev(f"(function(){{const p=OX.parseAddr('{a}'); const v=OX.app.sheet.getValue(p.r,p.c); return v && v.code ? v.code : v;}})()")


# A sheet of each workbook with cells: {address: input}; extra sheets likewise.
SETUP = """(function(spec){
  const wb = OX.app.wb;
  wb.tx('setup', function(){
    Object.keys(spec).forEach(function(name){
      const sh = wb.getSheet(name) || wb.addSheet(name);
      Object.keys(spec[name]).forEach(function(a){ const p = OX.parseAddr(a); wb.setInput(sh, p.r, p.c, spec[name][a]); });
    });
  });
  OX.app.renderTabs(); OX.app.grid.requestRender(); return 1; })(%s)"""

with Chrome(INDEX, port=9482 if WIN else 9481) as a:
    boot(a)
    b = a.new_tab(INDEX)
    boot(b)
    check("two pages, two apps", [a.ev("!!OX.app"), b.ev("!!OX.app"), a.ev("document.querySelector('.dialog') === null"), b.ev("document.querySelector('.dialog') === null")], [True, True, True, True])

    # workbook A: formulas reading its own cells, a sheet B doesn't have (Data), a sheet both have (Lookup)
    a.ev(SETUP % json.dumps({
        "Sheet1": {"A1": "5", "A2": "7", "B1": "=A1*2", "B2": "=$A$1+A2", "C1": "=SUM(A1:A2)", "D1": "=Data!A1+1", "E1": "=Lookup!$A$1*3", "F1": "hdr"},
        "Data": {"A1": "100"}, "Lookup": {"A1": "1"}}))
    a.ev("(function(){ const wb = OX.app.wb, sh = OX.app.sheet; OX.Ops.applyStyle(wb, sh, {r1:0,c1:5,r2:0,c2:5}, {b:true, fill:'#FFFF00'});"
         " OX.Ops.merge(wb, sh, {r1:0,c1:6,r2:0,c2:7}, 'merge'); wb.tx('n', function(){ wb.setNote(sh, 0, 0, 'five'); });"
         " sh.condFormats.push({ranges: [{r1:0,c1:0,r2:1,c2:0}], type: 'expression', f1: 'A1>6', style: {i: true}}); return 1; })()")
    check("A computes", [val(a, "B1"), val(a, "B2"), val(a, "D1"), val(a, "E1")], [10, 12, 101, 3])
    # workbook B: Sheet1 and its own Lookup (different data), no Data
    b.ev(SETUP % json.dumps({"Sheet1": {"Z1": "x"}, "Lookup": {"A1": "10"}}))

    # ---------- copy A1:H2 in A, paste at B3 in B (one row down two, one column right) ----------
    copy(a, "A1:H2")
    check("A: copy marquee", a.ev("!!OX.app.grid.copyRect"), True)
    paste(b, "B3")
    check("B: value cell", val(b, "B3"), 5)
    check("B: relative reference moved", [inp(b, "C3"), val(b, "C3")], ["=B3*2", 10])
    check("B: absolute reference kept, relative moved", [inp(b, "C4"), val(b, "C4")], ["=$A$1+B4", 7])
    check("B: range moved", [inp(b, "D3"), val(b, "D3")], ["=SUM(B3:B4)", 12])
    check("B: sheet B lacks -> #REF!", [inp(b, "E3"), val(b, "E3")], ["=#REF!+1", "#REF!"])
    check("B: sheet B has -> reads B's", [inp(b, "F3"), val(b, "F3")], ["=Lookup!$A$1*3", 30])
    check("B: toast names the missing sheet", b.ev("(document.querySelector('.toast')||{}).textContent || ''"),
          'This workbook has no sheet named "Data", so references to it are #REF!.')
    check("B: style came along", b.ev("JSON.stringify([!!(OX.app.sheet.styleAt(2,6)||{}).b, (OX.app.sheet.styleAt(2,6)||{}).fill])"), '[true,"#FFFF00"]')
    check("B: merge came along", b.ev("JSON.stringify(OX.app.sheet.merges.map(function(m){return OX.rangeAddr(m.r1,m.c1,m.r2,m.c2)}))"), '["H3:I3"]')
    check("B: note came along", b.ev("(OX.app.sheet.getCell(2,1)||{}).n"), "five")
    check("B: conditional format came along, its formula moved",
          b.ev("JSON.stringify(OX.app.sheet.condFormats.map(function(x){return [x.ranges.map(function(g){return OX.rangeAddr(g.r1,g.c1,g.r2,g.c2)}), x.f1]}))"), '[[["B3:B4"],"B3>6"]]')
    check("B: pasted range selected", b.ev("OX.rangeAddr(OX.app.range.r1,OX.app.range.c1,OX.app.range.r2,OX.app.range.c2)"), "B3:I4")
    b.ev("OX.app.undo(); 1")
    check("B: undo takes the paste back", [inp(b, "C3"), inp(b, "B3"), b.ev("OX.app.sheet.merges.length")], ["", "", 0])
    b.ev("OX.app.redo(); 1")
    check("B: redo", inp(b, "C3"), "=B3*2")

    # ---------- Paste Values (Ctrl/Cmd+Shift+V) of the same copy: what A showed ----------
    paste(b, "B10", values=True)
    check("B: values pasted, not formulas", [val(b, "C10"), inp(b, "C10"), val(b, "E10"), inp(b, "E10")], [10, "10", 101, "101"])

    # ---------- a cut in A pastes as a copy in B: A keeps its cells ----------
    copy(a, "B1", cut=True)
    paste(b, "K1")
    check("B: cut pastes as a copy (references moved)", inp(b, "K1"), "=J1*2")
    check("A: cut cell still there", inp(a, "B1"), "=A1*2")

    # ---------- within A, cut and paste is still a move ----------
    copy(a, "B2", cut=True)
    paste(a, "B6")
    check("A: move within the workbook keeps references", [inp(a, "B6"), inp(a, "B2")], ["=$A$1+A2", ""])
    copy(a, "B1")
    paste(a, "B8")
    check("A: copy within the workbook", inp(a, "B8"), "=A8*2")

    # ---------- the other way: copy in B, paste in A ----------
    copy(b, "D3")
    paste(a, "D10")
    check("A: B's copy pastes with its formula", [inp(a, "D10"), a.ev("OX.app.clip === null && OX.app.grid.copyRect === null")], ["=SUM(B10:B11)", True])

    # ---------- other applications, and clipboard data this version doesn't read ----------
    synth = """(function(types){ OX.app.focusGrid(); const dt = new DataTransfer(); Object.keys(types).forEach(function(k){ dt.setData(k, types[k]); });
      document.getElementById('keysink').dispatchEvent(new ClipboardEvent('paste', {clipboardData: dt, bubbles: true, cancelable: true})); return 1; })(%s)"""
    sel(b, "M1"); b.ev(synth % json.dumps({"text/plain": "1\t=1+1"}))
    check("B: text from another application", [val(b, "M1"), inp(b, "N1")], [1, "=1+1"])
    sel(b, "M2"); b.ev(synth % json.dumps({"text/plain": "plain", "application/x-kanakku-clip+json": json.dumps({"kanakku": 2, "rows": [[{"f": "A1"}]]})}))
    check("B: a newer format falls back to the text", inp(b, "M2"), "plain")
    hostile = {"kanakku": 1, "id": "x.1", "book": "x", "rect": {"r1": 0, "c1": 0, "r2": 0, "c2": 0},
               "rows": [[{"f": "B1+1", "s": 0, "n": {"no": 1}}]], "styles": [{"b": True, "__proto__": {"polluted": 1}}], "merges": [{"r1": 0, "c1": 0, "r2": 5, "c2": 5}]}
    sel(b, "M4"); b.ev(synth % json.dumps({"text/plain": "?", "application/x-kanakku-clip+json": json.dumps(hostile)}))
    check("B: odd clipboard data keeps only what a copy holds",
          [inp(b, "M4"), b.ev("!!OX.app.sheet.styleAt(3,12).b"), b.ev("({}).polluted === undefined && (OX.app.sheet.getCell(3,12).n === undefined)"), b.ev("OX.app.sheet.merges.length")],
          ["=N4+1", True, True, 1])

print(f"{sum(results)}/{len(results)} passed")
sys.exit(0 if all(results) else 1)
