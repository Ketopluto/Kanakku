"""Drive Kanakku in headless Chrome with real (trusted) key events via the DevTools protocol."""
import base64, json, os, socket, struct, subprocess, sys, tempfile, time, urllib.request

ROOT = sys.argv[1]
WINDOWS = "--windows" in sys.argv or sys.platform == "win32"  # --windows: emulate a Windows browser on another system
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cdp import CHROME, file_url  # noqa: E402
PORT = 9334 if WINDOWS else 9333
prof = tempfile.mkdtemp()
proc = subprocess.Popen([CHROME, "--headless=new", "--disable-gpu", f"--remote-debugging-port={PORT}", f"--user-data-dir={prof}",
                         "--window-size=1300,800", file_url(os.path.join(ROOT, "index.html"))], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try:
    for _ in range(50):
        try:
            tabs = json.load(urllib.request.urlopen(f"http://127.0.0.1:{PORT}/json"))
            page = [t for t in tabs if t["type"] == "page"][0]
            break
        except Exception:
            time.sleep(0.2)
    ws_url = page["webSocketDebuggerUrl"]
    host, rest = ws_url[len("ws://"):].split("/", 1)
    h, p = host.split(":")
    s = socket.create_connection((h, int(p)))
    key = base64.b64encode(os.urandom(16)).decode()
    s.send((f"GET /{rest} HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
    buf = b""
    while b"\r\n\r\n" not in buf:
        buf += s.recv(4096)
    buf = buf.split(b"\r\n\r\n", 1)[1]

    def send(obj):
        data = json.dumps(obj).encode()
        hdr = bytearray([0x81])
        n = len(data)
        if n < 126: hdr.append(0x80 | n)
        elif n < 65536: hdr.append(0x80 | 126); hdr += struct.pack(">H", n)
        else: hdr.append(0x80 | 127); hdr += struct.pack(">Q", n)
        mask = os.urandom(4)
        hdr += mask
        s.send(bytes(hdr) + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def recv_frame():
        global buf
        def need(k):
            global buf
            while len(buf) < k:
                buf += s.recv(65536)
        need(2)
        n = buf[1] & 0x7F
        off = 2
        if n == 126: need(4); n = struct.unpack(">H", buf[2:4])[0]; off = 4
        elif n == 127: need(10); n = struct.unpack(">Q", buf[2:10])[0]; off = 10
        need(off + n)
        payload = buf[off:off + n]
        buf = buf[off + n:]
        return payload

    mid = [0]
    def call(method, params=None):
        mid[0] += 1
        send({"id": mid[0], "method": method, "params": params or {}})
        while True:
            msg = json.loads(recv_frame())
            if msg.get("id") == mid[0]:
                return msg

    def ev(expr):
        r = call("Runtime.evaluate", {"expression": expr, "returnByValue": True, "awaitPromise": True})
        return r.get("result", {}).get("result", {}).get("value")

    MOD = 2 if WINDOWS else 4  # Ctrl on Windows, Cmd on macOS
    def key(k, code=None, mods=0, text=None, vk=0, commands=None):
        p = {"type": "keyDown", "key": k, "modifiers": mods, "windowsVirtualKeyCode": vk}
        if commands: p["commands"] = commands
        if code: p["code"] = code
        if text is not None: p["text"] = text; p["unmodifiedText"] = text
        call("Input.dispatchKeyEvent", p)
        call("Input.dispatchKeyEvent", {"type": "keyUp", "key": k, "modifiers": mods, "windowsVirtualKeyCode": vk})

    def typ(text):
        for ch in text:
            key(ch, text=ch, vk=ord(ch.upper()) if ch.isalnum() else 0)

    ENTER = lambda mods=0: key("Enter", "Enter", mods, "\r", 13)
    if WINDOWS:
        call("Emulation.setUserAgentOverride", {"userAgent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36", "platform": "Win32"})
        call("Page.reload", {"ignoreCache": True})
    time.sleep(1.0)
    if WINDOWS:
        print("platform:", ev("navigator.platform"), "isMac:", ev("OX.isMac"))
    results = []
    def check(name, got, want):
        ok = got == want
        results.append(ok)
        print(("PASS " if ok else "FAIL ") + name + ("" if ok else f"  got={got!r} want={want!r}"))

    ev("OX.app.newWorkbook && (OX.app.dirty=false, OX.app.newWorkbook(), OX.app.focusGrid(), 1)")
    typ("123"); ENTER()
    typ("=A1*2"); ENTER()
    check("typed number", ev("OX.app.sheet.getValue(0,0)"), 123)
    check("typed formula", ev("OX.app.sheet.getValue(1,0)"), 246)
    check("active moved", ev("OX.app.sel.active.r"), 2)
    typ("hello"); key("Tab", "Tab", 0, None, 9)
    check("tab commit", ev("OX.app.sheet.getValue(2,0)"), "hello")
    check("tab moved right", ev("OX.app.sel.active.c"), 1)
    key("ArrowUp", "ArrowUp", 0, None, 38); key("ArrowUp", "ArrowUp", 0, None, 38)
    typ("=SUM")
    check("autocomplete shown", ev("document.querySelector('.autocomplete').style.display"), "block")
    key("Tab", "Tab", 0, None, 9)
    check("autocomplete accepted", ev("OX.app.editor.text"), "=SUM(")
    key("ArrowLeft", "ArrowLeft", 0, None, 37)   # point mode -> A1 (cell left of B1)
    check("point mode inserted ref", ev("OX.app.editor.text"), "=SUM(A1")
    key("ArrowDown", "ArrowDown", 8, None, 40)    # shift+down extends
    check("point mode extends", ev("OX.app.editor.text"), "=SUM(A1:A2")
    ENTER()
    check("auto-closed paren & value", ev("OX.app.sheet.getInput(0,1) + '|' + OX.app.sheet.getValue(0,1)"), "=SUM(A1:A2)|369")
    # F2 edit + Escape cancel
    ev("OX.app.grid.select(0,0)")
    key("F2", "F2", 0, None, 113); typ("4"); key("Escape", "Escape", 0, None, 27)
    check("escape cancels", ev("OX.app.sheet.getValue(0,0)"), 123)
    key("F2", "F2", 0, None, 113); typ("4"); ENTER()
    check("F2 appends", ev("OX.app.sheet.getValue(0,0)"), 1234)
    # undo / redo with Cmd
    ev("OX.app.grid.select(0,0)")
    key("z", "KeyZ", MOD, None, 90)
    check("cmd+z undo", ev("OX.app.sheet.getValue(0,0)"), 123)
    key("z", "KeyZ", MOD | 8, None, 90)
    check("cmd+shift+z redo", ev("OX.app.sheet.getValue(0,0)"), 1234)
    key("b", "KeyB", MOD, None, 66)
    check("cmd+b bold", ev("!!(OX.app.sheet.styleAt(0,0)||{}).b"), True)
    # Ctrl/Cmd + arrow jump
    key("ArrowDown", "ArrowDown", MOD, None, 40)
    check("cmd+down jumps to data edge", ev("OX.app.sel.active.r"), 2)
    # Alt+Enter newline
    ev("OX.app.grid.select(5,0)")
    typ("a"); key("Enter", "Enter", 1, "\r", 13); typ("b"); ENTER()
    check("alt+enter newline", ev("OX.app.sheet.getValue(5,0)"), "a\nb")
    # Delete key
    ev("OX.app.grid.select(5,0)"); key("Delete", "Delete", 0, None, 46)
    check("delete clears", ev("OX.app.sheet.getValue(5,0)"), None)
    # Cmd+Enter fills selection
    ev("OX.app.grid.selectRect({r1:7,c1:0,r2:9,c2:0})")
    typ("=ROW()"); ENTER(MOD)
    check("cmd+enter fills", ev("[7,8,9].map(r=>OX.app.sheet.getValue(r,0)).join(',')"), "8,9,10")
    # copy/paste via real shortcuts (clipboard events)
    ev("OX.app.grid.select(1,0)")
    key("c", "KeyC", MOD, None, 67, ["copy"])
    check("copy marquee", ev("!!OX.app.grid.copyRect"), True)
    ev("OX.app.grid.select(1,3)")
    key("v", "KeyV", MOD, None, 86, ["paste"])
    check("paste translated formula", ev("OX.app.sheet.getInput(1,3)"), "=D1*2")
    if WINDOWS:
        ev("OX.app.grid.select(20,0)")
        typ("abc"); ENTER()
        ev("OX.app.grid.select(20,0)")
        key("Backspace", "Backspace", 0, None, 8)
        check("win backspace enters edit mode empty", ev("OX.app.editor.active && OX.app.editor.text"), "")
        ENTER()
        check("win backspace+enter clears", ev("OX.app.sheet.getValue(20,0)"), None)
        key("h", "KeyH", MOD, None, 72)
        check("ctrl+h opens replace", ev("!!document.querySelector('.dialog') && document.querySelector('.dialog-title').textContent"), "Find and Replace")
        key("Escape", "Escape", 0, None, 27)
        check("shortcut labels use Ctrl", ev("OX.Ribbon && document.querySelector('[title*=\"Bold\"]').title"), "Bold (Ctrl+B)")
    print(f"{sum(results)}/{len(results)} passed")
finally:
    proc.kill()
