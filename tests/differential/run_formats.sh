#!/bin/bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# Number format renderer differential test: v0 (JavaScriptCore) vs crates/numfmt.
# Usage: tests/differential/run_formats.sh <count> <seed>...
set -e
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"; T="$ROOT/tests/differential"; D=$(mktemp -d)
JSC=/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc
cd "$ROOT"; cargo build -q --release -p numfmt --example format_lines
N=$1; shift
for seed in "$@"; do
  python3 "$T/gen_formats.py" "$N" "$seed" > "$D/p.txt"
  (cd legacy && $JSC js/core/util.js js/core/dates.js js/core/numfmt.js "$T/js_formats.js" -- "$D/p.txt") > "$D/js.out"
  target/release/examples/format_lines < "$D/p.txt" > "$D/rs.out"
  python3 - "$D" <<'PY'
import sys
D = sys.argv[1]
src = open(D + '/p.txt').read().split('\n'); js = open(D + '/js.out').read().split('\n'); rs = open(D + '/rs.out').read().split('\n')
bad = [(s, a, b) for s, a, b in zip(src, js, rs) if a != b]
print('pairs', len(src) - 1, '| mismatches', len(bad))
dec = lambda h: bytes.fromhex(h).decode(errors='replace')
for s, a, b in bad[:12]:
    v, c = s.split('\t')
    print('  ', v[:20], repr(dec(c)))
    print('     js', repr(dec(a.split(' ')[0]) if not a.startswith('EXC') else a), a.split(' ')[1:] if not a.startswith('EXC') else '')
    print('     rs', repr(dec(b.split(' ')[0])), b.split(' ')[1:])
PY
done
