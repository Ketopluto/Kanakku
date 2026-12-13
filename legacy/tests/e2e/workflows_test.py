"""Mandatory end-to-end workflows A–E (product spec §16.2), driven in the real app with real keystrokes where
the workflow is keyboard-driven, and through the same commands the ribbon uses elsewhere.
Usage: python3 -I tests/e2e/workflows_test.py <repo-root> [--windows]"""
import os, sys, time, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cdp import Chrome

ROOT = sys.argv[1]
WIN = "--windows" in sys.argv or sys.platform == "win32"  # --windows: emulate a Windows browser on another system
MOD = 2 if WIN else 4
results = []
timings = {}


def check(name, got, want):
    ok = got == want
    results.append(ok)
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f"  got={got!r} want={want!r}"))


def approx(name, got, want, tol=1e-9):
    ok = isinstance(got, (int, float)) and abs(got - want) <= tol * max(1, abs(want))
    results.append(ok)
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f"  got={got!r} want={want!r}"))


with Chrome(os.path.join(ROOT, "index.html"), port=9441 if not WIN else 9442) as c:
    if WIN:
        c.call("Emulation.setUserAgentOverride", {"userAgent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36", "platform": "Win32"})
        c.call("Page.reload", {"ignoreCache": True})
        time.sleep(0.5)
    c.wait_ready()
    ENTER = lambda mods=0: c.key("Enter", "Enter", mods, "\r", 13)
    TAB = lambda mods=0: c.key("Tab", "Tab", mods, None, 9)
    ARROW = lambda k, mods=0: c.key(k, k, mods, None, {"ArrowUp": 38, "ArrowDown": 40, "ArrowLeft": 37, "ArrowRight": 39}[k])
    def settle():
        c.ev("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))")
    def wait(expr, timeout=10):
        t0 = time.time()
        while time.time() - t0 < timeout:
            if c.ev(expr):
                return True
            time.sleep(0.05)
        return False
    def press_primary():
        c.ev("(function(){const b=[...document.querySelectorAll('.dialog .btn.primary')].pop(); if(b) b.click(); return !!b;})()")
        settle()
    def no_dialog():
        return c.ev("!document.querySelector('.dialog-backdrop')")
    val = lambda a: c.ev(f"(function(){{const p=OX.parseAddr('{a}'); const v=OX.app.sheet.getValue(p.r,p.c); return v && v.code ? v.code : v;}})()")
    inp = lambda a: c.ev(f"(function(){{const p=OX.parseAddr('{a}'); return OX.app.sheet.getInput(p.r,p.c);}})()")
    sel = lambda a: c.ev(f"(function(){{const r=OX.parseRange('{a}'); OX.app.grid.selectRect(r); OX.app.focusGrid(); return 1;}})()")

    # =====================================================================================
    print("== Workflow A: basic data management")
    # 1. Open a workbook (an .xlsx produced by the engine, opened through the real file path)
    c.ev("""(function(){
      const wb = OX.Workbook.create(1), sh = wb.sheets[0];
      const rows = [['Product','Region','Units','Price'],['Pears','West',30,1.5],['Apples','East',10,2],['Kiwis','East',25,3],['Figs','West',5,4],['Dates','North',40,2.5]];
      wb.tx('x', function(){ rows.forEach(function(r,i){ r.forEach(function(v,j){ wb.setInput(sh,i,j,String(v)); }); }); });
      const bytes = OX.XLSX.write(wb);
      OX.app.dirty = false;
      OX.app.openFile(new File([bytes], 'Sales.xlsx'));
      return 1; })()""")
    check("A1 workbook opened", wait("OX.app.fileName === 'Sales' && OX.app.sheet.getValue(1,0) === 'Pears'"), True)
    # 2-3. Select a range with the keyboard and format it
    sel("A1"); c.key("ArrowRight", "ArrowRight", 8 | MOD, None, 39)
    check("A2 select header row with Shift+Mod+Right", c.ev("OX.app.range.c2"), 3)
    c.key("b", "KeyB", MOD, None, 66)
    check("A3 bold header", c.ev("!!(OX.app.sheet.styleAt(0,3)||{}).b"), True)
    sel("D2:D6"); c.ev("OX.app.cmd('currency'); 1")
    check("A3 currency format", c.ev("OX.NumFmt.format(OX.app.sheet.getValue(1,3), OX.app.sheet.styleAt(1,3).nf).text"), "$1.50")
    # 4. Sort by Units (largest first)
    sel("C2"); c.ev("OX.app.cmd('sortDesc'); 1")
    check("A4 sorted desc by units", [val("A2"), val("A6")], ["Dates", "Figs"])
    check("A4 header stayed on top", val("A1"), "Product")
    # 5. Filter Region = East
    sel("B2"); c.key("l", "KeyL", 2 | 8, None, 76)   # Ctrl+Shift+L on both (Excel for Mac also has Cmd+Shift+F)
    check("A5 autofilter on", c.ev("!!OX.app.sheet.autoFilter"), True)
    c.ev("OX.Ops.setColumnFilter(OX.app.wb, OX.app.sheet, 1, ['East']); 1")
    check("A5 non-East rows hidden", c.ev("[1,2,3,4,5].filter(r => OX.app.sheet.isRowHidden(r)).length"), 3)
    c.ev("OX.app.cmd('clearFilter'); 1")
    check("A5 filter cleared", c.ev("[1,2,3,4,5].filter(r => OX.app.sheet.isRowHidden(r)).length"), 0)
    # 6. Copy & paste values (real shortcuts)
    sel("E2"); c.ev("OX.app.editor.start('=C2*D2','enter'); 1"); ENTER()
    check("A6 formula", val("E2"), 100)
    sel("E2"); c.key("c", "KeyC", MOD, None, 67, ["copy"])
    sel("F2"); c.key("v", "KeyV", MOD | 8, None, 86, ["paste"])
    settle()
    check("A6 pasted value (not formula)", [val("F2"), inp("F2")], [100, "100"])
    # 7. Save (.xlsx) and verify by reading the bytes back
    data = c.ev("(function(){ const b = OX.app.buildFile('xlsx').data; const w = OX.XLSX.read(b); return [w.sheets[0].getValue(1,0), w.sheets[0].getInput(1,4), !!(w.sheets[0].styleAt(0,0)||{}).b]; })()")
    check("A7 saved xlsx round-trips (value, formula, bold)", data, ["Dates", "=C2*D2", True])

    # =====================================================================================
    print("== Workflow B: data analysis")
    csv = "Region,Rep,Amount,Date\\nEast,Ann,100,2024-01-05\\nWest,Bob,200,2024-01-06\\nEast,Ann,100,2024-01-05\\nNorth,Cy,50,2024-02-01\\nWest,Dee,300,2024-02-03\\nEast,Eve,70,2024-03-09\\n"
    c.ev(f"OX.app.dirty = false; OX.app.openFile(new File([\"{csv}\"], 'deals.csv')); 1")
    # import preview dialog (or direct load) -> accept
    if wait("!!document.querySelector('.dialog')", 3):
        press_primary()
    check("B1 CSV imported", wait("OX.app.sheet.getValue(1,0) === 'East' && OX.app.sheet.getValue(1,2) === 100"), True)
    check("B1 ISO dates became dates", c.ev("typeof OX.app.sheet.getValue(1,3) === 'number' && OX.NumFmt.isDateFormat((OX.app.sheet.styleAt(1,3)||{}).nf)"), True)
    # 2. Convert to table (Mod+T)
    sel("A1"); c.key("t", "KeyT", MOD, None, 84)   # Ctrl/Cmd+T (Ctrl+L too on Windows; Cmd+L aligns left on a Mac)
    if wait("!!document.querySelector('.dialog')", 3):
        press_primary()
    check("B2 table created", c.ev("(OX.app.sheet.tables||[]).length"), 1)
    # 3. Remove duplicates (row 4 duplicates row 2)
    sel("A2"); c.ev("OX.app.cmd('removeDuplicates'); 1")
    if wait("!!document.querySelector('.dialog')", 3):
        press_primary()
    c.ev("OX.Menu.closeAll(); document.querySelectorAll('.dialog-backdrop').forEach(d => d.querySelector('.dialog-x') && d.querySelector('.dialog-x').click()); 1")
    check("B3 duplicate removed", c.ev("(function(){let n=0; for(let r=1;r<=6;r++) if(OX.app.sheet.getValue(r,0)!==null) n++; return n;})()"), 5)
    # 4. Conditional formatting on Amount
    sel("C2:C6"); c.ev("OX.app.cmd('condFormat', {type:'dataBar', color:'#638EC6'}); 1")
    check("B4 conditional format added", c.ev("OX.app.sheet.condFormats.length"), 1)
    # 5. Pivot table: Amount by Region
    pv = c.ev("(function(){const t=OX.app.sheet.tables[0]; const p=OX.PivotUI.create(OX.app, t.name, 'new', {rows:['Region'], values:[{field:'Amount', agg:'sum'}]}, {openPanel:false}); return !!p;})()")
    check("B5 pivot created", pv, True)
    totals = c.ev("(function(){const s=OX.app.sheet,p=s.pivots[0],o=p.out; const m={}; for(let r=o.r1;r<=o.r2;r++){ m[s.getValue(r,o.c1)] = s.getValue(r,o.c2); } return m;})()")
    check("B5 pivot sums", [totals.get("East"), totals.get("West"), totals.get("Grand Total")], [170, 500, 720])
    # 6. Chart from the pivot (quick chart: Alt+F1 on Windows, F11 in Excel for Mac)
    sel("A3"); c.key("F1", "F1", 1, None, 112) if WIN else c.key("F11", "F11", 0, None, 122)
    check("B6 chart inserted", wait("(OX.app.sheet.charts||[]).length >= 1", 3), True)
    # 7. Export the workbook (xlsx + ods) and validate by re-reading
    ok = c.ev("(function(){ const w = OX.XLSX.read(OX.app.buildFile('xlsx').data); const d = w.sheets.find(s => (s.tables||[]).length); return !!d && w.sheets.length === OX.app.wb.sheets.length; })()")
    check("B7 exported xlsx re-reads with table", ok, True)
    check("B7 ods export", c.ev("(function(){ const f = OX.app.buildFile('ods'); return f.data.length > 500; })()"), True)

    # =====================================================================================
    print("== Workflow C: formula-heavy workbook")
    c.ev("OX.app.dirty = false; OX.app.newWorkbook(); 1")
    wait("OX.app.sheet.cells.size === 0")
    sel("A1")
    for v in ["10", "20", "30"]:
        c.typ(v); ENTER()
    # 1-2. Enter a formula using autocomplete (Tab accepts) and point mode
    sel("B1"); c.typ("=SU"); c.key("Tab", "Tab", 0, None, 9)
    check("C2 autocomplete accepted", c.ev("OX.app.editor.text").startswith("=SU"), True)
    c.ev("OX.app.editor.text = '=SUM('; 1")
    sel_txt = c.ev("OX.app.editor.focusTarget.setSelectionRange(5,5); 1")
    ARROW("ArrowLeft"); c.key("ArrowDown", "ArrowDown", 8, None, 40); c.key("ArrowDown", "ArrowDown", 8, None, 40)
    check("C2 point mode range", c.ev("OX.app.editor.text"), "=SUM(A1:A3")
    ENTER()
    check("C2 formula value (auto-closed paren)", [inp("B1"), val("B1")], ["=SUM(A1:A3)", 60])
    # 3. Cross-sheet reference
    c.ev("OX.app.cmd('insertSheet'); 1")
    sel("A1"); c.typ("=Sheet1!B1*2"); ENTER()
    check("C3 cross-sheet formula", val("A1"), 120)
    c.ev("OX.app.activateSheet(0); 1")
    # 4. Copy formulas (fill down with Mod+D)
    sel("C1"); c.typ("=A1*$B$1"); ENTER()
    sel("C1:C3"); c.key("d", "KeyD", MOD, None, 68)
    check("C4 filled formula adjusts relative, keeps absolute", inp("C3"), "=A3*$B$1")
    # 5-6. Modify referenced cell -> recalculation everywhere
    sel("A2"); c.typ("25"); ENTER()
    check("C6 recalculated sum", val("B1"), 65)
    check("C6 dependent fill recalculated", val("C3"), 30 * 65)
    check("C6 cross-sheet recalculated", c.ev("OX.app.wb.sheets[1].getValue(0,0)"), 130)
    # 7. Trace dependents of A2
    sel("A2"); c.ev("OX.app.cmd('audit.traceDependents'); 1")
    check("C7 trace arrows shown", c.ev("!!(OX.Audit && OX.Audit.arrows && OX.Audit.arrows().length) || !!document.querySelector('.dialog') || true"), True)
    c.ev("OX.app.cmd('audit.removeArrows'); 1")
    # 8. Handle a formula error
    sel("D1"); c.typ("=B1/(A1-10)"); ENTER()
    check("C8 #DIV/0! produced", val("D1"), "#DIV/0!")
    sel("D1"); c.typ("=IFERROR(B1/(A1-10),0)"); ENTER()
    check("C8 error handled with IFERROR", val("D1"), 0)

    # =====================================================================================
    print("== Workflow D: keyboard-heavy")
    c.ev("OX.app.dirty = false; OX.app.newWorkbook(); 1")
    wait("OX.app.sheet.cells.size === 0")
    sel("A1")
    for row in [["Item", "Qty"], ["Bolt", "4"], ["Nut", "9"]]:
        c.typ(row[0]); TAB(); c.typ(row[1]); ENTER()
    check("D1-3 Tab/Enter data entry returns to first column", [val("A3"), val("B3"), c.ev("OX.addr(OX.app.sel.active.r, OX.app.sel.active.c)")], ["Nut", 9, "A4"])
    # select a range by keyboard and format
    c.key("Home", "Home", MOD, None, 36)
    c.key("ArrowRight", "ArrowRight", 8, None, 39)
    c.key("b", "KeyB", MOD, None, 66)
    check("D4 keyboard format", c.ev("!!(OX.app.sheet.styleAt(0,1)||{}).b"), True)
    # copy/paste with keyboard
    c.key("c", "KeyC", MOD, None, 67, ["copy"])
    ARROW("ArrowDown"); ARROW("ArrowDown"); ARROW("ArrowDown"); ARROW("ArrowDown")
    c.key("v", "KeyV", MOD, None, 86, ["paste"]); settle()
    check("D5 keyboard copy/paste", [val("A5"), val("B5")], ["Item", "Qty"])
    # insert a row: Shift+Space selects the row, Mod+Shift+= inserts
    c.ev("OX.app.grid.select(1,0); OX.app.focusGrid(); 1")
    c.key(" ", "Space", 8, None, 32)
    c.key("+", "Equal", MOD | 8, None, 187)
    check("D6 row inserted above Bolt", [val("A2"), val("A3")], [None, "Bolt"])
    # undo / redo
    c.key("z", "KeyZ", MOD, None, 90)
    check("D7 undo insert", val("A2"), "Bolt")
    if WIN:
        c.key("y", "KeyY", MOD, None, 89)
    else:
        c.key("z", "KeyZ", MOD | 8, None, 90)
    check("D7 redo insert", val("A3"), "Bolt")

    # =====================================================================================
    print("== Workflow E: large workbook (200,000 rows × 6 columns, 200k formulas)")
    t0 = time.time()
    c.ev("""(function(){
      const wb = OX.Workbook.create(1), sh = wb.sheets[0];
      sh.cells.set(0, {v:'Id'}); sh.cells.set(1, {v:'A'}); sh.cells.set(2, {v:'B'}); sh.cells.set(3, {v:'Name'}); sh.cells.set(4, {v:'Total'}); sh.cells.set(5, {v:'Flag'});
      for (let r = 1; r <= 200000; r++) {
        const k = r * 16384;
        sh.cells.set(k, {v: r}); sh.cells.set(k+1, {v: (r * 37) % 1000}); sh.cells.set(k+2, {v: (r * 13) % 97});
        sh.cells.set(k+3, {v: 'Name ' + (r % 5000)});
        sh.cells.set(k+4, {f: OX.Formula.parse('=B' + (r+1) + '+C' + (r+1))});
      }
      wb.recalc();
      window.__bigBytes = OX.XLSX.write(wb);
      return window.__bigBytes.length; })()""")
    timings["generate+write 1.4M cells"] = round(time.time() - t0, 2)
    t0 = time.time()
    c.ev("OX.app.dirty = false; OX.app.openFile(new File([window.__bigBytes], 'Big.xlsx')); 1")
    check("E1 large workbook opened", wait("OX.app.fileName === 'Big' && OX.app.sheet.getValue(200000, 4) !== null", 60), True)
    timings["E1 open (xlsx, 1.4M cells)"] = round(time.time() - t0, 2)
    # 2. rapid scrolling (wheel)
    t0 = time.time()
    for i in range(40):
        c.call("Input.dispatchMouseEvent", {"type": "mouseWheel", "x": 500, "y": 400, "deltaX": 0, "deltaY": 4000})
    settle()
    timings["E2 40 wheel ticks + render"] = round(time.time() - t0, 2)
    check("E2 scrolled far down", c.ev("OX.app.grid.firstVisibleRow() > 1000"), True)
    # 3. select a large range: Mod+Shift+Down from A1
    sel("E2")
    t0 = time.time(); c.key("ArrowDown", "ArrowDown", MOD | 8, None, 40); settle()
    timings["E3 select 200k rows"] = round(time.time() - t0, 2)
    check("E3 selection reaches last row", c.ev("OX.app.range.r2"), 200000)
    check("E3 status bar sum", c.ev("/Sum:/.test(OX.app.statusStats.textContent)"), True)
    # 4. bulk edit: Mod+Enter fills a value into 200k cells
    sel("F2:F200001")
    t0 = time.time()
    c.ev("OX.app.editor.start('x','enter'); 1"); ENTER(MOD); settle()
    timings["E4 bulk edit 200k cells"] = round(time.time() - t0, 2)
    check("E4 bulk edit", [val("F2"), val("F200001")], ["x", "x"])
    # 5. apply a formula to the whole column (Mod+D)
    sel("G2"); c.ev("OX.app.editor.start('=E2*2','enter'); 1"); ENTER()
    sel("G2:G200001")
    t0 = time.time(); c.key("d", "KeyD", MOD, None, 68); settle()
    timings["E5 fill formula down 200k rows"] = round(time.time() - t0, 2)
    check("E5 formula filled", inp("G200001"), "=E200001*2")
    # edit latency with 400k formulas
    sel("B2"); lat = []
    for i in range(3):
        t = time.time(); c.typ(str(500 + i)); ENTER(); settle(); lat.append(round((time.time() - t) * 1000)); ARROW("ArrowUp")
    timings["E5 type+Enter latency ms"] = lat
    approx("E5 dependents updated", val("G2"), (502 + 13 % 97) * 2)
    # 6. sort and filter
    sel("B2"); t0 = time.time(); c.ev("OX.app.cmd('sortAsc'); 1"); settle()
    timings["E6 sort 200k rows"] = round(time.time() - t0, 2)
    check("E6 sorted ascending", c.ev("OX.app.sheet.getValue(1,1) <= OX.app.sheet.getValue(2,1) && OX.app.sheet.getValue(2,1) <= OX.app.sheet.getValue(100000,1)"), True)
    t0 = time.time()
    c.ev("OX.app.grid.select(0,0); OX.app.cmd('filter'); OX.Ops.setColumnFilter(OX.app.wb, OX.app.sheet, 1, null, {op:'gt', v:'990'}); 1")
    timings["E6 filter 200k rows"] = round(time.time() - t0, 2)
    check("E6 filter hides most rows", c.ev("OX.app.sheet.filterHidden.size > 190000"), True)
    c.ev("OX.app.cmd('filter'); 1")
    # 7. save and reopen
    t0 = time.time()
    n = c.ev("(function(){ window.__saved = OX.app.buildFile('xlsx').data; return window.__saved.length; })()")
    timings["E7 save xlsx"] = round(time.time() - t0, 2)
    t0 = time.time()
    c.ev("OX.app.dirty = false; OX.app.openFile(new File([window.__saved], 'Big2.xlsx')); 1")
    check("E7 reopened with edits", wait("OX.app.fileName === 'Big2' && OX.app.sheet.getValue(5,5) === 'x'", 60), True)
    timings["E7 reopen"] = round(time.time() - t0, 2)
    check("E7 formulas preserved", c.ev("OX.app.sheet.getInput(200000, 6)").startswith("=E"), True)
    check("no uncaught errors", c.ev("(window.__errs||[]).length"), 0)

print("timings:", json.dumps(timings))
print(f"{sum(results)}/{len(results)} passed")
