#!/usr/bin/env python3
"""Correctness tests for the data-table engine (js/big/*), driven through Chrome DevTools Protocol.

Runs tests/big/test.html three ways:
  1. over http://127.0.0.1 (OPFS backend), including persistence across a page reload
  2. over http with the memory backend forced
  3. over file:// (OPFS unavailable -> memory backend)
Usage: python3 tests/big/run_tests.py
"""
import json, os, shutil, socket, subprocess, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, os.path.join(ROOT, "tests", "e2e"))
from cdp import Chrome, file_url  # noqa: E402


def free_port():
    s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close(); return p


class Server:
    def __init__(self):
        self.port = free_port()
        self.proc = subprocess.Popen([sys.executable, "-m", "http.server", str(self.port), "--bind", "127.0.0.1", "--directory", ROOT],
                                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(100):
            try:
                socket.create_connection(("127.0.0.1", self.port), timeout=0.2).close(); break
            except OSError:
                time.sleep(0.1)
        self.base = "http://127.0.0.1:%d" % self.port

    def close(self):
        self.proc.kill(); self.proc.wait()


def navigate(c, url, ready="typeof runBigTests === 'function'"):
    c.call("Page.enable")
    c.call("Page.navigate", {"url": url})
    for _ in range(300):
        try:
            if c.ev("document.readyState === 'complete' && (%s)" % ready):
                return
        except Exception:
            pass
        time.sleep(0.1)
    raise RuntimeError("page did not load: " + url)


def report(label, r):
    print("== %s: backend=%s passed=%d failed=%d (%d ms)" % (label, r["backend"], r["passed"], r["failed"], r["ms"]))
    for line in r["log"]:
        print("   " + line)
    for f in r["failures"]:
        print("   FAIL: " + f)
    return r["failed"]


def main():
    page = os.path.join(HERE, "test.html")
    srv = Server()
    fails = 0
    c = Chrome(page, port=free_port())
    try:
        url = srv.base + "/tests/big/test.html"
        navigate(c, url)
        r = c.ev("runBigTests()")
        fails += report("http (opfs)", r)
        if r["backend"] != "opfs":
            print("   FAIL: expected the opfs backend over http"); fails += 1
        # persistence across reload
        s = c.ev("persistSetup()")
        navigate(c, url)
        p = c.ev("persistCheck()")
        good = p.get("found") and p["rows"] == s["rows"] and p["info"]["cols"][2]["formula"] == "=A2*10" and p["info"]["cols"][1]["width"] == 99 \
            and p["info"]["sort"] == [{"col": 0, "asc": False}] and p["info"]["filters"] == {"0": {"cond": {"op": "ge", "v": 2}}}
        print("== persistence across reload:", "ok" if good else "FAILED " + json.dumps(p)[:800])
        fails += 0 if good else 1
        # memory backend over http
        navigate(c, url + "?memory")
        fails += report("http (memory forced)", c.ev("runBigTests({forceMemory: true})"))
        # file:// -> memory backend
        navigate(c, file_url(page))
        r = c.ev("runBigTests()")
        fails += report("file:// (fallback)", r)
        if r["backend"] != "memory":
            print("   FAIL: expected the memory backend on file://"); fails += 1
    finally:
        c.proc.kill()
        srv.close()
        shutil.rmtree(c.prof, ignore_errors=True)
    print("TOTAL FAILURES:", fails)
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
