#!/bin/sh
# Runs the engine unit tests with macOS's built-in JavaScriptCore (no Node needed).
# On other systems open tests/test.html in a browser instead.
cd "$(dirname "$0")/.."
JSC=/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc
FILES="js/core/util.js js/core/dates.js js/core/numfmt.js js/core/parser.js js/core/engine.js js/core/functions/base.js js/core/ops.js"
for f in js/core/functions/*.js; do case "$f" in */base.js) ;; *) FILES="$FILES $f";; esac; done
for f in js/core/*.js; do case " $FILES " in *" $f "*) ;; *) FILES="$FILES $f";; esac; done
for f in js/io/*.js; do [ -f "$f" ] && FILES="$FILES $f"; done
TESTS="tests/harness.js"
if [ $# -gt 0 ]; then TESTS="$TESTS $*"; else for f in tests/*.test.js; do TESTS="$TESTS $f"; done; fi
$JSC $FILES $TESTS tests/finish.js
