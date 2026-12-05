#!/bin/sh
# Regenerates the app icons from make_icon.swift: icon-1024.png, the macOS .icns and the PNG Tauri uses.
set -e
cd "$(dirname "$0")"
swift make_icon.swift icon-1024.png
rm -rf icon.iconset && mkdir icon.iconset
for s in 16 32 128 256 512; do
  sips -z $s $s icon-1024.png --out icon.iconset/icon_${s}x${s}.png >/dev/null
  d=$((s * 2)); sips -z $d $d icon-1024.png --out icon.iconset/icon_${s}x${s}@2x.png >/dev/null
done
iconutil -c icns icon.iconset -o ../src-tauri/icons/icon.icns
sips -z 512 512 icon-1024.png --out ../src-tauri/icons/icon.png >/dev/null
rm -rf icon.iconset
echo "icons written to apps/desktop/src-tauri/icons/"
