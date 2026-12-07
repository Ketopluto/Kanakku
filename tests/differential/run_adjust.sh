#!/bin/bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# Reference rewriting differential: random formulas and sheet changes (rows or columns inserted or deleted,
# blocks moved, sheets renamed or deleted) through v0's transforms (JavaScriptCore) and the Rust ones
# (crates/formula/src/adjust.rs); the rewritten formula and the changed/lossy flags must match.
# Usage: tests/differential/run_adjust.sh <count> <seed>...
set -e
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"; T="$ROOT/tests/differential"; D=$(mktemp -d)
JSC=/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc
L="$ROOT/legacy/js/core"
cd "$ROOT"; cargo build -q --release -p formula --example adjust_lines
N=$1; shift
for seed in "$@"; do
  python3 "$T/gen_adjust.py" "$N" "$seed" > "$D/cases.jsonl"
  $JSC "$L/util.js" "$L/dates.js" "$L/numfmt.js" "$L/parser.js" "$T/js_adjust.js" -- "$D/cases.jsonl" > "$D/js.out"
  target/release/examples/adjust_lines "$D/cases.jsonl" > "$D/rs.out"
  python3 - "$D" "$seed" <<'PY' || { echo "cases kept in $D/cases.jsonl"; exit 1; }
import sys, json, collections
d, seed = sys.argv[1], sys.argv[2]
cases = open(d + "/cases.jsonl").read().strip().split("\n")
js = open(d + "/js.out").read().strip("\n").split("\n"); rs = open(d + "/rs.out").read().strip("\n").split("\n")
bad = [(c, a, b) for c, a, b in zip(cases, js, rs) if a != b]
kinds = collections.Counter(json.loads(c)["op"] for c in cases)
changed = sum(1 for a in js if "|true|" in a)
for c, a, b in bad[:5]: print(f"  {c}\n    v0   {a}\n    rust {b}")
print(f"seed {seed}: {len(cases)} cases {dict(kinds)}, {changed} changed, {sum(a == 'PARSE' for a in js)} unparsed, mismatches {len(bad)}")
sys.exit(1 if bad or len(js) != len(rs) else 0)
PY
done
rm -rf "$D"
