#!/bin/bash
# SPDX-License-Identifier: WTFPL
# Incremental recalculation against full recalculation in the Rust workbook: the same random edit sequences
# (gen_book.py) applied to two workbooks, one recalculated incrementally after each step and one fully; the
# whole window must match after every step. Prints how each seed's steps recalculated.
# Usage: tests/differential/run_twin.sh <steps> <seed>...
set -e
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"; T="$ROOT/tests/differential"; D=$(mktemp -d)
. "$ROOT/tests/tools/platform.sh"
cd "$ROOT"; cargo build -q --release -p model --example book_steps
N="$1"; shift; status=0
for seed in "$@"; do
  python3 "$T/gen_book.py" "$N" "$seed" > "$D/steps.json"
  if out=$(target/release/examples/book_steps "$D/steps.json" --twin); then echo "seed $seed: $out"
  else echo "seed $seed: $out"; cp "$D/steps.json" "$D/steps-$seed.json"; echo "steps kept in $D/steps-$seed.json"; status=1; fi
done
[ $status = 0 ] && rm -rf "$D"
exit $status
