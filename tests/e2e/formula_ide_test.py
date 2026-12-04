"""Formula IDE + auditing, driven with real key and mouse events: syntax highlighting, Format Formula, error
tooltips and smart tag, Evaluate Formula steps, trace arrows on/off, Watch Window, Error Checking."""
import os, sys, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cdp import Chrome
root = sys.argv[1]
ok = []
def check(name, got, want):
    ok.append(got == want); print(("PASS " if got == want else "FAIL ") + name + ("" if got == want else f"  got={got!r} want={want!r}"))

ENTER = ("Enter", "Enter", 0, "\r", 13)
ESC = ("Escape", "Escape", 0, None, 27)

with Chrome(os.path.join(root, 'index.html'), port=9362) as c:
    c.wait_ready()
    c.ev("window.__errs=[]; window.addEventListener('error', e => __errs.push(String(e.message))); 1")
    def goto(a):
        c.ev(f"(function(){{var p=OX.parseAddr('{a}'); OX.app.grid.select(p.r,p.c); OX.app.onSelectionChange(); OX.app.focusGrid();}})(); 1")
    def enter(a, text):
        goto(a); c.typ(text); c.key(*ENTER); time.sleep(0.05)
    def palette(q):
        c.key("q", "KeyQ", 1, None, 81); time.sleep(0.1); c.typ(q); time.sleep(0.1); c.key(*ENTER); time.sleep(0.3)

    # ---- syntax highlighting in the in-cell editor ----
    goto("D1")
    c.typ("=SUM(A1:B2,1)+")
    time.sleep(0.1)
    check("cell editor gets transparent-text class", c.ev("OX.app.editor.ta.classList.contains('fx-hl-src')"), True)
    check("function span", c.ev("document.querySelector('.fx-hl-cell .fx-fn').textContent"), "SUM")
    check("reference coloured like grid highlight #1", c.ev("document.querySelector('.fx-hl-cell .fx-ref').style.getPropertyValue('--ref-c') === OX.REF_COLORS[0] && OX.app.grid.refHighlights[0].color === OX.REF_COLORS[0]"), True)
    check("number span", c.ev("document.querySelector('.fx-hl-cell .fx-num').textContent"), "1")
    check("overlay aligned with editor", c.ev("(function(){var a=OX.app.editor.ta.getBoundingClientRect(), b=document.querySelector('.fx-hl-cell').getBoundingClientRect(); return Math.abs(a.left-b.left)<1 && Math.abs(a.top-b.top)<1;})()"), True)
    check("formula bar highlighted too", c.ev("document.querySelector('.fx-hl-bar .fx-fn').textContent"), "SUM")
    c.key("Backspace", "Backspace", 0, None, 8)  # caret now right after ')'
    time.sleep(0.15)
    check("matching parens highlighted at caret", c.ev("document.querySelectorAll('.fx-hl-cell .fx-match').length"), 2)
    c.key(*ESC); time.sleep(0.05)
    goto("D1"); c.typ("=SUM((1"); time.sleep(0.1)
    check("unclosed parens indicated", c.ev("document.querySelectorAll('.fx-hl-cell .fx-unclosed').length"), 2)
    c.typ("))"); c.typ(")"); time.sleep(0.1)
    check("stray close paren flagged", c.ev("document.querySelectorAll('.fx-hl-cell .fx-unbalanced').length"), 1)
    c.key(*ESC); time.sleep(0.05)
    check("overlay hidden after cancel", c.ev("getComputedStyle(document.querySelector('.fx-hl-cell')).display"), "none")

    # ---- Format Formula (Alt/Option+Shift+F) ----
    goto("E1"); c.typ("=IF(SUM(A1:A2)>1,MAX(A1,A2),0)")
    c.key("F", "KeyF", 1 | 8, None, 70); time.sleep(0.2)
    check("formatted onto several lines in the formula bar", c.ev("OX.app.formulaInput.value.split('\\n').length > 2 && document.activeElement === OX.app.formulaInput"), True)
    check("formula bar expanded", c.ev("document.body.classList.contains('fb-expanded')"), True)
    c.key("F", "KeyF", 1 | 8, None, 70); time.sleep(0.1)
    check("toggles back to one line", c.ev("OX.app.formulaInput.value"), "=IF(SUM(A1:A2)>1,MAX(A1,A2),0)")
    c.key("F", "KeyF", 1 | 8, None, 70); time.sleep(0.1)
    c.key(*ENTER); time.sleep(0.1)
    check("formatted formula commits", c.ev("OX.app.sheet.getInput(0,4)"), "=IF(SUM(A1:A2)>1,MAX(A1,A2),0)")
    c.ev("document.body.classList.remove('fb-expanded'); OX.app.grid.resize(); 1")

    # ---- errors: tooltip, smart tag, did-you-mean ----
    enter("A1", "10")
    enter("B1", "=A1/A2")
    enter("C1", "=VLOKUP(1,A1:A2,1)")
    enter("F1", "'42")
    def hover(a):
        xy = c.ev(f"(function(){{var p=OX.parseAddr('{a}'), g=OX.app.grid, rc=g.cellRectScreen(p.r,p.c,p.r,p.c), b=g.scroller.getBoundingClientRect(); return [b.left+rc.x+rc.w/2, b.top+rc.y+rc.h/2];}})()")
        c.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": xy[0] - 30, "y": xy[1] + 200})
        time.sleep(0.05)
        c.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": xy[0], "y": xy[1]})
        time.sleep(0.6)
        return c.ev("(function(){var t=document.querySelector('.err-tip'); return t && t.style.display==='block' ? t.textContent : null;})()")
    tip = hover("B1") or ""
    check("#DIV/0! tooltip names the divisor", "divides by A2, which is empty" in tip, True)
    tip = hover("C1") or ""
    check("#NAME? tooltip suggests a function", "Did you mean VLOOKUP?" in tip, True)
    tip = hover("F1") or ""
    check("number stored as text tooltip", "Number stored as text" in tip, True)
    goto("B1")
    check("smart tag shown for error cell", c.ev("getComputedStyle(document.querySelector('.err-smarttag')).display"), "grid")
    c.key("F10", "F10", 1 | 8, None, 121); time.sleep(0.2)
    check("Alt+Shift+F10 opens error options", c.ev("Array.from(document.querySelectorAll('.menu .mi-label, .menu')).some(e => /Explain This Error/.test(e.textContent))"), True)
    c.key(*ESC); time.sleep(0.1)
    goto("F1")
    palette("convert to number")
    check("convert to number", c.ev("OX.app.sheet.getValue(0,5)"), 42)
    check("triangle gone after conversion", c.ev("OX.Audit.issueOf(OX.app.sheet.getCell(0,5))"), None)

    # ---- Evaluate Formula ----
    goto("B1")
    palette("evaluate formula")
    check("evaluate dialog open", c.ev("!!document.querySelector('.eval-dialog')"), True)
    check("first step underlines A1", c.ev("document.querySelector('.eval-dialog .eval-next').textContent"), "A1")
    c.key(*ENTER); time.sleep(0.1)
    check("step 1 -> 10/A2", c.ev("document.querySelector('.eval-dialog .eval-formula').textContent"), "=10/A2")
    c.key(*ENTER); time.sleep(0.1)
    check("step 2 -> 10/0", c.ev("document.querySelector('.eval-dialog .eval-formula').textContent"), "=10/0")
    c.key(*ENTER); time.sleep(0.1)
    check("result #DIV/0!", c.ev("document.querySelector('.eval-dialog .eval-formula').textContent"), "=#DIV/0!")
    check("button becomes Restart", c.ev("document.querySelector('.eval-dialog .btn.primary').textContent"), "Restart")
    c.key(*ESC); time.sleep(0.2)
    check("dialog closed", c.ev("!!document.querySelector('.eval-dialog')"), False)

    # ---- trace arrows ----
    enter("G1", "=B1+A1")
    goto("G1")
    palette("trace precedents")
    check("precedent arrows", c.ev("OX.Audit.ui.state.arrows.length"), 2)
    check("error source arrow is red", c.ev("OX.Audit.ui.state.arrows.some(a => a.err && a.from.c1 === 1)"), True)
    palette("trace precedents")
    check("second level traced", c.ev("OX.Audit.ui.state.arrows.length"), 4)
    goto("A1")
    palette("trace dependents")
    check("dependent arrows added (B1, C1, E1, G1)", c.ev("OX.Audit.ui.state.arrows.filter(a => a.kind === 'dep').map(a => OX.addr(a.to.r, a.to.c)).sort().join()"), "B1,C1,E1,G1")
    palette("remove arrows")
    check("arrows removed", c.ev("OX.Audit.ui.state.arrows.length"), 0)

    # ---- Watch Window ----
    goto("B1")
    palette("add watch")
    check("watch window open", c.ev("OX.Panels.isOpen('watch')"), True)
    check("watch shows value", c.ev("document.querySelector('.watch-table .watch-val').textContent"), "#DIV/0!")
    enter("A2", "4")
    check("watch value updates live", c.ev("document.querySelector('.watch-table .watch-val').textContent"), "2.5")
    palette("watch window")
    check("watch window toggles closed", c.ev("OX.Panels.isOpen('watch')"), False)

    # ---- Error Checking (workbook-wide) ----
    goto("A5")
    palette("error checking")
    check("error checking dialog lists C1", c.ev("document.querySelector('.ec-dialog .ec-head').textContent"), "Error in cell Sheet1!C1")
    check("explains the error", "VLOKUP" in (c.ev("document.querySelector('.ec-dialog .ec-msg').textContent") or ""), True)
    c.ev("Array.from(document.querySelectorAll('.ec-dialog .ec-actions .btn')).find(b => b.textContent === 'Ignore Error').click(); 1")
    time.sleep(0.2)
    check("ignored cell no longer flagged", c.ev("OX.Audit.issueOf(OX.app.sheet.getCell(0,2))"), None)
    check("check completes when no errors remain", c.ev("!document.querySelector('.ec-dialog') && /error check has completed/.test(document.querySelector('.dialog').textContent)"), True)
    c.key(*ENTER); time.sleep(0.1)
    check("ignore is undoable", c.ev("OX.app.undo(); OX.Audit.issueOf(OX.app.sheet.getCell(0,2))"), "error")
    check("no JS errors", c.ev("JSON.stringify(window.__errs)"), "[]")
print(f"{sum(ok)}/{len(ok)} passed")
sys.exit(0 if all(ok) else 1)
