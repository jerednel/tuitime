#!/bin/sh
# Convert docs/*.svg screenshots to 2x PNGs via headless Chrome.
set -e
cd "$(dirname "$0")/.."
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
for f in docs/*.svg; do
  png="${f%.svg}.png"
  w=$(sed -n 's/.*<svg[^>]* width="\([0-9.]*\)".*/\1/p' "$f" | head -1 | cut -d. -f1)
  h=$(sed -n 's/.*<svg[^>]* height="\([0-9.]*\)".*/\1/p' "$f" | head -1 | cut -d. -f1)
  "$CHROME" --headless --disable-gpu --force-device-scale-factor=2 \
    --window-size="$w,$h" --screenshot="$png" "file://$PWD/$f" 2>/dev/null
  echo "wrote $png"
done
