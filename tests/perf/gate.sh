#!/bin/bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# Performance gate (ADR-0011): a 10,000-formula chain and a million mixed formulas must recalculate at least
# as fast in the Rust workbook as in v0 (JavaScriptCore, the engine of the desktop app's web view).
# Usage: tests/perf/gate.sh
set -e
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
JSC=/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc
cd "$ROOT"; cargo build -q --release -p model --example gate_rs
cd "$ROOT/legacy"
CORE="js/core/util.js js/core/dates.js js/core/numfmt.js js/core/parser.js js/core/engine.js js/core/functions/base.js"
for f in js/core/functions/*.js; do case "$f" in */base.js) ;; *) CORE="$CORE $f";; esac; done
for f in js/core/*.js; do case " $CORE " in *" $f "*) ;; *) CORE="$CORE $f";; esac; done
for job in "chain 10000" "mixed 1000000"; do
  set -- $job
  "$JSC" $CORE "$ROOT/tests/perf/gate_v0.js" -- "$1" "$2"
  "$ROOT/target/release/examples/gate_rs" "$1" "$2"
done
