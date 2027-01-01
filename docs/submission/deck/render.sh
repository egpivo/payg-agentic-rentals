#!/usr/bin/env bash
# Renders the pitch deck and the brand images served by payg-staging (apps/cloudflare/src/staging):
#   pitch/payg-pitch-deck.pdf   the 7-slide deck (1920x1080 pages)
#   pitch/slide-N.png           one 1280x720 image per slide, shown on /pitch
#   icons/og-image.png          1200x630 Open Graph image (og-image.html)
#   icons/favicon-16.png        16x16 favicon: the 16px PNG entry of icons/favicon.ico (PR #64), extracted
# Needs a headless Chromium: set CHROME, or it uses Playwright's headless shell in ~/.cache/ms-playwright.
set -euo pipefail
cd "$(dirname "$0")"
CHROME="${CHROME:-$(ls -d "$HOME"/.cache/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell 2>/dev/null | tail -1)}"
[ -x "$CHROME" ] || { echo "Set CHROME to a headless Chromium binary" >&2; exit 1; }
STAGING="$(cd ../../../apps/cloudflare/src/staging && pwd)"
OUT="$STAGING/pitch"
mkdir -p "$OUT"
F=(--headless --no-sandbox --disable-gpu --hide-scrollbars --allow-file-access-from-files --virtual-time-budget=3000)
shot() { "$CHROME" "${F[@]}" "$@" >/dev/null 2>&1; }

"$CHROME" "${F[@]}" --no-pdf-header-footer --print-to-pdf="$OUT/payg-pitch-deck.pdf" "file://$PWD/deck.html" >/dev/null 2>&1
N=$(grep -c '<section class="slide' deck.html)
for i in $(seq 1 "$N"); do
  shot --window-size=1920,1080 --force-device-scale-factor=0.6666667 --screenshot="$OUT/slide-$i.png" "file://$PWD/deck.html?s=$i"
done
shot --window-size=1200,630 --screenshot="$STAGING/icons/og-image.png" "file://$PWD/og-image.html"
node -e 'const fs=require("fs"),p=process.argv[1],b=fs.readFileSync(p+"/favicon.ico");for(let i=0;i<b.readUInt16LE(4);i++){const o=6+16*i;if(b[o]===16){const sz=b.readUInt32LE(o+8),off=b.readUInt32LE(o+12);fs.writeFileSync(p+"/favicon-16.png",b.subarray(off,off+sz))}}' "$STAGING/icons"
echo "rendered: payg-pitch-deck.pdf, $N slides, og-image.png, favicon-16.png"
