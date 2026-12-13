"""Command search palette, driven with real keystrokes."""
import os, sys, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cdp import Chrome
root = sys.argv[1]
ok = []
def wait_for(c, expr, timeout=3.0):
    t0 = time.time()
    while time.time() - t0 < timeout:
        if c.ev(expr): return True
        time.sleep(0.05)
    return False
def check(name, got, want):
    ok.append(got == want); print(("PASS " if got == want else "FAIL ") + name + ("" if got == want else f"  got={got!r} want={want!r}"))
with Chrome(os.path.join(root, 'index.html'), port=9353) as c:
    c.wait_ready()
    c.ev("OX.app.grid.select(2,1); OX.app.focusGrid(); 1")
    c.key("q", "KeyQ", 1, None, 81); wait_for(c, "document.activeElement && document.activeElement.classList.contains('cmd-input')")
    check("alt+q opens palette", c.ev("!!document.querySelector('.cmd-palette')"), True)
    c.typ("freez")
    check("fuzzy finds freeze", c.ev("document.querySelector('.cmd-item.sel .cmd-label').textContent"), "Freeze Panes")
    c.key("Enter", "Enter", 0, "\r", 13); time.sleep(0.2)
    check("command ran", c.ev("OX.app.sheet.freezeRows + ',' + OX.app.sheet.freezeCols"), "2,1")
    c.key("q", "KeyQ", 1, None, 81); wait_for(c, "document.activeElement && document.activeElement.classList.contains('cmd-input')"); c.typ("b12"); c.key("Enter", "Enter", 0, "\r", 13); time.sleep(0.2)
    check("go to reference", c.ev("OX.addr(OX.app.sel.active.r, OX.app.sel.active.c)"), "B12")
    c.key("q", "KeyQ", 1, None, 81); wait_for(c, "document.activeElement && document.activeElement.classList.contains('cmd-input')"); c.typ("convert to percentage")
    check("natural language", c.ev("document.querySelector('.cmd-item.sel .cmd-label').textContent") in ("Percent Style", "Number Format: Percentage"), True)
    c.key("Escape", "Escape", 0, None, 27); time.sleep(0.2)
    check("escape closes", c.ev("!!document.querySelector('.cmd-palette')"), False)
    if c.ev("OX.isMac"): c.key("p", "KeyP", 4 | 8, None, 80)  # Cmd+Shift+P is the Mac's second way in
    else: c.key("q", "KeyQ", 1, None, 81)
    wait_for(c, "document.activeElement && document.activeElement.classList.contains('cmd-input')")
    check("mod+shift+p (Alt+Q off the Mac) opens", c.ev("!!document.querySelector('.cmd-palette')"), True)
    c.typ("remove dup"); 
    check("remove duplicates", c.ev("document.querySelector('.cmd-item.sel .cmd-label').textContent"), "Remove Duplicates…")
    c.key("Escape", "Escape", 0, None, 27); time.sleep(0.2)
    c.key("q", "KeyQ", 1, None, 81); wait_for(c, "document.activeElement && document.activeElement.classList.contains('cmd-input')"); c.typ("xlookup")
    check("function search", c.ev("document.querySelector('.cmd-item.sel .cmd-label').textContent"), "Insert function XLOOKUP")
    c.key("Enter", "Enter", 0, "\r", 13); time.sleep(0.2)
    check("function inserted", c.ev("OX.app.editor.active && OX.app.editor.text"), "=XLOOKUP(")
    c.key("Escape", "Escape", 0, None, 27); time.sleep(0.2)
    c.key("F6", "F6", 0, None, 117)
    check("F6 cycles to sheet tabs", c.ev("document.activeElement.classList.contains('sheet-tab')"), True)
    c.key("F6", "F6", 0, None, 117)
    check("F6 cycles to ribbon", c.ev("document.activeElement.classList.contains('rtab')"), True)
    check("live region announces", bool(c.ev("document.getElementById('a11y-status').textContent")), True)
print(f"{sum(ok)}/{len(ok)} passed")
