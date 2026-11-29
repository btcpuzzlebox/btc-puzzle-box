#!/usr/bin/env bash
# Regenerates every PNG icon from icon.svg and tray.svg. Rasterizes with Electron (Chromium), downsizes with ImageMagick.
#   bash build/icon-src/make-icons.sh
set -euo pipefail
cd "$(dirname "$0")"; ROOT=../..; T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
ELECTRON="$ROOT/node_modules/.bin/electron"
DOT='<circle cx="400" cy="400" r="104" fill="#0f1226"/><circle cx="400" cy="400" r="80" fill="COLOR"/>'
state() { sed -e "s|TILE|$2|g" -e "s|EDGE|$3|g" -e "s|GLYPH_A|$4|g" -e "s|GLYPH_B|$5|g" -e "s|DOT|${6:+${DOT//COLOR/$6}}|" tray.svg > "$T/tray-$1.svg"; }
state ready   '#0f1226' '#e9e5ff' '#ddd6fe' '#5eead4' ''
state running '#0f1226' '#e9e5ff' '#ddd6fe' '#5eead4' '#5eead4'
state alert   '#0f1226' '#e9e5ff' '#ddd6fe' '#5eead4' '#fbbf24'
state idle    '#3a3d52' '#b8bccf' '#c9ccdb' '#9ea2b8' ''
args=(icon.svg "$T/icon.png" 512); for s in ready running alert idle; do args+=("$T/tray-$s.svg" "$T/tray-$s.png" 512); done
"$ELECTRON" raster.js "${args[@]}" 2>/dev/null
cp "$T/icon.png" "$ROOT/build/icon.png"
for s in ready running alert idle; do magick "$T/tray-$s.png" -filter Lanczos -resize 32x32 "PNG32:$ROOT/build/tray-$s.png"; done
I="$ROOT/app/icons"
magick "$T/icon.png" -resize 192x192 "PNG32:$I/icon-192.png"
magick "$T/icon.png" -define icon:auto-resize=48,32,16 "$ROOT/app/favicon.ico"
echo "icons written"
