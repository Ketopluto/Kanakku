#!/bin/sh
# Runs the UI smoke test in headless Chrome (macOS path; set CHROME=... elsewhere).
cd "$(dirname "$0")/.."
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
OUT=.ui-test.html
sed 's#</body>#<script src="tests/ui-smoke.js"></script></body>#' index.html > $OUT
PROFILE=$(mktemp -d)
"$CHROME" --headless=new --disable-gpu --user-data-dir="$PROFILE" --virtual-time-budget=15000 --dump-dom "file://$PWD/$OUT" 2>/dev/null | sed -n '/<pre id="ui-results">/,/<\/pre>/p' | sed 's/<[^>]*>//g; s/&lt;/</g; s/&gt;/>/g; s/&amp;/\&/g; s/&quot;/"/g'
rm -rf "$PROFILE" $OUT
