#!/usr/bin/env bash
# Turns a generated sprite sheet into a uniform sheet for assets/art/: cuts ROWS x COLS cells,
# snaps alpha to on/off (generators leave a faint haze), trims each frame, pads all frames to one box anchored bottom-centre (so feet do not jump
# between frames), and scales so a frame is HEIGHT px tall.
# Usage: scripts/slice-art.sh <in.png> <out.png> <rows> <cols> <height>
# ImageMagick has no in-process equivalent here, hence the external tool.
set -euo pipefail
# Pin locale/clock/epoch before the first external tool (bun/magick probes
# below), as in scripts/typecheck.sh: sort order, version strings and any
# timestamped output must not read ambient LC_ALL/TZ/SDE. MAGICK_TEMPORARY_PATH
# is honoured by ImageMagick itself; do not let ambient env redirect scratch.
# Honor a caller's SOURCE_DATE_EPOCH; default 0 when unset/non-integer or past
# the safe-integer ceiling (9007199254740991, see typecheck.sh): exported
# verbatim a past-ceiling epoch diverges across int64/double parsers.
# Leading zeros are stripped only for the compare; a valid value is exported
# untouched.
export LC_ALL=C TZ=UTC NODE_ENV=test MAGICK_TEMPORARY_PATH="${TMPDIR:-/tmp}"
case "${SOURCE_DATE_EPOCH:-}" in ""|*[!0-9]*) export SOURCE_DATE_EPOCH=0 ;; *) export SOURCE_DATE_EPOCH ;; esac
if [ "$SOURCE_DATE_EPOCH" != "0" ]; then
  sde_norm="${SOURCE_DATE_EPOCH#0}"
  while [ -n "$sde_norm" ] && [ "${sde_norm#0}" != "$sde_norm" ]; do sde_norm="${sde_norm#0}"; done
  [ -n "$sde_norm" ] || sde_norm=0
  if [ "${#sde_norm}" -gt 16 ] || { [ "${#sde_norm}" -eq 16 ] && [ "$sde_norm" \> "9007199254740991" ]; }; then export SOURCE_DATE_EPOCH=0; fi
  unset sde_norm
