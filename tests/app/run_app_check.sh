#!/bin/bash
# SPDX-License-Identifier: WTFPL
# Runs a check script inside the installed desktop app on a throwaway test profile (KANAKKU_TEST_PROFILE):
# private page storage and its own tables folder, so the user's session and data tables are never touched.
# Usage: tests/app/run_app_check.sh <file-to-open> <check.js> [timeout-seconds] [more files...]
# The script runs once the UI is ready, with `log(msg)` and `sleep(ms)`, and `table()` resolving to the data
# table opened from <file-to-open> (it refuses any other table). It must log DONE (or FAIL: ...) at the end.
# Shadow mode (shadow.js): KANAKKU_SHADOW=1 tests/app/run_app_check.sh <file> tests/app/shadow.js. The other
# checks need a CSV of at least 10 rows and 6 columns, B and E numbers and C whole words such as alpha.
set -e
FILE="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"; CHECK="$2"; TIMEOUT="${3:-300}"
# more files: handed to the app on its command line too (so they may be read and written, and they open as the
# app opens such files); the check sees their full paths as FILES
EXTRA=(); for f in "${@:4}"; do EXTRA+=("$(cd "$(dirname "$f")" && pwd)/$(basename "$f")"); done
. "$(dirname "$0")/../tools/platform.sh"
# KANAKKU_APP: a freshly built binary instead
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*) APP="${KANAKKU_APP:-$LOCALAPPDATA/Kanakku/desktop.exe}" ;;
  *) APP="${KANAKKU_APP:-/Applications/Kanakku.app/Contents/MacOS/Kanakku}" ;;
esac
PROFILE=$(mktemp -d -t kanakku-test.XXXXXX); LOG="$PROFILE/app.log"
PRELUDE="const EXPECTED = $(python3 -c 'import json, sys; print(json.dumps(sys.argv[1]))' "$(native_path "$FILE")");
const FILES = $(python3 -c 'import json, sys; print(json.dumps(sys.argv[1:]))' "${EXTRA[@]}");
$(cat "$(dirname "$0")/prelude.js")"
JS="$PRELUDE
try { $(cat "$CHECK")
} catch (e) { log('FAIL: ' + (e && e.message ? e.message + ' ' + (e.stack || '') : e)); }"
KANAKKU_TEST_PROFILE="$PROFILE" KANAKKU_BENCH=1 KANAKKU_DIAG=1 KANAKKU_DIAG_JS="$JS" "$APP" "$FILE" "${EXTRA[@]}" > "$LOG" 2>&1 &
PID=$!
for ((i = 0; i < TIMEOUT; i++)); do sleep 1; grep -qE "\] (DONE|FAIL)|uncaught|unhandled" "$LOG" && break; done
sleep 1; kill $PID 2>/dev/null || true; wait $PID 2>/dev/null || true
grep -av '^\s*$' "$LOG"
rm -rf "$PROFILE"

