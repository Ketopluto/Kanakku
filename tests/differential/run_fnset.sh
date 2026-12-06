#!/bin/bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# Compares the function sets of v0 and the Rust calc crate: names and argument counts, both directions.
# Usage: tests/differential/run_fnset.sh   (prints the differences; exits 1 if there are any)
set -e
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"; T="$ROOT/tests/differential"; D=$(mktemp -d)
JSC=/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc
cd "$ROOT/legacy"
CORE="js/core/util.js js/core/dates.js js/core/numfmt.js js/core/parser.js js/core/engine.js js/core/functions/base.js"
for f in js/core/functions/*.js; do case "$f" in */base.js) ;; *) CORE="$CORE $f";; esac; done
for f in js/core/*.js; do case " $CORE " in *" $f "*) ;; *) CORE="$CORE $f";; esac; done
$JSC $CORE "$T/js_fnset.js" > "$D/js.txt"
cd "$ROOT"; cargo run -q --release -p calc --example list_fns > "$D/rs.txt"
echo "v0 $(wc -l < "$D/js.txt" | tr -d ' ') functions, Rust $(wc -l < "$D/rs.txt" | tr -d ' ')"
if diff "$D/js.txt" "$D/rs.txt"; then echo "IDENTICAL"; else exit 1; fi
