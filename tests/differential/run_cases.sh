#!/bin/bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# Hand-written cases: evaluates each formula of a text file (one per line, # comments) with the v0 engine and
# the Rust calc crate over the differential grid, and compares. Usage: tests/differential/run_cases.sh <file>...
set -e
FILES=(); for f in "$@"; do FILES+=("$(cd "$(dirname "$f")" && pwd)/$(basename "$f")"); done
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"; T="$ROOT/tests/differential"; D=$(mktemp -d)
JSC=/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc
cd "$ROOT/legacy"
CORE="js/core/util.js js/core/dates.js js/core/numfmt.js js/core/parser.js js/core/engine.js js/core/functions/base.js"
for f in js/core/functions/*.js; do case "$f" in */base.js) ;; *) CORE="$CORE $f";; esac; done
for f in js/core/*.js; do case " $CORE " in *" $f "*) ;; *) CORE="$CORE $f";; esac; done
python3 "$T/eval_grid.py" > "$D/grid_inputs.json"; : > "$D/empty.hex"
$JSC $CORE "$T/js_eval.js" -- "$D/grid_inputs.json" "$D/empty.hex" dump > "$D/grid_values.json"
cd "$ROOT"; cargo build -q --release -p calc --example eval_lines
cat "${FILES[@]}" | grep -v '^#' | grep -v '^$' | python3 -c 'import sys; [print(l.rstrip("\n").encode().hex()) for l in sys.stdin]' > "$D/e.hex"
(cd legacy && $JSC $CORE "$T/js_eval.js" -- "$D/grid_inputs.json" "$D/e.hex" > "$D/e_js.out" 2> /dev/null)
target/release/examples/eval_lines "$D/grid_values.json" < "$D/e.hex" > "$D/e_rs.out"
python3 "$T/cmp_eval.py" "$D" 40
if [ -n "$SHOW" ]; then paste -d"\t" <(python3 -c "import sys; [print(bytes.fromhex(l.strip()).decode()) for l in open(sys.argv[1]) if l.strip()]" "$D/e.hex") "$D/e_js.out" | cut -c1-160; fi
