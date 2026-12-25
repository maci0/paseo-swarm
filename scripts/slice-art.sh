#!/usr/bin/env bash
# Turn a generated sprite sheet into a uniform sheet for assets/art/. Cuts ROWS x COLS
# cells, snaps alpha to on or off (generators leave a faint haze), trims each frame, pads
# all frames to one box anchored bottom-centre so feet do not jump between frames, and
# scales so a frame is HEIGHT px tall. Needs ImageMagick 7.
set -euo pipefail
export LC_ALL=C TZ=UTC NODE_ENV=test MAGICK_TEMPORARY_PATH="${TMPDIR:-/tmp}"
# Same rule as check.sh: 0 when unset, not digits, or past 2^53-1.
case "${SOURCE_DATE_EPOCH:-}" in ""|*[!0-9]*) export SOURCE_DATE_EPOCH=0 ;; *) export SOURCE_DATE_EPOCH ;; esac
if [ "$SOURCE_DATE_EPOCH" != "0" ]; then
  sde_norm="${SOURCE_DATE_EPOCH#"${SOURCE_DATE_EPOCH%%[^0]*}"}"
  [ -n "$sde_norm" ] || sde_norm=0
  if [ "${#sde_norm}" -gt 16 ] || { [ "${#sde_norm}" -eq 16 ] && [ "$sde_norm" -gt 9007199254740991 ]; }; then export SOURCE_DATE_EPOCH=0; fi
  unset sde_norm
