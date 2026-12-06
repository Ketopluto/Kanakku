#!/bin/bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# Evaluator differential test: v0 engine (JavaScriptCore) vs the Rust calc crate on generated formulas over a
# fixed grid. Usage: tests/differential/run_eval.sh <functions-file> <count> <seed>...
set -e
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"; T="$ROOT/tests/differential"; D=$(mktemp -d)
JSC=/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc
cd "$ROOT/legacy"
CORE="js/core/util.js js/core/dates.js js/core/numfmt.js js/core/parser.js js/core/engine.js js/core/functions/base.js"
for f in js/core/functions/*.js; do case "$f" in */base.js) ;; *) CORE="$CORE $f";; esac; done
for f in js/core/*.js; do case " $CORE " in *" $f "*) ;; *) CORE="$CORE $f";; esac; done
python3 "$T/eval_grid.py" > "$D/grid_inputs.json"; : > "$D/empty.hex"
$JSC $CORE "$T/js_eval.js" -- "$D/grid_inputs.json" "$D/empty.hex" dump > "$D/grid_values.json"
cd "$ROOT"; cargo build -q --release -p calc --example eval_lines
FNS=$(cat "$1"); N=$2; shift 2
for seed in "$@"; do
  python3 "$T/gen_eval.py" "$N" "$seed" "$FNS" > "$D/e.hex"
  # each engine gets 600 s per seed; on a stall the last progress line names the formula
  if ! (cd legacy && perl -e 'alarm shift; exec @ARGV' 600 $JSC $CORE "$T/js_eval.js" -- "$D/grid_inputs.json" "$D/e.hex" \
      > "$D/e_js.out" 2> "$D/e_js.progress"); then
    echo "seed $seed: v0 engine stopped at: $(tail -1 "$D/e_js.progress")"; exit 1
  fi
  perl -e 'alarm shift; exec @ARGV' 600 target/release/examples/eval_lines "$D/grid_values.json" < "$D/e.hex" > "$D/e_rs.out" \
    || { echo "seed $seed: Rust engine failed or stalled after $(wc -l < "$D/e_rs.out") formulas"; exit 1; }
  python3 "$T/cmp_eval.py" "$D" 6
done