fi
# Explicit help is a successful read of the documented invocation, not a
# usage error: print to stdout and exit 0 so `bun run slice-art --help`
# (via --) and the direct form both read as discoverability, while a
# wrong argument count below stays a refusal (exit 2, usage on stderr).
if [[ $# -eq 1 && ( $1 == "-h" || $1 == "--help" ) ]]; then
  echo "Usage: $0 <in.png> <out.png> <rows> <cols> <height>"
  exit 0
fi
if [[ $# -ne 5 ]]; then
  echo "Usage: $0 <in.png> <out.png> <rows> <cols> <height>" >&2
  exit 2
fi
# Same bun pin as scripts/check.sh / scripts/typecheck.sh (read from
# .tool-versions beside this script, fail closed): sheets cut under an
# ambient Bun (the documented invocation is `bun run slice-art`) must
# not publish behind the gate's back on a different toolchain.
script_dir="$(cd -- "$(dirname -- "$0")" && pwd)"
if ! command -v bun >/dev/null 2>&1; then
  echo 'slice-art.sh: bun not found on PATH — install the pinned bun 1.4.5 (.tool-versions) first' >&2
  exit 127
fi
expected_bun=$(awk '$1 == "bun" { print $2; exit }' "$script_dir/../.tool-versions" 2>/dev/null || true)
case "$expected_bun" in
  *[!0-9.]*|'') echo "slice-art.sh: could not read bun pin from .tool-versions ('$expected_bun') — refusing without a named pin" >&2; exit 127 ;;
esac
actual_bun=$(bun --version 2>/dev/null || echo missing)
if [ "$actual_bun" != "$expected_bun" ]; then
  echo "slice-art.sh: bun $actual_bun on PATH, sheets are cut with bun $expected_bun (.tool-versions, packageManager, CI) — refusing on the ambient toolchain" >&2
  exit 127
fi
command -v magick >/dev/null 2>&1 || { echo "slice-art.sh: magick (ImageMagick) not found on PATH" >&2; exit 127; }
# Magick is the one build tool with no version pin anywhere (.tool-versions
# names only bun): PNG bytes it emits (filter choice, zlib stream, chunk
# set) are version-dependent, so an ambient 6.x/7.x silently re-cuts every
# sheet differently. Pin the 7.x line `magick` itself implies (the v6
# `convert` CLI is a different tool with different defaults) and name the
# pin in the refusal, like the bun/shellcheck pins: a local pass on an
# unpinned magick must not turn red only where the sheet is re-cut.
magick_version=$(magick --version 2>/dev/null | head -n 1 || true)
case "$magick_version" in
  *"Version: ImageMagick 7."*) ;;
  *) echo "slice-art.sh: magick '$magick_version' on PATH, sheets are cut with ImageMagick 7.x ('magick' CLI) — refusing to publish on an unpinned/different line; install ImageMagick 7 (magick on PATH), then rerun" >&2; exit 127 ;;
esac
in=$1 out=$2 rows=$3 cols=$4 height=$5
# Cap at 9 digits: bash arithmetic is signed 64-bit and wraps silently past 2^63-1, so a
# 23-digit argument would pass a plain digit check and wrap to a different (even negative) value.
for n in "$rows" "$cols" "$height"; do
  [[ $n =~ ^[1-9][0-9]{0,8}$ ]] || { echo "slice-art.sh: rows/cols/height must be positive integers of at most 9 digits, got '$n'" >&2; exit 2; }
done
# Cap the frame count, not just each dimension: rows*cols feeds the per-frame
# loops and the framefiles array below, so 999999999x999999999 (each within the
# 9-digit cap, product ~1e18) would spin ~1e18 loop iterations / exhaust memory
# building the file list instead of refusing. Division form avoids relying on
# the 64-bit product bound. 1e6 frames is far above any sprite sheet.
max_frames=1000000
if (( rows > max_frames / cols )); then
  echo "slice-art.sh: rows*cols must be at most $max_frames frames, got ${rows}x${cols}" >&2
  exit 2
fi
[[ -f $in ]] || { echo "slice-art.sh: input not found: $in" >&2; exit 2; }
# Scratch dir under the system temp dir only: $PWD would pollute the source tree
# (and a stale scratch dir from an interrupted run leaks). Locale/epoch and
# MAGICK_TEMPORARY_PATH were pinned above, before the first tool call.
work=$(mktemp -d "${TMPDIR:-/tmp}/slice.XXXXXX")
trap 'rm -rf "$work"' EXIT

# Snapshot the input into the scratch dir before any read: identify and the crop below
# read $in twice, and a concurrent generator/writer replacing $in between them made the
# crop split the NEW sheet by the OLD sheet's geometry (wrong tiles, or a divisibility
# refusal on a sheet that never matched the grid) — a TOCTOU across the two reads. One
# copy is the single version both reads see; a writer racing the copy itself yields a
# torn snapshot the verify identify below still refuses (dimensions must match exactly).
in_snapshot="$work/in.png"
cp -- "$in" "$in_snapshot" || { echo "slice-art.sh: could not snapshot input '$in'; refusing to publish" >&2; exit 2; }

in_dims=$(magick identify -format '%w %h' "$in_snapshot") || { echo "slice-art.sh: could not identify dimensions of '$in'" >&2; exit 2; }
read -r w h <<<"$in_dims"
# `set -u` only: an empty/non-numeric identify means the input was not an image; arithmetic on
# "" would read as 0 and pass the divisibility check below, cropping nothing.
# Command substitution (not `< <(...)`, which hides magick's exit status — same fix as the
# batched frame identify below): an identify that prints plausible dimensions then fails
# mid-read must refuse here, not proceed on the partial output.
[[ $w =~ ^[1-9][0-9]*$ && $h =~ ^[1-9][0-9]*$ && ${#w} -le 9 && ${#h} -le 9 ]] || { echo "slice-art.sh: could not identify positive dimensions of '$in' (got '${w}x${h}')" >&2; exit 2; }
# Refuse a sheet the grid does not divide: integer division would silently drop the right/bottom edge.
(( w % cols == 0 && h % rows == 0 )) || { echo "slice-art.sh: ${w}x${h} does not split into ${rows}x${cols} frames" >&2; exit 2; }
cw=$((w / cols)) ch=$((h / rows))
maxw=1 maxh=1
# Refused runs decide nothing: a short frame list is a refusal (exit 2), never a pass.
# One magick process for the whole crop+trim pass instead of fork+exec per frame
# (rows*cols spawns: 12 for a 3x4 sheet; no wall-time figure is claimed for the
# batched form — no interleaved base is kept in this repo, and the call count
# is pinned by process counts in tests/art.test.ts, not by timings). A single
# `-crop cw x ch` (no offsets) tiles the input into
# cw-by-ch cells in row-major order; because the divisibility check above already
# refused any sheet whose grid does not divide exactly, those tiles are precisely
# the per-cell crops the old loop ran (cell r,c = tile r*cols+c). The threshold and
# trim ops after the crop apply to every tile before writing, exactly as the
# per-frame loop applied them, and the `%d` output pattern numbers the tiles
# 0..rows*cols-1 in that same order, so the batched identify below consumes the
# same frame order it always did.
frame_count_total=$((rows * cols))
framefiles=()
for ((i = 0; i < frame_count_total; i++)); do
  framefiles+=("$work/f_${i}.png")
done
magick "$in_snapshot" -crop "${cw}x${ch}" +repage -channel A -threshold 50% +channel -fuzz 8% -trim +repage "$work/f_%d.png" || { echo "slice-art.sh: batched crop of '$in' failed; refusing to publish" >&2; exit 2; }
# A tiling crop that yields the wrong tile count (e.g. a magick that exits 0 but
# drops a tile) must refuse here, not leave the identify below to undercount: the
# count check after the batched identify already requires one line per expected
# frame, but a missing tile file would make identify fail on a nonexistent input
# rather than report the shortfall — require every expected tile on disk first.
# One find instead of a stat per frame: at the 1e6-frame cap the per-frame
# `[[ -f ]]` loop paid a syscall per tile (the batched identify and assembly
# below already take the whole list in one process, so this was the lone
# per-frame syscall cost left before them). Count the f_*.png names in $work;
# every expected tile is f_<0..n-1>.png, so a short count names a dropped tile
# (the identify below would refuse a missing file less plainly). Extra names
# cannot hide a missing tile: the count must equal frame_count_total exactly,
# and the identify consumes only the expected names.
work_frame_count=$(find "$work" -maxdepth 1 -name 'f_*.png' -type f | wc -l)
work_frame_count=${work_frame_count//[[:space:]]/}
[[ $work_frame_count =~ ^[0-9]+$ ]] || { echo "slice-art.sh: batched crop of '$in' did not produce a countable frame list; refusing to publish" >&2; exit 2; }
((10#$work_frame_count == frame_count_total)) || { echo "slice-art.sh: batched crop of '$in' did not produce $frame_count_total frames (found $work_frame_count); refusing to publish" >&2; exit 2; }
# One batched identify for every frame instead of a subprocess (fork+exec) per frame:
# `identify` prints one "W H" line per file in argument order, so the loop below consumes
# the same dimensions in the same order and validates each exactly as before. Capture the
# output instead of a process substitution: `< <(magick ...)` hides magick's exit status
# (`set -o pipefail` does not cover it), so an identify that fails mid-list (lines read so
# far still consumed as complete) would read as a short loop, silently undercount maxw/maxh,
# and publish geometry from a truncated frame list. Command substitution preserves the
# status; capture it explicitly and require one line per frame.
frame_dims=$(magick identify -format '%w %h\n' "${framefiles[@]}") || { echo "slice-art.sh: batched identify of cropped frames failed; could not identify cropped frame dimensions" >&2; exit 2; }
frame_count=0
while read -r fw fh; do
  [[ -n $fw ]] || continue
  frame_count=$((frame_count + 1))
  [[ $fw =~ ^[0-9]+$ && $fh =~ ^[0-9]+$ && ${#fw} -le 9 && ${#fh} -le 9 ]] || { echo "slice-art.sh: could not identify cropped frame dimensions (got '${fw}x${fh}')" >&2; exit 2; }
  # 10# forces decimal: a leading-zero dimension ("08"/"010") is octal in bash arithmetic
  # ("08" errors, "010" reads as 8), silently shrinking the padding box (and the scaling
  # below, which derives from maxw/maxh) instead of the printed size. The input/verify
  # identifies are already guarded by ^[1-9] (no leading zero), this one was not.
  ((10#$fw > maxw)) && maxw=$((10#$fw))
  ((10#$fh > maxh)) && maxh=$((10#$fh))
done <<<"$frame_dims"
((frame_count == ${#framefiles[@]} && frame_count == frame_count_total)) || { echo "slice-art.sh: batched identify returned ${frame_count} of ${#framefiles[@]} cropped frame dimensions; identified ${frame_count} cropped frames, expected ${frame_count_total}; refusing to guess the padding box; refusing to publish" >&2; exit 2; }
pad=$((maxh / 16))
bw=$((maxw + 2 * pad)) bh=$((maxh + pad))
# Rounded-to-nearest width, computed as (bw*height)/bh + 1/2 without letting bw*height overflow:
# decompose height = q*bh + r, so fw = bw*q + (bw*r + bh/2)/bh. Terms stay within ~1e9 * max dimension.
# Refuse before computing: bw*q (resp. bw*r) for the widest legal 9-digit box and height
# passes int64 (999999999*999999999 is ~1e18, cols up to 1e6), wrapping bash int64 silently
# into a bogus fw the int64 sheet-size refusal below then waves through as a small number.
# Division form: bw*q <= MAX must hold with headroom for the +(bw*r+bh/2)/bh term (< bw+1),
# checked as q <= MAX/(bw+1)... in integer division bw+1 cannot overflow for 9-digit bw.
q=$((height / bh)) r=$((height % bh))
((bw <= 9223372036854775807 / (q + 1) && bw <= 9223372036854775807 / (r + 1))) || { echo "slice-art.sh: ${bw}x${bh} box scaled to height ${height} overflows the exactly-representable width; refusing to publish" >&2; exit 2; }
fw=$((bw * q + (bw * r + bh / 2) / bh))
# A box far wider-relative-to-height than the target height rounds to width 0, which ImageMagick
# rejects ("0xH") or no-ops; the frame must be at least 1px wide.
((fw >= 1)) || { echo "slice-art.sh: ${bw}x${bh} box scaled to height ${height} rounds to width ${fw}; use a taller height" >&2; exit 2; }
# The verify below multiplies cols*fw (and rows*height) in bash int64 arithmetic: with the
# widest legal 9-digit box and height, fw approaches 1e18 and cols (up to the 1e6 frame cap)
# takes cols*fw past 2^63-1, wrapping silently — the wrapped product then compares against
# the output width string by accident rather than by geometry, and the refusal message
# prints the wrapped lie as the expected size. Refuse up front, in division form (no product
# computed): the sheet must fit int64 exactly, which any real image does by orders of
# magnitude (fw itself is already bounded by the terms above staying in int64).
((fw <= 9223372036854775807 / cols && height <= 9223372036854775807 / rows)) || { echo "slice-art.sh: ${cols}x${rows} frames of ${fw}x${height} exceed the exactly-representable sheet size; refusing to publish" >&2; exit 2; }
exp_w=$((cols * fw)) exp_h=$((rows * height))
# One magick process for the whole extent+resize+append assembly instead of
# fork+exec per frame and per row: `-append`/`+append` are operators on the
# in-memory image list, so grouping the resized frames by row and appending
# twice in-process yields the sheet the per-row processes wrote, in the same
# row-major order. `\( ... \+append \)` groups `cols` consecutive frames per
# row; the outer `-append` stacks the `rows` results. A failed assembly must
# refuse, never publish: the grouped append previously ran unchecked.
row_args=()
for ((r = 0; r < rows; r++)); do
  row_args+=( '\\(' )
  for ((c = 0; c < cols; c++)); do
    row_args+=( "$work/f_$((r * cols + c)).png" -background none -gravity south -extent "${bw}x${bh}" -filter box -resize "${fw}x${height}!" )
  done
  row_args+=( '\+append' '\)' )
done
magick "${row_args[@]}" -append -strip -define png:exclude-chunk=time,text "$work/sheet.png" || { echo "slice-art.sh: batched extent/resize/append of cropped frames failed; refusing to publish" >&2; exit 2; }
# Publish atomically: write beside the target, then rename over it. Writing $out in
# place leaves a half-written PNG for any concurrent reader (embed-art, a viewer) if
# this run is interrupted, and two runs to the same $out would interleave. The temp
# file shares $out's directory so the rename stays on one filesystem.
outdir=$(dirname -- "$out")
tmpout=$(mktemp "${outdir}/.slice-out.XXXXXX") || { echo "slice-art.sh: could not create a publish temp beside '$out'; refusing to publish" >&2; exit 2; }
# BSD mktemp templates must end in XXXXXX (no suffix); the publish needs a
# .png name for magick/embed-art, so append it after creation (the temp
# starts empty; the assembled sheet is moved onto it below). Arm cleanup
# for both names before the rename so an interrupt in between leaks neither.
trap 'rm -rf "$work" "$tmpout" "${tmpout}.png"' EXIT
mv -- "$tmpout" "${tmpout}.png" || { echo "slice-art.sh: could not name publish temp beside '$out'; refusing to publish" >&2; exit 2; }
tmpout="${tmpout}.png"
# exclude-chunk drops the encoder's wall-clock (time) and text chunks
# (tEXt/iTXt/zTXt carry Creation Time/host strings) from the PNG bytes, so
# the same frames produce identical assets/art/*.png across runs/machines.
# Mirrors VOLATILE_PNG_CHUNKS in scripts/embed-art.ts (defense in depth: the
# sheets this cuts are already volatile-free, but a future text-bearing frame
# must not reintroduce host state via the publish path either). The assembled
# sheet was written beside the publish temp above; move it onto $tmpout for the
# verify identify and atomic rename.
mv -f -- "$work/sheet.png" "$tmpout" || { echo "slice-art.sh: could not stage assembled sheet for verification; refusing to publish" >&2; exit 2; }
# Refuse to publish a sheet whose size is not exactly cols x rows frames of fw x height:
# a magick that exits 0 but drops or mis-scales a frame (or a row append that loses a cell)
# would otherwise publish a corrupt sheet as success, and embed-art/tests would trust it.
out_dims=$(magick identify -format '%w %h' "$tmpout") || { echo "slice-art.sh: could not identify dimensions of the output sheet; refusing to publish" >&2; exit 2; }
read -r ow oh <<<"$out_dims"
# (Command substitution again: `< <(...)` hid a failing verify identify that printed the
# expected size then exited nonzero — proven to publish anyway — so the exit status must
# gate the rename, not just the printed dimensions.)
[[ $ow == "$exp_w" && $oh == "$exp_h" ]] || { echo "slice-art.sh: output is ${ow}x${oh}, expected ${exp_w}x${exp_h} (${cols}x${rows} frames of ${fw}x${height}); refusing to publish" >&2; exit 2; }
# Pin the published mode before the rename: mktemp created $tmpout 0600, and a
# same-filesystem `mv -f` onto it replaces the staging copy while keeping the
# temp's inode/mode, so the sheet would publish 0600 vs the tracked 0644 —
# and `bun pm pack` copies on-disk modes into the tarball, making the shipped
# bytes depend on this script's temp file instead of the source tree.
chmod 0644 "$tmpout" || { echo "slice-art.sh: could not pin mode 0644 on the output sheet; refusing to publish" >&2; exit 2; }
mv -f -- "$tmpout" "$out"
trap 'rm -rf "$work"' EXIT
# No post-publish re-identify of $out by name: between the rename and a second identify a
# concurrent run publishing the same $out replaces it (last rename wins), and that file is
# *its* already-verified sheet -- re-reading it would fail this run spuriously (or, worse,
# report the other run's geometry as ours). The rename is atomic on one filesystem, so the
# published bytes are exactly the temp verified above; $ow/$oh are this run's dimensions.
echo "$out ${ow}x${oh} frame=${fw}x${height}"
