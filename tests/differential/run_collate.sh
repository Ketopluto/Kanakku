#!/bin/bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# Text collation (SORT/SORTBY/sort commands): JavaScriptCore localeCompare vs calc::value::collate.
# Usage: tests/differential/run_collate.sh <count> <seed>...
set -e
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"; T="$ROOT/tests/differential"; D=$(mktemp -d)
JSC=/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc
cd "$ROOT"; cargo build -q --release -p calc --example collate_lines
N=$1; shift
for seed in "$@"; do
  python3 "$T/gen_collate.py" "$N" "$seed" > "$D/p.txt"
  $JSC "$T/js_collate.js" -- "$D/p.txt" > "$D/js.out"
  target/release/examples/collate_lines < "$D/p.txt" > "$D/rs.out"
  python3 - "$D" <<'PY'
import sys
D = sys.argv[1]
pairs = [l.split(' ') for l in open(D + '/p.txt').read().split('\n') if l]
js = open(D + '/js.out').read().split(); rs = open(D + '/rs.out').read().split()
bad = [(p, a, b) for p, a, b in zip(pairs, js, rs) if a != b]
print('pairs', len(pairs), '| mismatches', len(bad))
for p, a, b in bad[:15]:
    print('  ', repr(bytes.fromhex(p[0]).decode()), repr(bytes.fromhex(p[1] if len(p) > 1 else '').decode()), 'js', a, 'rs', b)
PY
done
