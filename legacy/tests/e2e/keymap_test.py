"""Keyboard shortcuts (js/ui/keymap.js), with real (trusted) key events in headless Chrome.

1. Every shortcut the keymap runs, for this platform, is pressed in the grid (and in the cell editor where it
   applies) and must run its binding and command. Commands are recorded, not run, in this sweep.
2. The new commands behind the shortcuts are checked on a sheet: special selections, precedents and
   dependents, copy from above, repeat, names, F9 in a formula, argument names, End and F8 modes.

Usage: python3 -I tests/e2e/keymap_test.py <legacy dir> [--windows]
"""
import json, os, sys, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cdp import Chrome

root = sys.argv[1]
WINDOWS = "--windows" in sys.argv or sys.platform == "win32"  # --windows: emulate a Windows browser on another system
results = []


def check(name, got, want):
    ok = got == want
    results.append(ok)
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f"  got={got!r} want={want!r}"))


PUNCT = {";": "Semicolon", "'": "Quote", "`": "Backquote", "-": "Minus", "=": "Equal", "[": "BracketLeft", "]": "BracketRight",
         "\\": "Backslash", "/": "Slash", ".": "Period", ",": "Comma"}
SHIFTED = {"1": "!", "2": "@", "3": "#", "4": "$", "5": "%", "6": "^", "7": "&", "8": "*", "9": "(", "0": ")", "-": "_", "=": "+",
           "`": "~", ";": ":", "'": '"', "[": "{", "]": "}", "\\": "|", "/": "?", ".": ">", ",": "<"}
VK = {"Up": 38, "Down": 40, "Left": 37, "Right": 39, "Home": 36, "End": 35, "PageUp": 33, "PageDown": 34, "Enter": 13, "Tab": 9,
      "Escape": 27, "Delete": 46, "Backspace": 8, "Space": 32, "ContextMenu": 93, "NumAdd": 107, "NumSub": 109,
      ";": 186, "=": 187, ",": 188, "-": 189, ".": 190, "/": 191, "`": 192, "[": 219, "\\": 220, "]": 221, "'": 222}
MODBIT = {"Alt": 1, "Ctrl": 2, "Cmd": 4, "Shift": 8}


def press(c, spec):
    """Sends a key in binding notation (e.g. Ctrl+Shift+4) as a real key event."""
    parts = spec.split("+")
    k = parts.pop()
    mods = sum(MODBIT[m] for m in parts)
    shift = "Shift" in parts
    if len(k) == 1 and k.isalpha():
        key, code, vk = (k.upper() if shift else k.lower()), "Key" + k.upper(), ord(k.upper())
    elif len(k) == 1 and k.isdigit():
        key, code, vk = (SHIFTED[k] if shift else k), "Digit" + k, ord(k)
    elif k in PUNCT:
        key, code, vk = (SHIFTED[k] if shift else k), PUNCT[k], VK[k]
    elif k.startswith("F") and k[1:].isdigit():
        key, code, vk = k, k, 111 + int(k[1:])
    elif k in ("Up", "Down", "Left", "Right"):
        key, code, vk = "Arrow" + k, "Arrow" + k, VK[k]
    elif k == "Space":
        key, code, vk = " ", "Space", 32
    elif k == "NumAdd":
        key, code, vk = "+", "NumpadAdd", VK[k]
    elif k == "NumSub":
        key, code, vk = "-", "NumpadSubtract", VK[k]
    else:
        key, code, vk = k, k, VK.get(k, 0)
    c.key(key, code, mods, None, vk)


RESET = """(function () {
  const app = OX.app;
  document.querySelectorAll('.dialog-backdrop, .dialog, .menu, .cmd-palette, .ctx-menu').forEach(function (e) { e.remove(); });
  if (app.editor.active) app.editor.cancel();
  OX.Keymap.resetModes(app);
  OX.Keymap.last.id = '';
  window.__cmds = [];
  app.grid.select(%d, 1);
  app.focusGrid();
  return 1;
})()"""

