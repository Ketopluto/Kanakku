#!/bin/sh
# Runs the UI smoke test in headless Chrome (set CHROME=... for another browser).
cd "$(dirname "$0")/.."
KANAKKU_TOOLS="$PWD/../tests/tools"; . "$KANAKKU_TOOLS/platform.sh"
OUT=.ui-test.html
sed 's#</body>#<script src="tests/ui-smoke.js"></script></body>#' index.html > $OUT
PROFILE=$(mktemp -d)
# Chrome on Windows keeps running after it dumps the page: it gets 90 s, then is stopped
perl -e 'alarm shift; exec @ARGV' 90 "$CHROME" --headless=new --disable-gpu --user-data-dir="$PROFILE" --virtual-time-budget=15000 --dump-dom "$(file_url "$PWD/$OUT")" 2>/dev/null | sed -n '/<pre id="ui-results">/,/<\/pre>/p' | sed 's/<[^>]*>//g; s/&lt;/</g; s/&gt;/>/g; s/&amp;/\&/g; s/&quot;/"/g'
rm -rf "$PROFILE" $OUT
