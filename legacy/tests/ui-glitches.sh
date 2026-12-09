#!/bin/sh
# Runs tests/app/ui_glitches.js on the page alone in headless Chrome (macOS path; set CHROME=... elsewhere), at
# 1x and 2x, light and dark. The app check (tests/app/run_app_check.sh) runs the same file in the app itself.
cd "$(dirname "$0")/.."
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
SHIM=.glitch-shim.js; OUT=.glitch-test.html; CHECK=.glitch-check.js
cat > $SHIM <<'JS'
window.__out = [];
window.log = function (m) { window.__out.push(String(m)); };
window.sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
window.table = function () { return new Promise(function (r) { (function w() { if (window.OX && OX.app && OX.Ribbon) r(); else setTimeout(w, 30); })(); }); };
setTimeout(function () { if (!document.getElementById('glitch-results')) { const p = document.createElement('pre'); p.id = 'glitch-results'; p.textContent = window.__out.join('\n') + '\nFAIL: timed out'; document.body.appendChild(p); } }, 55000);
window.__run = function (src) { const theme = new URLSearchParams(location.search).get('theme'); document.documentElement.setAttribute('data-theme', theme || 'light');
  (new Function('return (async function () {' + src + '\n})();'))().catch(function (e) { log('FAIL: ' + e.message); }).then(function () {
    const p = document.createElement('pre'); p.id = 'glitch-results'; p.textContent = window.__out.join('\n'); document.body.appendChild(p); }); };
JS
python3 -c "import json,sys; print('window.__run(' + json.dumps(open(sys.argv[1]).read()) + ');')" ../tests/app/ui_glitches.js > $CHECK
sed "s#</body>#<script src=\"$SHIM\"></script><script src=\"$CHECK\"></script></body>#" index.html > $OUT
st=0
for dpr in ${DPRS:-1 2}; do for theme in ${THEMES:-light dark}; do
  PROFILE=$(mktemp -d)
  res=$("$CHROME" --headless=new --disable-gpu --user-data-dir="$PROFILE" --force-device-scale-factor=$dpr --window-size=1800,900 --virtual-time-budget=60000 --dump-dom "file://$PWD/$OUT?theme=$theme" 2>/dev/null | sed -n '/<pre id="glitch-results">/,/<\/pre>/p' | sed 's/<[^>]*>//g; s/&lt;/</g; s/&gt;/>/g; s/&amp;/\&/g; s/&quot;/"/g')
  rm -rf "$PROFILE"
  echo "== ${dpr}x $theme ($(echo "$res" | grep -c "^ok   ") ok)"; echo "$res" | grep -v "^ok   " ; echo "$res" | grep -E "(menus|dialogs|panes) \(" | sed "s/.*ok   /ok   /" | cut -c1-220
  echo "$res" | grep -q "^DONE" && ! echo "$res" | grep -q "FAIL" || st=1
done; done
rm -f $SHIM $OUT $CHECK
exit $st
