#!/usr/bin/env bash
# Turns a generated sprite sheet into a uniform sheet for assets/art/: cuts ROWS x COLS cells,
# snaps alpha to on/off (generators leave a faint haze), trims each frame, pads all frames to one box anchored bottom-centre (so feet do not jump
# between frames), and scales so a frame is HEIGHT px tall.
# Usage: scripts/slice-art.sh <in.png> <out.png> <rows> <cols> <height>
# ImageMagick has no in-process equivalent here, hence the external tool.
set -euo pipefail
if [[ $# -ne 5 ]]; then
  echo "Usage: $0 <in.png> <out.png> <rows> <cols> <height>" >&2
  exit 2
fi
command -v magick >/dev/null 2>&1 || { echo "slice-art.sh: magick (ImageMagick) not found on PATH" >&2; exit 127; }
in=$1 out=$2 rows=$3 cols=$4 height=$5
for n in "$rows" "$cols" "$height"; do
  [[ $n =~ ^[1-9][0-9]*$ ]] || { echo "slice-art.sh: rows/cols/height must be positive integers, got '$n'" >&2; exit 2; }
done
[[ -f $in ]] || { echo "slice-art.sh: input not found: $in" >&2; exit 2; }
work=$(mktemp -d "${MAGICK_TEMPORARY_PATH:-$PWD}/slice.XXXXXX")
trap 'rm -rf "$work"' EXIT

w=$(magick identify -format '%w' "$in")
h=$(magick identify -format '%h' "$in")
# Refuse a sheet the grid does not divide: integer division would silently drop the right/bottom edge.
(( w % cols == 0 && h % rows == 0 )) || { echo "slice-art.sh: ${w}x${h} does not split into ${rows}x${cols} frames" >&2; exit 2; }
cw=$((w / cols)) ch=$((h / rows))
maxw=1 maxh=1
for ((r = 0; r < rows; r++)); do
  for ((c = 0; c < cols; c++)); do
    f="$work/f_${r}_${c}.png"
    magick "$in" -crop "${cw}x${ch}+$((c * cw))+$((r * ch))" +repage -channel A -threshold 50% +channel -fuzz 8% -trim +repage "$f"
    fw=$(magick identify -format '%w' "$f") fh=$(magick identify -format '%h' "$f")
    ((fw > maxw)) && maxw=$fw
    ((fh > maxh)) && maxh=$fh
  done
done
pad=$((maxh / 16))
bw=$((maxw + 2 * pad)) bh=$((maxh + pad))
fw=$(((bw * height + bh / 2) / bh))
for ((r = 0; r < rows; r++)); do
  row=()
  for ((c = 0; c < cols; c++)); do
    magick "$work/f_${r}_${c}.png" -background none -gravity south -extent "${bw}x${bh}" -filter box -resize "${fw}x${height}!" "$work/p_${r}_${c}.png"
    row+=("$work/p_${r}_${c}.png")
  done
  magick "${row[@]}" +append "$work/row_$r.png"
done
rowsf=()
for ((r = 0; r < rows; r++)); do rowsf+=("$work/row_$r.png"); done
# Publish atomically: write beside the target, then rename over it. Writing $out in
# place leaves a half-written PNG for any concurrent reader (embed-art, a viewer) if
# this run is interrupted, and two runs to the same $out would interleave. The temp
# file shares $out's directory so the rename stays on one filesystem.
outdir=$(dirname -- "$out")
tmpout=$(mktemp "${outdir}/.slice-out.XXXXXX.png")
trap 'rm -rf "$work" "$tmpout"' EXIT
magick "${rowsf[@]}" -append -strip "$tmpout"
mv -f -- "$tmpout" "$out"
trap 'rm -rf "$work"' EXIT
echo "$out $(magick identify -format '%wx%h' "$out") frame=${fw}x${height}"
