#!/usr/bin/env bash
# =============================================================================
# Regenerate the theme icon set from assets/noteflow-icon.png — the square,
# transparent master artwork, kept cropped to its ink so it doubles as the
# project icon anywhere a square is asked for. Run after replacing the source,
# then commit both it and the output.
#
# ImageMagick 7 only. Keep the master a PNG: the SVG delegate flattens
# transparency onto white, and `-extent` pads white without `-background none`.
# =============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

SRC="assets/noteflow-icon.png"
OUT="themes/default/img"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

command -v magick >/dev/null || { echo "ImageMagick 7 (magick) is required" >&2; exit 1; }

PNG8="-strip -depth 8 -define png:compression-level=9 -define png:color-type=6"

# Crop to the ink and pad it to a square, so the same artwork serves a tab, a
# home screen and any other square slot. The box comes from a thresholded alpha
# mask: a generator's canvas carries a near-zero alpha residue that defeats
# -trim.
read -r W H X Y < <(magick "$SRC" -alpha extract -threshold 3% -format '%@\n' info: | tr 'x+' '   ')
SIDE=$(( W > H ? W : H ))
magick "$SRC" -crop "${W}x${H}+${X}+${Y}" +repage \
  -background none -gravity center -extent "${SIDE}x${SIDE}" "$TMP/square.png"

magick "$TMP/square.png" -filter Lanczos -resize 144x144 $PNG8 "$OUT/mark.png"

magick "$TMP/square.png" -filter Lanczos -resize 112x112 $PNG8 "$OUT/favicon.png"

magick -size 180x180 xc:'#f4f8ff' \
  \( "$TMP/square.png" -filter Lanczos -resize 164x164 \) \
  -gravity center -compose over -composite -strip -depth 8 \
  -define png:compression-level=9 -define png:color-type=6 "$OUT/apple-touch-icon.png"

echo "✓ icons: $(ls -1 "$OUT"/*.png | tr '\n' ' ')"