fi
if [[ $# -eq 1 && ( $1 == "-h" || $1 == "--help" ) ]]; then
  echo "Usage: $0 <in.png> <out.png> <rows> <cols> <height>"
  exit 0
fi
if [[ $# -ne 5 ]]; then
  echo "Usage: $0 <in.png> <out.png> <rows> <cols> <height>" >&2
  exit 2
fi
script_dir="$(cd -- "$(dirname -- "$0")" && pwd)"
if ! command -v bun >/dev/null 2>&1; then
  echo 'slice-art.sh: bun not found on PATH; install the version in .tool-versions' >&2
  exit 127
fi
command -v awk >/dev/null 2>&1 || { echo "slice-art.sh: 'awk' not found on PATH" >&2; exit 127; }
expected_bun=$(awk '$1 == "bun" { print $2; exit }' "$script_dir/../.tool-versions" 2>/dev/null || true)
case "$expected_bun" in
  *[!0-9.]*|'') echo "slice-art.sh: no bun version in .tool-versions (read '$expected_bun')" >&2; exit 127 ;;
esac
actual_bun=$(bun --version 2>/dev/null || echo missing)
if [ "$actual_bun" != "$expected_bun" ]; then
  echo "slice-art.sh: bun $actual_bun on PATH, need $expected_bun (.tool-versions)" >&2
  exit 127
fi
command -v magick >/dev/null 2>&1 || { echo "slice-art.sh: magick (ImageMagick) not found on PATH" >&2; exit 127; }
# ImageMagick 6 has other defaults and would cut the sheets differently.
magick_version=$(magick --version 2>/dev/null | head -n 1 || true)
case "$magick_version" in
  *"Version: ImageMagick 7."*) ;;
  *) echo "slice-art.sh: need ImageMagick 7, found '$magick_version'" >&2; exit 127 ;;
esac
in=$1 out=$2 rows=$3 cols=$4 height=$5
# Bash integers wrap silently past 2^63-1, hence the digit caps here and the divisions
# below.
for n in "$rows" "$cols" "$height"; do
  [[ $n =~ ^[1-9][0-9]{0,8}$ ]] || { echo "slice-art.sh: rows/cols/height must be positive integers of at most 9 digits, got '$n'" >&2; exit 2; }
done
# Each frame is an array entry and a file.
max_frames=1000000
if (( rows > max_frames / cols )); then
  echo "slice-art.sh: rows*cols must be at most $max_frames frames, got ${rows}x${cols}" >&2
  exit 2
fi
[[ -f $in ]] || { echo "slice-art.sh: input not found: $in" >&2; exit 2; }
work=$(mktemp -d "${TMPDIR:-/tmp}/slice.XXXXXX")
trap 'rm -rf "$work"' EXIT

# The input is read twice; a copy keeps both reads on the same bytes.
in_snapshot="$work/in.png"
cp -- "$in" "$in_snapshot" || { echo "slice-art.sh: could not copy '$in'" >&2; exit 2; }

# Command substitution, not `< <(...)`, which would hide a failing exit code.
in_dims=$(magick identify -format '%w %h' "$in_snapshot") || { echo "slice-art.sh: could not identify dimensions of '$in'" >&2; exit 2; }
read -r w h <<<"$in_dims"
[[ $w =~ ^[1-9][0-9]*$ && $h =~ ^[1-9][0-9]*$ && ${#w} -le 9 && ${#h} -le 9 ]] || { echo "slice-art.sh: could not identify positive dimensions of '$in' (got '${w}x${h}')" >&2; exit 2; }
# Integer division would silently drop the right or bottom edge.
(( w % cols == 0 && h % rows == 0 )) || { echo "slice-art.sh: ${w}x${h} does not split into ${rows}x${cols} frames" >&2; exit 2; }
cw=$((w / cols)) ch=$((h / rows))
maxw=1 maxh=1
frame_count_total=$((rows * cols))
framefiles=()
for ((i = 0; i < frame_count_total; i++)); do
  framefiles+=("$work/f_${i}.png")
done
# -crop without offsets writes the tiles row by row: cell r,c is f_<r*cols+c>.png.
magick "$in_snapshot" -crop "${cw}x${ch}" +repage -channel A -threshold 50% +channel -fuzz 8% -trim +repage "$work/f_%d.png" || { echo "slice-art.sh: could not crop '$in'" >&2; exit 2; }
work_frame_count=$(find "$work" -maxdepth 1 -name 'f_*.png' -type f | wc -l)
work_frame_count=${work_frame_count//[[:space:]]/}
[[ $work_frame_count =~ ^[0-9]+$ ]] || { echo "slice-art.sh: could not count the cropped frames of '$in'" >&2; exit 2; }
((10#$work_frame_count == frame_count_total)) || { echo "slice-art.sh: cropping '$in' gave $work_frame_count frames, expected $frame_count_total" >&2; exit 2; }
# One "W H" line per frame, in argument order.
frame_dims=$(magick identify -format '%w %h\n' "${framefiles[@]}") || { echo "slice-art.sh: could not identify dimensions of the cropped frames" >&2; exit 2; }
frame_count=0
while read -r fw fh; do
  [[ -n $fw ]] || continue
  frame_count=$((frame_count + 1))
  [[ $fw =~ ^[0-9]+$ && $fh =~ ^[0-9]+$ && ${#fw} -le 9 && ${#fh} -le 9 ]] || { echo "slice-art.sh: could not identify dimensions of a cropped frame (got '${fw}x${fh}')" >&2; exit 2; }
  # 10# keeps a leading zero from reading as octal.
  ((10#$fw > maxw)) && maxw=$((10#$fw))
  ((10#$fh > maxh)) && maxh=$((10#$fh))
done <<<"$frame_dims"
((frame_count == ${#framefiles[@]} && frame_count == frame_count_total)) || { echo "slice-art.sh: identified ${frame_count} of ${frame_count_total} cropped frames" >&2; exit 2; }
pad=$((maxh / 16))
bw=$((maxw + 2 * pad)) bh=$((maxh + pad))
# fw = bw * height / bh, rounded to nearest, without forming bw * height.
q=$((height / bh)) r=$((height % bh))
((bw <= 9223372036854775807 / (q + 1) && bw <= 9223372036854775807 / (r + 1))) || { echo "slice-art.sh: ${bw}x${bh} box scaled to height ${height} overflows the frame width" >&2; exit 2; }
fw=$((bw * q + (bw * r + bh / 2) / bh))
# ImageMagick rejects a 0 px wide frame.
((fw >= 1)) || { echo "slice-art.sh: ${bw}x${bh} box scaled to height ${height} rounds to width ${fw}; use a taller height" >&2; exit 2; }
((fw <= 9223372036854775807 / cols && height <= 9223372036854775807 / rows)) || { echo "slice-art.sh: ${cols}x${rows} frames of ${fw}x${height} overflow the sheet size" >&2; exit 2; }
exp_w=$((cols * fw)) exp_h=$((rows * height))
row_args=()
for ((r = 0; r < rows; r++)); do
  # The operators follow the whole row: magick applies each one to every image read so
  # far, so repeating them per frame would rescale the earlier frames.
  row_args+=( '(' "${framefiles[@]:r * cols:cols}" -background none -gravity south -extent "${bw}x${bh}" -filter box -resize "${fw}x${height}!" +append ')' )
done
# Without time and text chunks the same frames give the same bytes on any machine.
magick "${row_args[@]}" -append -strip -define png:exclude-chunk=time,text "$work/sheet.png" || { echo "slice-art.sh: could not assemble the sheet" >&2; exit 2; }
outdir=$(dirname -- "$out")
# Written beside the target and renamed, so a reader never sees half a PNG.
tmpout=$(mktemp "${outdir}/.slice-out.XXXXXX") || { echo "slice-art.sh: could not create a file beside '$out'" >&2; exit 2; }
# BSD mktemp needs the template to end in XXXXXX, so .png is added afterwards.
trap 'rm -rf "$work" "$tmpout" "${tmpout}.png"' EXIT
mv -- "$tmpout" "${tmpout}.png" || { echo "slice-art.sh: could not rename the file beside '$out'" >&2; exit 2; }
tmpout="${tmpout}.png"
mv -f -- "$work/sheet.png" "$tmpout" || { echo "slice-art.sh: could not move the sheet beside '$out'" >&2; exit 2; }
out_dims=$(magick identify -format '%w %h' "$tmpout") || { echo "slice-art.sh: could not identify dimensions of the output sheet" >&2; exit 2; }
read -r ow oh <<<"$out_dims"
# magick can exit 0 after dropping or mis-scaling a frame.
[[ $ow == "$exp_w" && $oh == "$exp_h" ]] || { echo "slice-art.sh: output is ${ow}x${oh}, expected ${exp_w}x${exp_h} (${cols}x${rows} frames of ${fw}x${height})" >&2; exit 2; }
# mktemp creates 0600, and pack.sh ships only 0644.
chmod 0644 "$tmpout" || { echo "slice-art.sh: could not set mode 0644 on the sheet" >&2; exit 2; }
mv -f -- "$tmpout" "$out"
trap 'rm -rf "$work"' EXIT
# This run's own figures: another run may have replaced $out by now.
echo "$out ${ow}x${oh} frame=${fw}x${height}"
