# SPDX-License-Identifier: WTFPL
# Sourced by the test runners: the tools they need on this machine (macOS, Windows under Git Bash, Linux).
#   JSC        macOS's built-in JavaScriptCore shell; elsewhere tests/tools/jsc (Node with jsc's globals)
#   python3    on Windows `python`, in UTF-8, with its output in \n line ends as on the other systems
#   CHROME     Google Chrome where it is normally installed
#   file_url P the file:// URL of the absolute path P
#   native_path P  P as the system writes it (C:\... on Windows), for programs that compare paths
# Each of JSC and CHROME can be set beforehand to use another. A /bin/sh script sets KANAKKU_TOOLS to this
# folder before sourcing it (sh has no BASH_SOURCE).
KANAKKU_TOOLS="${KANAKKU_TOOLS:-$(cd "$(dirname "${BASH_SOURCE:-$0}")" && pwd)}"
if [ -z "$JSC" ]; then
  JSC=/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc
  [ -x "$JSC" ] || JSC="$KANAKKU_TOOLS/jsc"
fi
file_url() { printf 'file://%s' "$1"; }
native_path() { printf '%s' "$1"; }
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*)
    export PYTHONUTF8=1
    python3() { command python "$@" | tr -d '\r'; return "${PIPESTATUS[0]}"; }
    file_url() { printf 'file:///%s' "$(cygpath -m "$1")"; }
    native_path() { cygpath -w "$1"; }
    : "${CHROME:=C:/Program Files/Google/Chrome/Application/chrome.exe}" ;;
  Darwin) : "${CHROME:=/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}" ;;
  *) : "${CHROME:=$(command -v google-chrome || command -v chromium || echo google-chrome)}" ;;
esac
export CHROME