with Chrome(os.path.join(root, "index.html"), port=9363 if WINDOWS else 9362) as c:
    if WINDOWS:
        c.call("Emulation.setUserAgentOverride", {"userAgent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36", "platform": "Win32"})
        c.call("Page.reload", {"ignoreCache": True})
        time.sleep(0.5)
    c.wait_ready()
    mac = c.ev("OX.isMac")
    print("platform:", "mac" if mac else "windows")
    c.ev("OX.app.dirty = false; OX.app.newWorkbook(); OX.app.wb.tx('data', function () { const s = OX.app.sheet;"
         " [['Qty','Price','Name'],[1,10,'a'],[2,20,'b'],[3,30,'c']].forEach(function (row, r) { row.forEach(function (v, k) { OX.app.wb.setInput(s, r, k, String(v)); }); }); }); 1")

    # ---- 1. every shortcut runs its command --------------------------------------------------------------
    table = c.ev("OX.Keymap.table.map(function (b) { return {id: b.id, keys: OX.isMac ? b.mac : b.win, when: b.when, status: b.status,"
                 " run: typeof b.run === 'string' ? b.run : Array.isArray(b.run) ? b.run[0] : null}; })")
    missing = c.ev("OX.Keymap.table.filter(function (b) { const id = typeof b.run === 'string' ? b.run : Array.isArray(b.run) ? b.run[0] : null;"
                   " return id && !((OX.CommandRegistry.get(id) || {}).run || OX.Commands.list[id]); }).map(function (b) { return b.id; })")
    check("every command exists", missing, [])
    c.ev("window.__cmd0 = OX.app.cmd; OX.app.cmd = function (id, arg) { window.__cmds.push([id, arg === undefined ? null : arg]); }; 1")
    swept = 0
    for b in table:
        if b["status"] != "run":
            continue
        for spec in b["keys"]:
            for where in (["grid", "edit"] if b["when"] == "both" else [b["when"]]):
                c.ev(RESET % 5)
                if where == "edit":
                    c.ev("OX.app.editor.start('=SUM', 'edit'); 1")
                press(c, spec)
                got = c.ev("OX.Keymap.last.id + '|' + JSON.stringify(window.__cmds.map(function (x) { return x[0]; }))")
                want = b["id"] + "|" + json.dumps([b["run"]] if b["run"] else [], separators=(",", ":"))
                if got != want:
                    check(f"{spec} ({where}) runs {b['id']}", got, want)
                else:
                    results.append(True)
                swept += 1
    print(f"swept {swept} shortcut presses")
    c.ev(RESET % 5 + "; OX.app.cmd = window.__cmd0; 1")

    # letters follow the layout: on QWERTZ the key labelled Z (code KeyY) is still undo
    c.ev(RESET % 6 + "; OX.app.wb.tx('x', function () { OX.app.wb.setInput(OX.app.sheet, 6, 1, 'undo me'); }); 1")
    c.key("z", "KeyY", 4 if mac else 2, None, 90)
    check("Ctrl/Cmd+Z on a QWERTZ keyboard undoes", c.ev("OX.app.sheet.getValue(6, 1)"), None)
    c.ev(RESET % 6)
    c.key("q", "KeyA", 4 if mac else 2, None, 81)   # AZERTY: the key labelled Q is at A
    check("letters on AZERTY follow the label (no select all)", c.ev("OX.Keymap.last.id"), "" if mac else "quickAnalysis")  # Ctrl+Q: Quick Analysis
    c.ev(RESET % 6)
    c.key("ф", "KeyA", 4 if mac else 2, None, 65)   # Russian layout: the A position types ф; position is used
    check("non-Latin layouts use the key position", c.ev("OX.Keymap.last.id"), "selectAll")

    # keys the keymap must leave alone still work (the grid's own handling)
    c.ev(RESET % 0); press(c, "Down")
    check("arrow keys still move", c.ev("OX.app.sel.active.r"), 1)
    c.ev(RESET % 0); press(c, ("Cmd" if mac else "Ctrl") + "+Down")
    check("edge jump still works", c.ev("OX.app.sel.active.r"), 3)

    # ---- 2. the commands behind the new shortcuts --------------------------------------------------------
    def addr_sel():
        return c.ev("OX.app.sel.ranges.map(function (r) { return OX.addr(r.r1, r.c1) + ':' + OX.addr(r.r2, r.c2); }).join(',')")

    c.ev(RESET % 2); c.ev("OX.app.cmd('sel.currentRegion'); 1")
    check("current region", addr_sel(), "A1:C4")

    c.ev("OX.app.wb.tx('f', function () { const s = OX.app.sheet; OX.app.wb.setInput(s, 0, 4, '=A2+B2'); OX.app.wb.setInput(s, 0, 5, '=E1*2'); }); 1")
    c.ev(RESET % 0 + "; OX.app.grid.select(0, 5); OX.app.cmd('sel.precedents'); 1")
    check("direct precedents of F1", addr_sel(), "E1:E1")
    c.ev("OX.app.grid.select(0, 5); OX.app.cmd('sel.allPrecedents'); 1")
    check("all precedents of F1", addr_sel(), "E1:E1,A2:B2")
    c.ev("OX.app.grid.select(1, 0); OX.app.cmd('sel.dependents'); 1")
    check("direct dependents of A2", addr_sel(), "E1:E1")
    c.ev("OX.app.grid.select(1, 0); OX.app.cmd('sel.allDependents'); 1")
    check("all dependents of A2", addr_sel(), "E1:F1")

    c.ev("OX.app.grid.selectRect({r1: 1, c1: 0, r2: 3, c2: 1}, {r: 1, c: 0}); OX.app.cmd('sel.rowDifferences'); 1")
    check("row differences (vs column A)", addr_sel(), "B2:B2,B3:B3,B4:B4")
    c.ev("OX.app.grid.selectRect({r1: 1, c1: 0, r2: 2, c2: 1}, {r: 1, c: 0}); OX.app.cmd('sel.columnDifferences'); 1")
    check("column differences (vs row 2)", addr_sel(), "A3:B3")

    c.ev(RESET % 0)
    c.ev("OX.app.grid.select(1, 0); OX.app.cmd('hideRows'); OX.app.grid.selectRect({r1: 0, c1: 0, r2: 3, c2: 2}, {r: 0, c: 0}); OX.app.cmd('sel.visibleCells'); 1")
    check("visible cells skip a hidden row", addr_sel(), "A1:C1,A3:C4")
    c.ev("OX.app.grid.selectRect({r1: 0, c1: 0, r2: 3, c2: 0}, {r: 0, c: 0}); OX.app.cmd('unhideRows'); 1")

    c.ev("OX.app.grid.selectRect({r1: 0, c1: 0, r2: 3, c2: 2}, {r: 0, c: 0}); OX.app.cmd('sel.nextCorner'); 1")
    check("next corner", c.ev("OX.addr(OX.app.sel.active.r, OX.app.sel.active.c)"), "C1")
    c.ev("OX.app.cmd('sel.collapse'); 1")
    check("collapse to the active cell", addr_sel(), "C1:C1")

    c.ev(RESET % 0 + "; OX.app.grid.select(1, 4); OX.app.cmd('edit.copyFormulaAbove'); 1")
    check("copy formula from above", c.ev("OX.app.editor.active && OX.app.editor.text"), "=A2+B2")
    c.ev("OX.app.editor.cancel(); OX.app.grid.select(1, 4); OX.app.cmd('edit.copyValueAbove'); 1")
    check("copy value from above", c.ev("OX.app.editor.active && OX.app.editor.text"), "11")
    c.ev("OX.app.editor.cancel(); 1")

    c.ev(RESET % 0 + "; OX.app.grid.select(1, 0); OX.app.cmd('bold'); OX.app.grid.select(2, 2); OX.app.cmd('edit.repeat'); 1")
    check("repeat applies the last format", c.ev("!!(OX.app.sheet.styleAt(2, 2) || {}).b"), True)

    # names from the labels in the top row
    c.ev(RESET % 0 + "; OX.app.grid.selectRect({r1: 0, c1: 0, r2: 3, c2: 1}, {r: 0, c: 0}); OX.app.cmd('names.createFromSelection'); 1")
    c.ev("Array.from(document.querySelectorAll('.dialog .btn')).find(function (b) { return b.textContent === 'OK'; }).click(); 1")
    check("create names from the top row", c.ev("['Qty', 'Price'].map(function (n) { const x = Array.from(OX.app.wb.names.values()).find(function (d) { return d.name === n; }); return x ? n : '-'; }).join(',')"), "Qty,Price")
    c.ev(RESET % 9 + "; OX.app.editor.start('=SUM(Price)', 'edit'); OX.app.editor.commit('down'); 1")
    check("a created name calculates", c.ev("OX.app.sheet.getValue(9, 1)"), 60)

    # in the editor, with real keys
    c.ev(RESET % 12 + "; OX.app.editor.start('=1+2*3', 'edit'); OX.app.editor.focusTarget.setSelectionRange(3, 6); 1")
    press(c, "F9")
    check("F9 calculates the selected part", c.ev("OX.app.editor.text"), "=1+6")
    c.ev(RESET % 12 + "; OX.app.editor.start('=PMT', 'edit'); 1")
    press(c, "Ctrl+Shift+A")
    check("Ctrl+Shift+A inserts argument names", c.ev("OX.app.editor.text"), "=PMT(rate,nper,pv,fv,type)")
    c.ev(RESET % 12 + "; OX.app.editor.start('=A1', 'edit'); 1")
    press(c, "F4")
    check("F4 cycles references while editing", c.ev("OX.app.editor.text"), "=$A$1")
    c.ev(RESET % 12)
    press(c, "F4")
    check("F4 in the grid repeats (Windows)" if not mac else "F4 in the grid does nothing on a Mac", c.ev("OX.Keymap.last.id"), "" if mac else "repeat")

    # End mode and extend mode
    c.ev(RESET % 0)
    press(c, "End")
    check("End mode shows in the status bar", c.ev("OX.app.statusMode.textContent"), "End Mode")
    press(c, "Down")
    check("End then Down goes to the edge", c.ev("OX.app.sel.active.r + ':' + OX.app.statusMode.textContent"), "3:Ready")
    c.ev(RESET % 0)
    press(c, "F8"); press(c, "Down"); press(c, "Right")
    check("F8 selection", addr_sel(), "B1:C2")
    press(c, "F8")
    press(c, "Down")
    check("F8 again turns it off", addr_sel(), "B2:B2")

    # dialogs
    c.ev(RESET % 0); press(c, "F1")
    check("F1 opens the shortcuts pane beside the sheet", c.ev("document.querySelectorAll('#side-panel table.shortcuts tr').length > 100 && !document.querySelector('.dialog')"), True)
    press(c, "Escape")  # back to the sheet; the pane stays open
    press(c, "Ctrl+B" if not mac else "Cmd+B")
    check("the shortcut pressed is picked out in the pane", c.ev("/bold/i.test((document.querySelector('#side-panel tr.hit') || {}).textContent || '')"), True)
    press(c, "Ctrl+B" if not mac else "Cmd+B")
    press(c, "F1")
    check("F1 again closes it", c.ev("OX.Panels.isOpen('shortcuts')"), False)
    c.ev(RESET % 0); press(c, "Ctrl+Shift+F" if not mac else "Cmd+1")
    check("Format Cells opens", c.ev("!!document.querySelector('.dialog') && document.querySelector('.dialog-title').textContent"), "Format Cells")
    if not mac:
        check("Ctrl+Shift+F opens the Font tab", c.ev("(document.querySelector('.dialog .tabs .active') || {}).textContent"), "Font")
    c.ev(RESET % 0)
    check("ribbon tooltip shows the shortcut", c.ev("document.querySelector('[title*=\"Bold\"]').title"), "Bold (⌘B)" if mac else "Bold (Ctrl+B)")

    print(f"{sum(results)}/{len(results)} passed")
    sys.exit(0 if all(results) else 1)
