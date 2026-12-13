"""Excel tables + Flash Fill end to end, with real key events: Ctrl/Cmd+T create, auto-expansion, calculated
column, totals row, table filter, Flash Fill (Ctrl/Cmd+E) and undo of each.
Run: python3 -I tests/e2e/tables_test.py "$PWD" [--windows] [--shots DIR]"""
import base64, os, sys, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cdp import Chrome

root = sys.argv[1]
WINDOWS = "--windows" in sys.argv or sys.platform == "win32"  # --windows: emulate a Windows browser on another system
SHOTS = sys.argv[sys.argv.index("--shots") + 1] if "--shots" in sys.argv else None
MOD = 2 if WINDOWS else 4
ok = []


def check(name, got, want):
    ok.append(got == want)
    print(("PASS " if got == want else "FAIL ") + name + ("" if got == want else f"  got={got!r} want={want!r}"))


with Chrome(os.path.join(root, "index.html"), port=9372 if WINDOWS else 9371) as c:
    c.wait_ready()
    if WINDOWS:
        c.call("Emulation.setUserAgentOverride", {"userAgent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36", "platform": "Win32"})
        c.call("Page.reload", {"ignoreCache": True})
        time.sleep(1.0)
        c.wait_ready()
    c.ev("OX.app.newWorkbook && OX.app.newWorkbook(); 1")
    time.sleep(0.3)

    def enter(): c.key("Enter", "Enter", 0, "\r", 13); time.sleep(0.05)
    def tab(): c.key("Tab", "Tab", 0, None, 9); time.sleep(0.05)
    def undo(): c.key("z", "KeyZ", MOD, None, 90); time.sleep(0.15)
    def val(a): return c.ev(f"(function(){{var p=OX.parseAddr('{a}');var v=OX.app.sheet.getValue(p.r,p.c);return v instanceof OX.FormulaError?v.code:v;}})()")
    def inp(a): return c.ev(f"(function(){{var p=OX.parseAddr('{a}');return OX.app.sheet.getInput(p.r,p.c);}})()")
    def ref(): return c.ev("(function(){var t=OX.app.sheet.tables[0];return t?OX.rangeAddr(t.ref.r1,t.ref.c1,t.ref.r2,t.ref.c2):null;})()")
    def goto(a): c.ev(f"(function(){{var p=OX.parseAddr('{a}');OX.app.grid.select(p.r,p.c);OX.app.focusGrid();}})()"); time.sleep(0.05)
    def row(*cells):
        for i, v in enumerate(cells):
            c.typ(v)
            if i < len(cells) - 1: tab()
        enter()

    # type a small list (Tab across, Enter returns to the first column like Excel)
    goto("A1")
    row("Item", "Qty", "Price")
    goto("A2"); row("Apple", "3", "2")
    goto("A3"); row("Pear", "5", "1")
    goto("A4"); row("Plum", "2", "4")
    goto("B3")
    c.key("t", "KeyT", MOD, None, 84); time.sleep(0.3)
    check("ctrl/cmd+t opens Create Table", c.ev("!!document.querySelector('.dialog') && document.querySelector('.dialog-title').textContent"), "Create Table")
    check("range guessed", c.ev("document.querySelector('.dialog input[type=text]').value"), "=$A$1:$C$4")
    check("headers guessed", c.ev("document.querySelector('.dialog input[type=checkbox]').checked"), True)
    enter(); time.sleep(0.3)
    check("table created", ref(), "A1:C4")
    check("Table Design tab shown", c.ev("!!document.querySelector('.rtab[data-tab=tableDesign]:not([hidden])')"), True)
    check("table name in ribbon", c.ev("document.querySelector('.tbl-name').value"), "Table1")
    check("header styled by table style", c.ev("OX.app.sheet.displayStyle(0,0).fill"), "#4472C4")
    undo()
    check("undo create", ref(), None)
    c.key("y", "KeyY", MOD, None, 89); time.sleep(0.2)
    check("redo create", ref(), "A1:C4")

    # calculated column: type a header to the right (auto-expands), then a formula
    goto("D1"); c.typ("Total"); enter(); time.sleep(0.2)
    check("typing a header right of the table expands it", ref(), "A1:D4")
    check("auto-expansion chip", c.ev("!!document.querySelector('.tbl-chip')"), True)
    goto("D2"); c.typ("=[@Qty]*[@Price]"); enter(); time.sleep(0.2)
    check("calculated column filled", (val("D3"), val("D4"), inp("D4")), (5, 8, "=[@Qty]*[@Price]"))
    undo()
    check("undo calculated column keeps typed formula", (inp("D3"), val("D2")), ("", 6))
    c.key("y", "KeyY", MOD, None, 89); time.sleep(0.2)
    check("redo calculated column", val("D4"), 8)

    # auto-expansion when typing below; new row inherits the calculated column
    goto("A5"); c.typ("Kiwi"); tab(); c.typ("4"); tab(); c.typ("3"); enter(); time.sleep(0.2)
    check("typing below expands", ref(), "A1:D5")
    check("new row gets calculated column", (inp("D5"), val("D5")), ("=[@Qty]*[@Price]", 12))
    undo(); undo(); undo()
    check("undo values then expansion", (ref(), val("A5")), ("A1:D4", "Kiwi"))
    c.key("y", "KeyY", MOD, None, 89); c.key("y", "KeyY", MOD, None, 89); c.key("y", "KeyY", MOD, None, 89); time.sleep(0.2)
    check("redo expansion", (ref(), val("D5")), ("A1:D5", 12))

    # totals row via the ribbon check box
    goto("B2")
    c.ev("(function(){var l=[].slice.call(document.querySelectorAll('.rpanel[data-tab=tableDesign] .rcheck')).find(function(x){return /Total Row/.test(x.textContent)});l.querySelector('input').click();})()")
    time.sleep(0.2)
    check("totals row added", (ref(), val("A6"), inp("D6"), val("D6")), ("A1:D6", "Total", "=SUBTOTAL(109,[Total])", 6 + 5 + 8 + 12))
    goto("B6"); c.key("ArrowDown", "ArrowDown", 1, None, 40); time.sleep(0.2)
    check("alt+down opens totals menu", c.ev("!!document.querySelector('.menu') && /Average/.test(document.querySelector('.menu').textContent)"), True)
    c.ev("[].slice.call(document.querySelectorAll('.menu .menu-item')).find(function(x){return x.textContent.indexOf('Average')>=0}).click()"); time.sleep(0.2)
    check("totals average", (inp("B6"), val("B6")), ("=SUBTOTAL(101,[Qty])", 3.5))
    undo()
    check("undo totals function", inp("B6"), "")

    # table filter: Alt+Down on a header cell, uncheck a value, OK
    goto("A1"); c.key("ArrowDown", "ArrowDown", 1, None, 40); time.sleep(0.3)
    check("filter menu opens", c.ev("!!document.querySelector('.filter-pop')"), True)
    c.ev("(function(){var l=[].slice.call(document.querySelectorAll('.filter-pop .filter-list label'));l.forEach(function(x){var cb=x.querySelector('input');if(/Pear|Plum/.test(x.textContent))cb.click();});})()")
    c.ev("[].slice.call(document.querySelectorAll('.filter-pop .btn.primary'))[0].click()"); time.sleep(0.2)
    check("rows filtered", c.ev("[2,3].map(function(r){return OX.app.sheet.isRowHidden(r)}).join()"), "true,true")
    check("totals ignore filtered rows", val("D6"), 6 + 12)
    check("filter button shows active", c.ev("!!OX.app.sheet.tables[0].filters[0]"), True)
    if SHOTS:
        os.makedirs(SHOTS, exist_ok=True)
        for theme in ("light", "dark"):
            c.ev(f"localStorage.setItem('opensheet.theme','{theme}'); OX.app.applyTheme(); OX.app.grid.requestRender(); 1"); time.sleep(0.4)
            open(os.path.join(SHOTS, f"table_{theme}.png"), "wb").write(base64.b64decode(c.call("Page.captureScreenshot", {"format": "png"})["result"]["data"]))
        c.ev("localStorage.setItem('opensheet.theme','light'); OX.app.applyTheme(); 1")
    undo()
    check("undo filter", c.ev("OX.app.sheet.filterHidden.size"), 0)

    # Flash Fill: first names in column F
    goto("H1"); c.typ("Name"); tab(); c.typ("First"); enter()
    goto("H2"); c.typ("John Smith"); tab(); c.typ("John"); enter()
    for i, n in enumerate(["Mary Jones", "Ada Lovelace", "Alan Turing"]):
        goto(f"H{3 + i}"); c.typ(n); enter()
    goto("I3")
    c.key("e", "KeyE", 2, None, 69); time.sleep(0.3)   # Flash Fill is Ctrl+E on both (Cmd+E centers on a Mac)
    check("ctrl/cmd+e shows Flash Fill preview", c.ev("document.querySelector('.dialog-title') && document.querySelector('.dialog-title').textContent"), "Flash Fill")
    if SHOTS:
        open(os.path.join(SHOTS, "flashfill_light.png"), "wb").write(base64.b64decode(c.call("Page.captureScreenshot", {"format": "png"})["result"]["data"]))
    enter(); time.sleep(0.2)
    check("flash fill applied", (val("I3"), val("I4"), val("I5")), ("Mary", "Ada", "Alan"))
    undo()
    check("undo flash fill", val("I4"), None)

    # filter dropdown via mouse on the header button
    c.ev("OX.app.wb.tx('x',function(){}); 1")
    pos = c.ev("(function(){var g=OX.app.grid,rc=g.cellRectScreen(0,1,0,1),b=g.scroller.getBoundingClientRect();return [b.left+rc.x+rc.w-8,b.top+rc.y+rc.h-8];})()")
    for t in ("mousePressed", "mouseReleased"):
        c.call("Input.dispatchMouseEvent", {"type": t, "x": pos[0], "y": pos[1], "button": "left", "clickCount": 1})
    time.sleep(0.3)
    check("click on header button opens filter menu", c.ev("!!document.querySelector('.filter-pop') && /Number Filters/.test(document.querySelector('.filter-pop').textContent)"), True)
    c.key("Escape", "Escape", 0, None, 27)
    errs = c.ev("(window.__errs||[]).length")
    check("command search finds tables", c.ev("OX.CommandRegistry.all().filter(function(d){return /Table|Flash/.test(d.label||'')}).length > 10"), True)

print(f"{sum(ok)}/{len(ok)} passed")
sys.exit(0 if all(ok) else 1)
