#!/bin/sh
# Runs the engine unit tests with macOS's built-in JavaScriptCore (no Node needed); on Windows (Git Bash) and
# Linux with Node standing in for it. In a browser: open tests/test.html.
cd "$(dirname "$0")/.."
KANAKKU_TOOLS="$PWD/../tests/tools"; . "$KANAKKU_TOOLS/platform.sh"
FILES="js/core/util.js js/core/dates.js js/core/numfmt.js js/core/parser.js js/core/engine.js js/core/functions/base.js js/core/ops.js"
for f in js/core/functions/*.js; do case "$f" in */base.js) ;; *) FILES="$FILES $f";; esac; done
for f in js/core/*.js; do case " $FILES " in *" $f "*) ;; *) FILES="$FILES $f";; esac; done
for f in js/io/*.js; do [ -f "$f" ] && FILES="$FILES $f"; done
TESTS="tests/harness.js"
if [ $# -gt 0 ]; then TESTS="$TESTS $*"; else for f in tests/*.test.js; do TESTS="$TESTS $f"; done; fi
# every shipped script must parse in JavaScriptCore (Safari's engine), and the data-table worker bundle must
# embed the current engine sources
$JSC tests/tools/syntax_check.js -- js/ui/*.js js/big/client.js js/big/native.js js/big/worker.js js/io/*.js js/core/*.js js/core/functions/*.js examples/plugins/*.js | grep -q ", 0 syntax errors" || { $JSC tests/tools/syntax_check.js -- js/ui/*.js js/big/*.js js/io/*.js; echo "syntax check failed"; exit 1; }
python3 tools/build_worker.py --check >/dev/null || { echo "js/big/worker-bundle.js is stale: run python3 tools/build_worker.py"; exit 1; }
# the TypeScript UI's compiled output and the shortcut docs must be current (needs Node; skipped without it)
if command -v node >/dev/null || [ -x "$HOME/.local/node/bin/node" ]; then
  tools/build_ui.sh --check >/dev/null || { echo "js/ui output or docs/shortcuts.md is stale: run legacy/tools/build_ui.sh"; exit 1; }
fi
$JSC $FILES $TESTS tests/finish.js
