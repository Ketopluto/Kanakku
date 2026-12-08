#!/bin/bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# Workbook differential test: random edit sequences replayed in the v0 engine (JavaScriptCore) and the Rust
# workbook (crates/model/src/book.rs); every value of a 2-sheet window and the circular-reference list must
# match after every step; seeds that build circular chains allow the differences gen_book.py describes.
# Usage: [BOOK_MODE=tables] tests/differential/run_book.sh <steps> <seed>...  (tables: gen_book.py's table steps)
set -e
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"; T="$ROOT/tests/differential"; D=$(mktemp -d)
JSC=/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc
cd "$ROOT/legacy"
CORE="js/core/util.js js/core/dates.js js/core/numfmt.js js/core/parser.js js/core/engine.js js/core/functions/base.js"
for f in js/core/functions/*.js; do case "$f" in */base.js) ;; *) CORE="$CORE $f";; esac; done
for f in js/core/*.js; do case " $CORE " in *" $f "*) ;; *) CORE="$CORE $f";; esac; done
cd "$ROOT"; cargo build -q --release -p model --example book_steps
N=$1; shift
FAIL=0
for seed in "$@"; do
  python3 "$T/gen_book.py" "$N" "$seed" ${BOOK_MODE:-} > "$D/steps.json"
  (cd legacy && $JSC $CORE "$T/js_book.js" -- "$D/steps.json" > "$D/js.out" 2> "$D/js.progress") \
    || { echo "seed $seed: v0 engine failed at: $(tail -1 "$D/js.progress")"; exit 1; }
  target/release/examples/book_steps "$D/steps.json" > "$D/rs.out"
  python3 - "$D" "$seed" <<'PY' || FAIL=1
import json, sys
d, seed = sys.argv[1], sys.argv[2]
js = open(d + "/js.out").read().strip("\n").split("\n"); rs = open(d + "/rs.out").read().strip("\n").split("\n")
steps = json.load(open(d + "/steps.json"))
def addr(i):
    s, rest = divmod(i, 14 * 8); r, c = divmod(rest, 8)
    return f"Sheet{s + 1}!{'ABCDEFGH'[c]}{r + 1}"
def show(x):
    if x.startswith("S"): return repr(bytes.fromhex(x[1:]).decode())
    if x.startswith("F"): return "=" + bytes.fromhex(x[1:]).decode()
    if x.startswith("N"):
        import struct; return repr(struct.unpack(">d", bytes.fromhex(x[1:]))[0])
    return x
mode = int(seed) % 4   # 0, 2: acyclic; 1: rare cycles; 3: cycles anywhere (gen_book.py)
tolerated = extra = 0
for i, (a, b) in enumerate(zip(js, rs)):
    if a == b: continue
    va, ca, ha, ma, ta, sa, na, ya, ba, fa, da = a.split("|"); vb, cb, hb, mb, tb, sb, nb, yb, bb, fb, db = b.split("|")
    # on cyclic seeds values may differ while a cycle stands (below); a step turning values into contents then
    # makes the contents differ too, and every later step with them: stop comparing there
    st = steps[i]
    reads_values = st["op"] in ("sort", "dedup", "t2c") or (st["op"] == "paste" and st["mode"] == "values")
    if mode % 2 == 1 and reads_values and i > 0 and js[i - 1].split("|")[0] != rs[i - 1].split("|")[0] and (ha != hb or ta != tb or na != nb or ya != yb):
        print(f"seed {seed}: {i} steps compared; step {i} copied values that differ while a cycle stands (allowed; stopped)")
        sys.exit(0)
    if ba != bb:
        print(f"seed {seed}: sheets or names differ after step {i}: {json.dumps(st)}\n  v0   {bytes.fromhex(ba).decode()}\n  rust {bytes.fromhex(bb).decode()}")
        sys.exit(1)
    for what, x, y in (("typed text (getInput)", ta, tb), ("notes", na, nb), ("styles", ya, yb), *((("shown text", sa, sb), ("conditional formats", fa, fb), ("validation", da, db)) if va == vb else ())):
        if x != y:
            print(f"seed {seed}: {what} differs after step {i}: {json.dumps(steps[i])}")
            for k, (p, q) in enumerate(zip(x.split(","), y.split(","))):
                if p != q: print(f"  {addr(k)}: v0 {bytes.fromhex(p).decode()!r}  rust {bytes.fromhex(q).decode()!r}")
            sys.exit(1)
    if ma != mb:
        print(f"seed {seed}: merges differ after step {i}: {json.dumps(steps[i])}\n  v0   {ma}\n  rust {mb}")
        sys.exit(1)
    if ha != hb:
        print(f"seed {seed}: cells hold different things after step {i}: {json.dumps(steps[i])}")
        for k, (x, y) in enumerate(zip(ha.split(","), hb.split(","))):
            if x != y: print(f"  {addr(k)}: v0 {show(x)}  rust {show(y)}")
        sys.exit(1)
    if mode % 2 == 1 and va == vb and set(filter(None, ca.split(";"))) < set(cb.split(";")):
        # v0's SUM stops at the first error in a range and can miss a self-reference that Rust (reading the
        # whole range, like Excel's static check) reports; values agree (ADR-0011)
        extra += 1
        continue
    if (mode == 1 and cb) or (mode == 3 and (ca or cb)):
        # inside circular chains the reading order decides which cell sees the unfinished 0 (and which of two
        # arrays competing for a cell spills); v0 can miss a cycle Rust reports (see above), so on seeds 1 mod 4
        # Rust's report decides
        tolerated += 1
        continue
    print(f"seed {seed}: first difference after step {i}: {json.dumps(steps[i])}")
    for k, (x, y) in enumerate(zip(va.split(","), vb.split(","))):
        if x != y: print(f"  {addr(k)}: v0 {show(x)}  rust {show(y)}")
    if ca != cb: print(f"  circular: v0 [{ca}]  rust [{cb}]")
    # the steps that built the differing cells
    sys.exit(1)
if len(js) != len(rs): print(f"seed {seed}: {len(js)} vs {len(rs)} lines"); sys.exit(1)
print(f"seed {seed}: {len(js) - tolerated - extra} of {len(js)} steps identical"
      + (f"; {tolerated} differ while a circular reference stands (allowed)" if tolerated else "")
      + (f"; {extra} where only Rust reports a cycle v0's SUM stopped short of (allowed)" if extra else ""))
PY
  if [ $FAIL = 1 ]; then echo "steps kept in $D/steps.json"; exit 1; fi
done
rm -rf "$D"
