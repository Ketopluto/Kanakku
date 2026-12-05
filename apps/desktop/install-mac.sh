#!/bin/sh
# Builds the desktop app in release mode and installs it as /Applications/Kanakku.app (found by Spotlight).
# Unsigned (ad-hoc signature); proper signing and notarization arrive in M8.
set -e
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
APP="${1:-/Applications}/Kanakku.app"
cd "$ROOT"
cargo build --release -p desktop --features tauri/custom-protocol
VERSION=$(grep -m1 '^version' Cargo.toml | sed 's/.*"\(.*\)"/\1/')
STAGE="$(mktemp -d)/Kanakku.app"
mkdir -p "$STAGE/Contents/MacOS" "$STAGE/Contents/Resources"
cp target/release/desktop "$STAGE/Contents/MacOS/Kanakku"
cp apps/desktop/src-tauri/icons/icon.icns "$STAGE/Contents/Resources/icon.icns"
cat > "$STAGE/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Kanakku</string>
  <key>CFBundleDisplayName</key><string>Kanakku</string>
  <key>CFBundleIdentifier</key><string>dev.kanakku.app</string>
  <key>CFBundleExecutable</key><string>Kanakku</string>
  <key>CFBundleIconFile</key><string>icon.icns</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.productivity</string>
  <key>LSMinimumSystemVersion</key><string>10.15</string>
  <key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
codesign --force --deep -s - "$STAGE" >/dev/null 2>&1 || true
rm -rf "$APP"
cp -R "$STAGE" "$APP"
touch "$APP"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$APP" 2>/dev/null || true
mdimport "$APP" 2>/dev/null || true
echo "installed $APP"
