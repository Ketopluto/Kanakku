"""Tiny Chrome DevTools Protocol client (stdlib only) used by the end-to-end tests."""
import base64, json, os, pathlib, socket, struct, subprocess, sys, tempfile, time, urllib.request

# Chrome where it is normally installed (set CHROME to use another)
CHROME = os.environ.get("CHROME") or ("C:/Program Files/Google/Chrome/Application/chrome.exe" if sys.platform == "win32"
                                      else "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" if sys.platform == "darwin"
                                      else "google-chrome")


def file_url(path):
    """The file:// URL of a path (any ?query kept), on every system."""
    p, q, query = path.partition("?")
    return pathlib.Path(os.path.abspath(p)).as_uri() + q + query


class Tab:
    """One page, over its own DevTools connection (Chrome is its first tab; Chrome.new_tab opens others)."""
    def __init__(self, ws_url):
        self._connect(ws_url)

    def _connect(self, url):
        host, rest = url[len("ws://"):].split("/", 1)
        h, p = host.split(":")
        self.s = socket.create_connection((h, int(p)))
        key = base64.b64encode(os.urandom(16)).decode()
        self.s.send((f"GET /{rest} HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                     f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            buf += self.s.recv(4096)
        self.buf = buf.split(b"\r\n\r\n", 1)[1]
        self.mid = 0

    def front(self):
        """Bring this tab to the front (key events go to the page in front)."""
        self.call("Page.bringToFront")

    def _send(self, obj):
        data = json.dumps(obj).encode()
        hdr = bytearray([0x81]); n = len(data)
        if n < 126: hdr.append(0x80 | n)
        elif n < 65536: hdr.append(0x80 | 126); hdr += struct.pack(">H", n)
        else: hdr.append(0x80 | 127); hdr += struct.pack(">Q", n)
        mask = os.urandom(4); hdr += mask
        self.s.send(bytes(hdr) + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def _need(self, k):
        while len(self.buf) < k:
            self.buf += self.s.recv(1 << 20)

    def _recv(self):
        self._need(2)
        n = self.buf[1] & 0x7F; off = 2
        if n == 126: self._need(4); n = struct.unpack(">H", self.buf[2:4])[0]; off = 4
        elif n == 127: self._need(10); n = struct.unpack(">Q", self.buf[2:10])[0]; off = 10
        self._need(off + n)
        payload = self.buf[off:off + n]; self.buf = self.buf[off + n:]
        return payload

    def call(self, method, params=None):
        self.mid += 1
        self._send({"id": self.mid, "method": method, "params": params or {}})
        while True:
            msg = json.loads(self._recv())
            if msg.get("id") == self.mid:
                return msg

    def ev(self, expr):
        r = self.call("Runtime.evaluate", {"expression": expr, "returnByValue": True, "awaitPromise": True})
        res = r.get("result", {})
        if "exceptionDetails" in res:
            raise RuntimeError(json.dumps(res["exceptionDetails"])[:2000])
        return res.get("result", {}).get("value")

    def key(self, k, code=None, mods=0, text=None, vk=0, commands=None):
        p = {"type": "keyDown", "key": k, "modifiers": mods, "windowsVirtualKeyCode": vk}
        if code: p["code"] = code
        if commands: p["commands"] = commands
        if text is not None: p["text"] = text; p["unmodifiedText"] = text
        self.call("Input.dispatchKeyEvent", p)
        self.call("Input.dispatchKeyEvent", {"type": "keyUp", "key": k, "modifiers": mods, "windowsVirtualKeyCode": vk})

    def typ(self, text):
        for ch in text:
            self.key(ch, text=ch, vk=ord(ch.upper()) if ch.isalnum() else 0)

    def wait_ready(self, timeout=15):
        """Wait until the app has booted (OX.app exists)."""
        t0 = time.time()
        while time.time() - t0 < timeout:
            try:
                if self.ev("typeof OX !== 'undefined' && !!OX.app && !!OX.app.grid"):
                    return True
            except Exception:
                pass
            time.sleep(0.2)
        raise RuntimeError("app did not start")


class Chrome(Tab):
    def __init__(self, html_path, port=9335, extra=None):
        self.port = port
        self.prof = tempfile.mkdtemp()
        self.proc = subprocess.Popen([CHROME, "--headless=new", "--disable-gpu", f"--remote-debugging-port={port}", f"--user-data-dir={self.prof}",
                                      "--window-size=1300,800"] + (extra or []) + [file_url(html_path)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(100):
            try:
                tabs = json.load(urllib.request.urlopen(f"http://127.0.0.1:{port}/json"))
                page = [t for t in tabs if t["type"] == "page"][0]
                break
            except Exception:
                time.sleep(0.2)
        self._connect(page["webSocketDebuggerUrl"])

    def __enter__(self): return self
    def __exit__(self, *a):
        self.proc.kill()
        try:
            self.proc.wait(timeout=10)
        except Exception:
            pass
        import shutil
        shutil.rmtree(self.prof, ignore_errors=True)   # profiles can hold GBs of OPFS test data

    def new_tab(self, html_path):
        """Open another tab of this browser on a page (its own page, with its own OX.app) and return it."""
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}/json/new?{file_url(html_path)}", method="PUT")
        return Tab(json.load(urllib.request.urlopen(req))["webSocketDebuggerUrl"])
