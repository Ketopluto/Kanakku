#!/bin/sh
# SPDX-License-Identifier: WTFPL
# Builds the TypeScript UI: legacy/ts -> legacy/js (the scripts the app loads), then target/shortcuts.md from the
# keymap. The generated files are committed, so the app and the tests never need a build step to run.
#   legacy/tools/build_ui.sh           build
#   legacy/tools/build_ui.sh --check   exit 1 if any generated file is stale (compiled output, shortcut docs,
#                                      worker bundle)
# Needs Node (https://nodejs.org; ~/.local/node is used when present) and `npm ci` at the repository root.
set -e
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
KANAKKU_TOOLS="$ROOT/tests/tools"; . "$KANAKKU_TOOLS/platform.sh"
PATH="$HOME/.local/node/bin:$PATH"
command -v node >/dev/null || { echo "build_ui: Node.js is needed (https://nodejs.org)" >&2; exit 1; }
TSC="$ROOT/node_modules/.bin/tsc"
[ -x "$TSC" ] || npm ci --silent
if [ "$1" = "--check" ]; then
  TMP="$(mktemp -d)"
  trap 'rm -rf "$TMP"' EXIT
  "$TSC" -p legacy/tsconfig.json --outDir "$TMP"
  STALE=0
  for f in $(cd "$TMP" && find . -name '*.js' | sed 's#^\./##'); do
    cmp -s "$TMP/$f" "legacy/js/$f" || { echo "stale: legacy/js/$f (run legacy/tools/build_ui.sh)" >&2; STALE=1; }
  done
  node legacy/tools/gen_shortcuts.js --check || STALE=1
  (cd legacy && python3 tools/build_worker.py --check) || STALE=1
  exit $STALE
fi
"$TSC" -p legacy/tsconfig.json
node legacy/tools/gen_shortcuts.js
