// Animated GIF of a swarm's mention graph: one frame per post, MAX_FRAMES in all
// (150; past it, one frame per sampled post). Own GIF89a/LZW encoder, a 3x5 pixel
// font, no dependencies.
import { DONE, type Phase } from "../shared/replay";
import type { Post, Swarm } from "../shared/swarm";

const PALETTE = [
  [0x16, 0x16, 0x18], // 0 background (Canvas starts zeroed)
  [0x5a, 0x5a, 0x60], // 1 edge
  [0xe6, 0xe6, 0xe6], // 2 text
  [0x4c, 0xaf, 0x50], // 3 working
  [0xe0, 0xa0, 0x30], // 4 waiting
  [0x4a, 0x8f, 0xe7], // 5 message just sent
  [0x30, 0x30, 0x36], // 6 node fill / dim
  [0x8a, 0x8a, 0x90], // 7 muted text
] as const;
const EDGE = 1;
const TEXT = 2;
const WORKING = 3;
const WAITING = 4;
const FRESH = 5;
const FILL = 6;
const MUTED = 7;
const MIN_CODE_SIZE = 3; // 8 colours
const MAX_CODE = 4096;

const WIDTH = 720;
const COLS = 5;
const NODE_W = 130;
const NODE_H = 18;
const ROW_GAP = 56;
const TOP = 40;
const FONT_SCALE = 2;
const MAX_FRAMES = 150;
const FRAME_CS = 20;
const LAST_FRAME_CS = 300;

/** Rows top to bottom, 3 bits each. Unknown characters draw as blanks. */
const GLYPHS: Record<string, string> = {
  a: "010101111101101", b: "110101110101110", c: "011100100100011", d: "110101101101110",
  e: "111100110100111", f: "111100110100100", g: "011100101101011", h: "101101111101101",
  i: "111010010010111", j: "001001001101010", k: "101101110101101", l: "100100100100111",
  m: "101111111101101", n: "110101101101101", o: "010101101101010", p: "110101110100100",
  q: "010101101110011", r: "110101110101101", s: "011100010001110", t: "111010010010010",
  u: "101101101101111", v: "101101101101010", w: "101101111111101", x: "101101010101101",
  y: "101101010010010", z: "111001010100111", "0": "111101101101111", "1": "010110010010111",
  "2": "110001010100111", "3": "110001010001110", "4": "101101111001001", "5": "111100110001110",
  "6": "011100111101111", "7": "111001010010010", "8": "111101111101111", "9": "111101111001110",
  "-": "000000111000000", "/": "001001010100100", "#": "101111101111101", ".": "000000000000010",
};

/** Set-bit (x, y) cells and their flat [cx0, cy0, cx1, cy1, ...] spans per glyph, in one record:
 * `text` plotted [cells] in row-major order and the span lane reads [spans]; one lookup per
 * glyph serves both lanes (the two-table form paid a second hash lookup per glyph per frame).
 * Keyed by char code: every glyph key is one BMP code unit, and drawLower walks code units
 * (skipping a low surrogate after its high one, exactly as for..of consumed code points),
 * so the per-glyph lookup is a direct array read instead of a string-hash probe. */
/** `cells` flat [cx0, cy0, cx1, cy1, ...] pairs in the same row-major order the tuple form held. */
type GlyphRec = { cells: readonly number[]; spans: readonly number[] };
const GLYPH_BY_CODE: (GlyphRec | undefined)[] = new Array(128);
for (const [ch, g] of Object.entries(GLYPHS)) {
  const cells: number[] = [];
  for (let b = 0; b < 15; b++) if (g[b] === "1") cells.push(b % 3, Math.floor(b / 3));
  const spans: number[] = [];
  for (let ci = 0; ci < cells.length; ci += 2) {
    const cx = cells[ci]!;
    const cy = cells[ci + 1]!;
    const k = spans.length;
    if (k >= 4 && spans[k - 1] === cy && spans[k - 2] === cx - 1) spans[k - 2] = cx;
    else spans.push(cx, cy, cx, cy);
  }
  GLYPH_BY_CODE[ch.charCodeAt(0)] = { cells, spans };
}

/** The `text` budget fit (keep the tail: generated names differ only at the end), shared with the per-frame memo below. */
function fittedText(s: string, n: number): string {
  const TAIL = 4;
  // Non-positive/NaN budgets draw empty: s.length <= n is false and the prefix
  // slice(0, n) counts back from the end, leaking s.length+n glyphs past a zero
  // budget (n=-1 -> all but the last glyph). For positive n, floor first so a
  // fractional budget (e.g. 4<n<5) takes the prefix lane, not the tail lane
  // (which would emit TAIL+1 glyphs past the floored budget).
  if (!(n > 0)) return "";
  const budget = Math.max(0, Math.floor(n));
  return s.length <= budget ? s : budget > TAIL ? `${s.slice(0, budget - TAIL - 1)}.${s.slice(-TAIL)}` : s.slice(0, budget);
}

const ADV = 4 * FONT_SCALE;
/** Node name-fit width in glyphs: frame-constant, was recomputed per fitted name. */
const NODE_FIT_CHARS = Math.max(0, Math.floor((NODE_W - 8) / ADV));
const TITLE_FIT_CHARS = Math.max(0, Math.floor((WIDTH - 140) / ADV));

/** Shared scratch for decomposeDouble: read synchronously per call, never reentered (no callbacks run between set and get). */
const DOUBLE_VIEW = new DataView(new ArrayBuffer(8));

/** Exact decomposition of a finite double: [mantissa, exp] with value mantissa * 2^exp (64-bit mantissa incl. implicit bit; subnormals take the expBits-0 lane). */
function decomposeDouble(v: number): [bigint, number] {
  DOUBLE_VIEW.setFloat64(0, v);
  const hi = DOUBLE_VIEW.getUint32(0);
  const lo = DOUBLE_VIEW.getUint32(4);
  const sign = (hi >>> 31) !== 0 ? -1n : 1n;
  const expBits = (hi >>> 20) & 0x7ff;
  let mant = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  let exp: number;
  if (expBits === 0) exp = -1074;
  else { mant += 1n << 52n; exp = expBits - 1075; }
  return [sign * mant, exp];
}

/** a - b on decomposed values, aligned to the smaller exponent (shifts are exact, bounded by the double exponent range). */
function subDecomposed(a: [bigint, number], b: [bigint, number]): [bigint, number] {
  const e = Math.min(a[1], b[1]);
  return [(a[0] << BigInt(a[1] - e)) - (b[0] << BigInt(b[1] - e)), e];
}

/**
 * Exact Math.round (half toward +inf) of the other-axis value at dominant-axis
 * sample `p` on the line through (o0, e0)-(o1, e1), evaluated as an exact
 * BigInt rational: e0 + (e1-e0)*(p-o0)/(o1-o0) with every factor decomposed
 * exactly, so no product or cancellation ever rounds. Used only by
 * Canvas.line's huge lane when its intercept form plots nothing (see there).
 * Returns NaN when o0 === o1 (no dominant span to interpolate over).
 */
/** Frame-constant parts of the exact sample: den, rise and e0's decomposition
 * depend only on the segment endpoints, so a span of samples (the huge lane's
 * per-column walks) computes them once instead of per sample. Verbatim
 * arithmetic: same BigInt values, same shifts, same order per sample. */
interface ExactLinePrep {
  den: [bigint, number];
  rise: [bigint, number];
  e0m: bigint;
  e0e: number;
}

function prepareExactLine(o0: number, o1: number, e0: number, e1: number): ExactLinePrep {
  const [e0m, e0e] = decomposeDouble(e0);
  return {
    den: subDecomposed(decomposeDouble(o1), decomposeDouble(o0)),
    rise: subDecomposed(decomposeDouble(e1), decomposeDouble(e0)),
    e0m,
    e0e,
  };
}

function exactLineOtherPrepared(prep: ExactLinePrep, o0: number, p: number): number {
  const { den, rise, e0m, e0e } = prep;
  const run = subDecomposed(decomposeDouble(p), decomposeDouble(o0));
  let tNum = rise[0] * run[0];
  let tDen = den[0];
  if (tDen === 0n) return Number.NaN;
  const shift = rise[1] + run[1] - den[1];
  if (shift >= 0) tNum <<= BigInt(shift);
  else tDen <<= BigInt(-shift);
  // other = e0m*2^e0e + tNum/tDen, as P/Q with Q > 0.
  let P: bigint, Q: bigint;
  if (e0e >= 0) { P = (e0m << BigInt(e0e)) * tDen + tNum; Q = tDen; }
  else { const k = BigInt(-e0e); P = e0m * tDen + tNum * (1n << k); Q = tDen << k; }
  if (Q < 0n) { Q = -Q; P = -P; }
  // Round half toward +inf: floor((2P + Q) / 2Q) (BigInt division truncates toward 0, so adjust negative remainders).
  const n2 = 2n * P + Q, d2 = 2n * Q;
  let q = n2 / d2;
  if (n2 % d2 !== 0n && ((n2 < 0n) !== (d2 < 0n))) q -= 1n;
  return Number(q);
}

export class Canvas {
  readonly px: Uint8Array;
  readonly w: number;
  readonly h: number;
  // Lowercase memo for text(): keyed by exact fitted string, hit returns
  // fit.toLowerCase() itself. Per-Canvas and freed with the render, but a
  // long-lived Canvas fed ever-new strings (e.g. per-post captions) grew it
  // without bound: cap it, evicting oldest (insertion order) past the cap —
  // production fits number <=171 names + title + 150 counters, all under it.
  readonly lowerCache = new Map<string, string>();
  constructor(w: number, h: number) {
    // A fractional/negative/NaN size made w*h truncate (1.5x2 -> 3 bytes at w=1.5,
    // so iy*w+ix indexed fractionally and writes vanished) or throw a bare
    // TypedArray RangeError; refuse up front with the dimension named.
    if (!Number.isInteger(w) || !Number.isInteger(h) || w < 0 || h < 0) {
      throw new RangeError(`Canvas size must be non-negative integers, got ${w}x${h}`);
    }
    this.w = w;
    this.h = h;
    this.px = new Uint8Array(w * h);
  }
  set(x: number, y: number, c: number) {
    // Floor (not |0): |0 wraps past 2^31 and truncates toward zero, so a huge or
    // fractional coordinate could alias onto a live pixel instead of clipping.
    // The floored indices need no second bounds test: 0 <= x < w implies
    // 0 <= floor(x) < w (same for y), so the ix/iy recheck was dead compares
    // on every plotted pixel.
    if (x >= 0 && y >= 0 && x < this.w && y < this.h) {
      this.px[Math.floor(y) * this.w + Math.floor(x)] = c;
    }
  }
  rect(x: number, y: number, w: number, h: number, c: number) {
    // Integer rects (every caller here) fill whole rows at once instead of paying a set() call per pixel.
    if (Number.isInteger(x) && Number.isInteger(y) && Number.isInteger(w) && Number.isInteger(h)) {
      const x0 = Math.max(0, x);
      const y0 = Math.max(0, y);
      const x1 = Math.min(this.w, x + w);
      const y1 = Math.min(this.h, y + h);
      if (x1 <= x0 || y1 <= y0) return;
      const px = this.px;
      const W = this.w;
      const rw = x1 - x0;
      // Row starts step by W instead of a multiply per row; same fill calls.
      for (let off = y0 * W + x0, end = y1 * W + x0; off < end; off += W) px.fill(c, off, off + rw);
      return;
    }
    // Fractional lane: clip the loop bounds to the units that can land on a
    // pixel — set() floors (x+i, y+j), so only i with floor(x+i) in [0,W) and
    // j with floor(y+j) in [0,H) can plot. Unclipped, a fractional width or
    // height of Infinity (or 1e308) looped forever through set()'s clip, and
    // a NaN bound plotted nothing by accident of `j < NaN` being false.
    if (!Number.isFinite(x) || !Number.isFinite(y) || !(w > 0) || !(h > 0)) return;
    const i0 = Math.max(0, Math.ceil(-x));
    const i1 = Math.min(w, Math.ceil(this.w - x));
    const j0 = Math.max(0, Math.ceil(-y));
    const j1 = Math.min(h, Math.ceil(this.h - y));
    for (let j = j0; j < j1; j++) for (let i = i0; i < i1; i++) this.set(x + i, y + j, c);
  }
  line(x0: number, y0: number, x1: number, y1: number, c: number) {
    // Clip whole segments outside the canvas (capped-height GIFs leave lower nodes
    // far below it): stepping them pixel by pixel pays the full distance for nothing.
    // A segment crossing the canvas still steps its full length; only the bounds
    // check below clips, so plotted pixels stay bit-identical. The clip must be on
    // the rounded pixels actually plotted: an endpoint in (-0.5, 0) rounds to -0
    // (in bounds), and one just past the far edge can round back inside, so the
    // raw-coordinate test dropped live pixels the stepper would plot.
    const rx0 = Math.round(x0);
    const ry0 = Math.round(y0);
    const rx1 = Math.round(x1);
    const ry1 = Math.round(y1);
    // Production edges join two node centres: both endpoints rounded-inside the canvas,
    // so the whole-segment reject cannot fire. Two range tests recover what the four
    // separates cost per edge per frame (~edges x frames per export).
    const inside =
      rx0 >= 0 && rx0 < this.w && rx1 >= 0 && rx1 < this.w &&
      ry0 >= 0 && ry0 < this.h && ry1 >= 0 && ry1 < this.h;
    if (
      !inside &&
      (!Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(x1) || !Number.isFinite(y1) ||
      // Whole-segment reject must key on the farthest step the stepper plots,
      // not the rounded endpoints: steps = ceil(n) overshoots the far endpoint
      // by < 1 step (the `inside` lane below relies on the same overshoot
      // rounding outside), so a segment whose rounded endpoints sit past one
      // wall can still plot its last step inside — e.g. (-6,10)->(-0.5,9.5)
      // ends at rounded (0,10), out on y, yet i=steps plots (0,9). Reject
      // only when the plotted range on an axis cannot reach the canvas:
      // round(v) lands in [0,size) only for v in [-0.5, size-0.5), and the
      // overshoot stays < 1 past the far endpoint, so max < -1.5 puts every
      // plotted v < -0.5, and min >= size+1 puts every plotted v > size-0.5.
      (Math.max(x0, x1) < -1.5 || Math.min(x0, x1) >= this.w + 1) ||
      (Math.max(y0, y1) < -1.5 || Math.min(y0, y1) >= this.h + 1))
    )
      return;
    const n = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
    const dx = x1 - x0;
    const dy = y1 - y0;
    const px = this.px;
    const W = this.w;
    const H = this.h;
    // Step count is ceil(n): with fractional endpoints (0,0)->(3.5,0) the old
    // i<=n stopped at i=3 and never plotted the rounded endpoint (4,0), leaving
    // a one-pixel gap. Integer endpoints (every current caller) are unchanged.
    // n overflows to Infinity for opposite-huge endpoints (e.g. -1e308 -> 1e308):
    // steps is then Infinity and the clip solving below divides Infinity by a
    // finite dx (NaN/Infinity bounds poison i0/i1: the loop either never runs,
    // dropping the crossing segment, or runs to Infinity). The steps<=2^31 arm
    // keeps the old arithmetic verbatim; past it, walk the dominant canvas axis.
    const steps = Math.ceil(n);
    let i0 = 0;
    let i1 = steps;
    if (!inside && steps <= 2 ** 31) {
      // Verbatim clip solving: unchanged arithmetic, so production pixels
      // stay bit-identical. Widened raw bounds (-2..size+1 covers the
      // rounding window -0.5..size-0.5) plus pad steps absorb float-solving
      // error, and the per-step bounds check below is retained.
      const pad = 2 + Math.ceil(steps * 1e-6);
      if (dx > 0) {
        i0 = Math.max(i0, Math.ceil(((-2 - x0) * n) / dx));
        i1 = Math.min(i1, Math.floor(((W + 1 - x0) * n) / dx));
      } else if (dx < 0) {
        i0 = Math.max(i0, Math.ceil(((W + 1 - x0) * n) / dx));
        i1 = Math.min(i1, Math.floor(((-2 - x0) * n) / dx));
      }
      if (dy > 0) {
        i0 = Math.max(i0, Math.ceil(((-2 - y0) * n) / dy));
        i1 = Math.min(i1, Math.floor(((H + 1 - y0) * n) / dy));
      } else if (dy < 0) {
        i0 = Math.max(i0, Math.ceil(((H + 1 - y0) * n) / dy));
        i1 = Math.min(i1, Math.floor(((-2 - y0) * n) / dy));
      }
      i0 = Math.max(0, i0 - pad);
      i1 = Math.min(steps, i1 + pad);
    } else if (steps > 2 ** 31) {
      // Huge/overflow path (finite 5e307 steps or Infinity from opposite-sign
      // extremes): the padded loop would run for the segment length or forever,
      // and dx/dy themselves overflow to Infinity, collapsing the t window.
      // Walk the dominant canvas axis instead: one sample per pixel column (or
      // row) of the visible span, interpolating the other coordinate as
      // y0 + dy*(x-x0)/dx evaluated as (dy/dx)*(x-x0) so no product overflows.
      // This plots the same visible pixels the unbounded stepper would (the
      // segment is straight; rounding per sample matches at integer columns
      // for a line crossing the canvas) and terminates in canvas-size steps.
      const xDom = Math.abs(dx) >= Math.abs(dy);
      const mx = xDom ? dx : dy;
      const mn = xDom ? dy : dx;
      const o0 = xDom ? x0 : y0;
      const lo = 0;
      const hi = xDom ? W - 1 : H - 1;
      const o1 = xDom ? x1 : y1;
      if (!Number.isFinite(o0) || !Number.isFinite(o1) || mx === 0) return;
      // dx/dy overflow to Infinity for opposite-sign extremes (Infinity/Infinity
      // is NaN): scale both by the dominant magnitude first, which keeps the
      // ratio exact (same-sign scaling cancels) and finite. When the dominant
      // delta overflowed but the other delta stayed finite (a near-horizontal
      // crossing, (-1e308,0)->(1e308,9)), scale itself is Infinity and the
      // sign-equality arms miss by magnitude: the true slope is the small
      // finite ratio 9/2e308, not NaN, so returning there dropped a segment
      // that crosses the whole canvas. Halve the endpoints instead: the
      // halved deltas cannot overflow, and dividing by a power of two is
      // exact, so the ratio is the correctly rounded true slope.
      const scale = Math.max(Math.abs(mx), Math.abs(mn));
      const overflowed = !Number.isFinite(scale);
      const e0 = xDom ? y0 : x0;
      const e1 = xDom ? y1 : x1;
      const slope = mn === 0 ? 0 : overflowed ? (e1 / 2 - e0 / 2) / (o1 / 2 - o0 / 2) : (mn / scale) / (mx / scale);
      if (!Number.isFinite(slope)) return;
      // The float slope can also be inexact by a fraction of an ulp (a 2/7
      // ratio at 1e17), and slope*o0 then misses e0 by whole pixels while
      // intercept + slope*p still lands back inside the canvas shifted
      // ((-1e17,-2e17/7)->(1e17,2e17/7) plotted 7 shifted pixels, the exact
      // line 20). Trust the float lane only where the slope is exact:
      // slope*mx === mn in the same arithmetic that formed slope (for the
      // halved overflow arm, (e1/2-e0/2) === slope*(o1/2-o0/2)). Every pinned
      // float pixel keeps an exact slope (powers of two, the halved run, 1,
      // 0), so they stay on the float lane; an inexact slope skips it and
      // re-samples exactly below, joining the intercept-Inf/plots-nothing
      // cases. The check is a multiply and a compare per huge segment
      // (canvas-size work, never per pixel).
      const slopeExact =
        mn === 0 ? slope === 0 : overflowed ? e1 / 2 - e0 / 2 === slope * (o1 / 2 - o0 / 2) : mn === slope * mx;
      // Intercept form, not e0 + slope*(p - o0): (p - o0) loses p entirely
      // when |o0| dwarfs the canvas (p - o0 rounds back to -o0 at |o0| ~5e307
      // and above, finite or overflowed), so every column took the same other
      // value ((-5e307,-5e307)->(5e307,5e307) drew the top row; the
      // (-1e308,-1e308)->(1e308,1e308) diagonal drew the top row too).
      // intercept + slope*p keeps p exact: intercept is the line's other-axis
      // value at p=0, formed before slope*p can cancel it away. It cannot
      // overflow into Inf while the line crosses the canvas: |slope| <= 1
      // here (dominant axis), so an Inf intercept needs e0 and slope*o0
      // opposite-signed at ~1e308, i.e. the line at canvas p is ~2e308 out.
      // Pinned pixels at 3e9 (ulp << canvas) are unchanged: there p - o0 was
      // already exact and both forms agree to the last rounded pixel.
      const intercept = e0 - slope * o0;
      const from = Math.max(lo, Math.ceil(Math.min(o0, o1) - 0.5));
      const to = Math.min(hi, Math.floor(Math.max(o0, o1) + 0.5));
      if (from > to) return;
      // Clamp each end independently without max(lo, ...) on `to` / min(hi, ...)
      // on `from` collapsing an empty span onto an edge pixel: a segment wholly
      // past the far wall (20.5 -> 1e308, slope 1) clamped `from` to hi and
      // plotted (19,4) extrapolated past its nearest endpoint, and its mirror
      // (-1e308 -> -0.6) plotted (0,0). An empty [lo,hi] intersection (from > to)
      // is no pixels, exactly as the stepper (round(v) in [0,size) only for
      // v in [-0.5, size-0.5)) would plot none.
      // The intercept form above is the lane's pinned pixel contract wherever
      // it plots (its pixels at exact .5 crossings, e.g. the near-horizontal
      // row at y=4.5, differ from the exact-real line's by float rounding the
      // pinned tests record as intended). But intercept = e0 - slope*o0 can
      // cancel catastrophically when slope (rounded once) times a huge o0
      // misses e0 by ~ulp(e0): (-3e307,-1e307)->(3e307,1e307) formed
      // intercept ~1e291, every sample rounded outside the canvas, and the
      // crossing segment drew nothing. An intercept of Inf did the same.
      // When (and only when) this form plots nothing, re-sample the span
      // with exact rational arithmetic (exactLineOther), which recovers the
      // dropped crossing; a segment that truly misses the canvas stays
      // empty under both forms, exactly as the wall cases above pin. An
      // inexact slope also skips the float lane even when it would plot
      // something (slopeExact above): near a huge cancellation its samples
      // land inside the canvas at shifted pixels, and "plotted anything"
      // cannot tell shifted from right.
      // The same cancellation at a .5 crossing instead lands inside but off
      // by the missed ulp(s): the halved-endpoint slope for the reversed
      // (1e308,0)->(-1e308,9) is -4.5e-308 (half the true -9/2e308, because
      // o1/2-o0/2 = -1e308 while e1/2-e0/2 = 4.5 keeps only 4.5 of the 9),
      // so intercept+slope*p rounds to row 5 across the canvas where the
      // exact line sits just under 4.5 and rounds to row 4 (column 0 stays
      // 5 in both). The forward (slope +4.999...e-309 subnormal, intercept
      // 0.4999...) masked the same .5 the other way: exact other(0)=0.5
      // rounds to row 1, the form plotted row 0. And where one endpoint
      // sits inside the canvas at huge opposite magnitude
      // ((-1e308,-1e308)->(-0.4,5)), slope exactly 1 with intercept 0 drew
      // (0,0) -- the far endpoint's row extrapolated -- where the exact
      // line at p=0 is e1=5. The same cancelled intercept also fires with
      // both endpoints huge but asymmetric ((-1e308,-3e307)->(3e9,3e9): the
      // form drew a rising row where the exact line misses entirely), so
      // no endpoint gate separates the pinned rows from the extrapolated
      // ones -- in this lane (delta beyond the integer lane) the intercept
      // pixels are only provisional: verify them exactly (below), and only
      // keep them where every exact sample agrees. A mismatch clears exactly
      // the pixels this lane just wrote (sentinel-prefill safe: restored
      // to the prior bytes) and falls through to the exact samples below,
      // which is also where a plots-nothing intercept already lands. The
      // exact lane is the stepper's own rounding (half toward +inf) of the
      // true line, so agreement is pixel-exact, not approximate; where the
      // form's floats happen to round the same way (the finite-huge pinned
      // rows, symmetric diagonals) the verified pixels are unchanged.
      const exactPrep = prepareExactLine(o0, o1, e0, e1);
      if (slopeExact && Number.isFinite(slope) && Number.isFinite(intercept)) {
        let plottedAny = false;
        const written: number[] = [];
        for (let p = from; p <= to; p++) {
          const other = intercept + slope * p;
          const X = xDom ? p : Math.round(other);
          const Y = xDom ? Math.round(other) : p;
          if (X >= 0 && Y >= 0 && X < W && Y < H) { written.push(Y * W + X, px[Y * W + X]!); px[Y * W + X] = c; plottedAny = true; }
        }
        if (plottedAny) {
          // One exact pass serves both checks (was two: a per-p agreement
          // walk, then a re-sampled set build): per p, record the exact
          // index (or -1) and test that a wanted pixel is present; the
          // recorded indices then build the set the written-subset test
          // reads, so exactLineOther runs once per p on the agree path
          // instead of twice. Same samples in the same order, same
          // verdicts: a want-miss still breaks before any restore, and
          // the subset test still runs only when every want was present.
          let agrees = true;
          const exactIdx: number[] = [];
          for (let p = from; p <= to; p++) {
            const other = exactLineOtherPrepared(exactPrep, o0, p);
            const X = xDom ? p : other;
            const Y = xDom ? other : p;
            const want = X >= 0 && Y >= 0 && X < W && Y < H;
            const wantIdx = want ? (Y as number) * W + (X as number) : -1;
            exactIdx.push(wantIdx);
            const got = want ? px[wantIdx] === c : false;
            // A pixel this lane wrote outside the exact set disagrees even
            // when the exact sample at its own p plots elsewhere (the
            // extrapolated (0,0) at p=0 while exact plots (0,5)): check
            // membership in the written set below, plus per-p agreement
            // for pixels exact wants but the form missed.
            if (want && !got) { agrees = false; break; }
          }
          if (agrees) {
            // Every exact-plotted pixel is present; still reject if the
            // form wrote any pixel exact does not plot.
            const exactSet = new Set<number>();
            for (const idx of exactIdx) if (idx >= 0) exactSet.add(idx);
            for (let wi = 0; wi < written.length; wi += 2) if (!exactSet.has(written[wi]!)) { agrees = false; break; }
          }
          if (agrees) return;
          for (let wi = written.length - 2; wi >= 0; wi -= 2) px[written[wi]!] = written[wi + 1]!;
        }
      }
      for (let p = from; p <= to; p++) {
        const other = exactLineOtherPrepared(exactPrep, o0, p);
        const X = xDom ? p : other;
        const Y = xDom ? other : p;
        if (X >= 0 && Y >= 0 && X < W && Y < H) px[Y * W + X] = c;
      }
      return;
    }
    // Integer-endpoint lane: every production edge joins two node centres, so
    // the dominant coordinate steps +-1 and the other is the exact rounding of
    // a linear fraction, floor((2*(a0*n + d*i) + n) / 2n) — incremented, not
    // re-divided, per step. Bits are the scalar stepper's (halves round toward
    // +inf in both forms). Guard keeps |2*(a0*n + d*i) + n| exact (< 2^53) and
    // 2n a safe divisor, so the quotient rounds the exact fraction correctly.
    if (
      Number.isInteger(x0) && Number.isInteger(y0) && Number.isInteger(x1) && Number.isInteger(y1) &&
      n <= 2_000_000 && Math.abs(x0) + Math.abs(y0) <= 2_000_000
    ) {
      // Exact incremental form of floor(q / twoN): q = Y*twoN + r with
      // 0 <= r < twoN, so each step adds dq = floor(2d/twoN) plus a carry
      // when r + adj wraps past twoN (adj = 2d - dq*twoN, in [0, twoN)) —
      // integer add/compare per step instead of the per-step division. The
      // two divisions left (dq, initial Y) run once per edge on the same
      // integers the old loop divided per step; the guard above keeps every
      // intermediate < 2^53, so quotients and remainders are exact.
      const twoN = 2 * n;
      // Both rounded endpoints inside (`inside` above: on this lane the
      // integer inputs round to themselves, so rx/ry are the endpoints) and integer endpoints make n an integer,
      // so the stepper's ceil(n) === n adds no overshoot step past the far
      // endpoint: every plotted (X,Y) is the rounding of a convex combination
      // of the endpoints on each axis, hence between them and in bounds.
      // The per-step bounds test is exactly-true on this lane — drop it in
      // this arm only; the clipped arms below keep theirs.
      const fullyInside = inside;
      if (Math.abs(dx) >= Math.abs(dy)) {
        const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
        const dq = Math.floor((2 * dy) / twoN);
        const adj = 2 * dy - dq * twoN;
        let X = x0 + stepX * i0;
        let q = 2 * (y0 * n + dy * i0) + n;
        let Y = Math.floor(q / twoN);
        let r = q - Y * twoN;
        if (fullyInside) {
          for (let i = i0; i <= i1; i++, X += stepX) {
            px[Y * W + X] = c;
            Y += dq;
            r += adj;
            if (r >= twoN) {
              r -= twoN;
              Y++;
            }
          }
        } else {
          for (let i = i0; i <= i1; i++, X += stepX) {
            if (X >= 0 && X < W && Y >= 0 && Y < H) px[Y * W + X] = c;
            Y += dq;
            r += adj;
            if (r >= twoN) {
              r -= twoN;
              Y++;
            }
          }
        }
      } else {
        const stepY = dy > 0 ? 1 : -1;
        const dq = Math.floor((2 * dx) / twoN);
        const adj = 2 * dx - dq * twoN;
        let Y = y0 + stepY * i0;
        let q = 2 * (x0 * n + dx * i0) + n;
        let X = Math.floor(q / twoN);
        let r = q - X * twoN;
        if (fullyInside) {
          for (let i = i0; i <= i1; i++, Y += stepY) {
            px[Y * W + X] = c;
            X += dq;
            r += adj;
            if (r >= twoN) {
              r -= twoN;
              X++;
            }
          }
        } else {
          for (let i = i0; i <= i1; i++, Y += stepY) {
            if (X >= 0 && X < W && Y >= 0 && Y < H) px[Y * W + X] = c;
            X += dq;
            r += adj;
            if (r >= twoN) {
              r -= twoN;
              X++;
            }
          }
        }
      }
      return;
    }
    if (inside) {
      // Both rounded endpoints inside: the clip-solving above can only produce
      // [0, steps], so skip it (four divisions per edge per frame). The per-step
      // bounds check stays: at i = steps, ceil(n) > n overshoots the far endpoint
      // and can round outside (x1 = 718.9 at i = steps rounds to 720).
      for (let i = 0; i <= steps; i++) {
        const X = Math.round(x0 + (dx * i) / n);
        if (X >= 0 && X < W) {
          const Y = Math.round(y0 + (dy * i) / n);
          if (Y >= 0 && Y < H) px[Y * W + X] = c;
        }
      }
      return;
    }
    for (let i = i0; i <= i1; i++) {
      const X = Math.round(x0 + (dx * i) / n);
      const Y = Math.round(y0 + (dy * i) / n);
      if (X >= 0 && Y >= 0 && X < W && Y < H) px[Y * W + X] = c;
    }
  }
  text(x: number, y: number, s: string, c: number, max = Infinity) {
    // A NaN/negative/tiny budget draws a plain prefix (nothing at 0): previously
    // n <= TAIL still emitted "." + the last 4 glyphs past the budget, and a NaN
    // budget made slice(0, NaN) empty with the same tail leak. Infinity stays unbounded.
    // fittedText(s, Infinity) returns s itself (s.length <= Infinity always), so
    // the unbounded lane skips that call verbatim; finite budgets floor as before.
    const fit = max === Infinity ? s : fittedText(s, Number.isFinite(max) ? Math.max(0, Math.floor(max / ADV)) : 0);
    // Same fit strings recur every frame (titleFit/nameFits/counter are frame-constant
    // per render); toLowerCase allocates per call. Memoize per Canvas keyed by the
    // exact fit string: value is fit.toLowerCase(), so output is byte-identical.
    let low = this.lowerCache.get(fit);
    if (low === undefined) {
      low = fit.toLowerCase();
      if (this.lowerCache.size >= 4096) { // cap: above any real export's working set (171 names + title + counters)
        // Evict oldest half (insertion order) in one pass, not per insert.
        let drop = this.lowerCache.size >> 1;
        for (const k of this.lowerCache.keys()) {
          if (drop-- <= 0) break;
          this.lowerCache.delete(k);
        }
      }
      this.lowerCache.set(fit, low);
    }
    this.drawLower(x, y, low, c);
  }

  /**
   * Draw an already-lowercased string. renderSwarmGif pre-lowers its
   * frame-constant fits once per export (title/nameFits) instead of paying a
   * Map lookup + string hash per node per frame; `low` here is exactly the
   * `fit.toLowerCase()` text() would resolve for those fits, so pixels are
   * unchanged. The per-frame counter still goes through text()'s memo.
   */
  drawLower(x: number, y: number, low: string, c: number) {
    const px = this.px;
    const W = this.w;
    const H = this.h;
    // ry = y + cy * FONT_SCALE with integer cy and FONT_SCALE, so ry is integral
    // exactly when y is: hoist that one test out of the glyph/cell loops instead of
    // re-asking Number.isInteger per cell (it was still re-asked per glyph).
    const intY = Number.isInteger(y);
    // gx = x + k*ADV with integer k/ADV, so gx is integral exactly when x is: same hoist as intY.
    const intX = Number.isInteger(x);
    // Indexed code-unit walk: a valid surrogate pair advances the glyph slot
    // once (the high unit's slot), consuming the low unit too — exactly the
    // code points for..of yielded — so gx per glyph is unchanged and no
    // per-glyph string iterator step or one-char string is allocated.
    let k = 0;
    const lowLen = low.length;
    for (let ci = 0; ci < lowLen; ci++) {
      const unit = low.charCodeAt(ci);
      if (unit >= 0xd800 && unit < 0xdc00 && ci + 1 < lowLen) {
        const nextUnit = low.charCodeAt(ci + 1);
        if (nextUnit >= 0xdc00 && nextUnit < 0xe000) ci++;
      }
      const gx = x + k * ADV;
      k++;
      const glyph = GLYPH_BY_CODE[unit];
      if (!glyph) continue;
      const cells = glyph.cells;
      const spans = glyph.spans;
      // Whole-cell fast path: every production caller passes integer x/y (node
      // rects, title, counter), so FONT_SCALE cells at integer origins fill two
      // 2-wide spans directly; rect() clips the same pixels with four
      // Number.isInteger checks plus a call per cell. Clipped/fractional cells
      // keep the rect() path, pixels bit-identical either way.
      const inX = intX && gx >= 0 && gx + 3 * FONT_SCALE <= W;
      if (inX) {
        if (intY) {
          // Per-span fills: same-row runs merge into one fill per span row
          // (a span's cells are contiguous, so the union is one rect); a span
          // row fully out of range clips the whole span, as rect() did per
          // cell. A row half out (ry = -1 or ry = H - 1) keeps its visible
          // pixel row through rect(): skipping it whole dropped that row.
          for (let si = 0; si < spans.length; si += 4) {
            const ry = y + spans[si + 1]! * FONT_SCALE;
            if (ry < 0 || ry + FONT_SCALE > H) {
              if (ry + FONT_SCALE > 0 && ry < H)
                this.rect(gx + spans[si]! * FONT_SCALE, ry, (spans[si + 2]! - spans[si]! + 1) * FONT_SCALE, FONT_SCALE, c);
              continue;
            }
            const o = ry * W + gx + spans[si]! * FONT_SCALE;
            const wpx = (spans[si + 2]! - spans[si]! + 1) * FONT_SCALE;
            px.fill(c, o, o + wpx);
            px.fill(c, o + W, o + W + wpx);
          }
        } else {
          for (let si = 0; si < spans.length; si += 4) {
            this.rect(gx + spans[si]! * FONT_SCALE, y + spans[si + 1]! * FONT_SCALE, (spans[si + 2]! - spans[si]! + 1) * FONT_SCALE, FONT_SCALE, c);
          }
        }
        continue;
      }
      for (let ci = 0; ci < cells.length; ci += 2) {
        this.rect(gx + cells[ci]! * FONT_SCALE, y + cells[ci + 1]! * FONT_SCALE, FONT_SCALE, FONT_SCALE, c);
      }
    }
  }
}

/** Module-level LZW dictionary: key `(prefix << 8) | byte` -> code, valid only where `stamp[key] === epoch`. Bumping the epoch invalidates in O(1).
 * Safe only because `lzw` below is fully synchronous (no await, yield, or callback into
 * caller code): one call runs to completion before another starts, so concurrent export
 * handlers interleaved at their awaits can never hold two epochs over these arrays.
 * Do not add an await/yield/callback inside `lzw` without making this per-call. */
const DICT = new Int32Array(MAX_CODE * 256);
const STAMP = new Int32Array(MAX_CODE * 256);
let epoch = 1;

/** GIF LZW, mirroring the classic encoder's code-size timing so standard decoders agree. */
export function lzw(data: Uint8Array, minSize = MIN_CODE_SIZE): Uint8Array {
  // The safety note above holds only for a genuine typed array: a plain object (or a
  // Proxy/subclass) cast through `as never` reads `length`/indices through caller
  // getters that can reenter `lzw` mid-call or shrink `length` under the consuming
  // loop, silently truncating the stream (proven: a length getter returning 6 then 3
  // encoded 3 bytes at length 6). A real Uint8Array's reads run no caller code, so
  // refusing everything else keeps the run-to-completion argument true for every input.
  // `instanceof` alone is not enough: a subclass can shadow `length` on its
  // prototype with a getter that reenters `lzw` mid-loop (proven: the nested
  // call bumps `epoch` under the outer loop's DICT/STAMP) or returns a
  // shrinking count, and a Proxy over a genuine array passes both the
  // `instanceof` and the prototype-identity checks while its traps run caller
  // code on every `length`/index read (proven: a `length` trap returning a
  // smaller count on the second read silently truncated the stream mid-loop).
  // `ArrayBuffer.isView` is the discriminator the other checks miss: false for
  // any Proxy (it tests the internal typed-array slots, which a Proxy lacks),
  // true for genuine views and subarrays, and it runs no traps itself. Keep the
  // exact-prototype check beside it so subclasses stay refused: together they
  // leave only objects whose reads below run no caller code.
  if (!ArrayBuffer.isView(data) || Object.getPrototypeOf(data) !== Uint8Array.prototype) {
    throw new TypeError(`GIF LZW data must be a Uint8Array, got ${data === null ? "null" : typeof data}`);
  }
  // A SharedArrayBuffer-backed view passes both checks above (it is a genuine
  // Uint8Array), but another thread can mutate it during the consuming loop:
  // the run-to-completion argument covers one JS thread only, so a worker's
  // writes tear the stream mid-encode — silently corrupt bytes, not a throw.
  // Refuse SAB-backed views; every production caller passes a plain buffer.
  if (data.buffer instanceof SharedArrayBuffer) {
    throw new TypeError("GIF LZW data must not be backed by a SharedArrayBuffer (another thread could mutate it mid-encode)");
  }
  // A detached buffer (transfer()ed away, e.g. handed to a worker) is still a
  // genuine Uint8Array with prototype Uint8Array.prototype, so every check
  // above passes — but its length reads 0 and every byte reads undefined: the
  // consuming loop below would encode an empty stream (clear + EOI only)
  // where the caller's pixels belong, a silently truncated frame instead of
  // a refusal. A view over a detached buffer has byteLength 0, while a
  // genuine empty view over a live buffer has a live (non-detached) buffer:
  // `buffer.detached` distinguishes them with no caller code run.
  if ((data.buffer as { detached?: boolean }).detached) {
    throw new TypeError("GIF LZW data must not be backed by a detached ArrayBuffer (its bytes were transferred away; encoding it would emit an empty stream)");
  }
  // GIF LZW minimum code sizes below 2 cannot represent the stream's own clear/EOI codes
  // distinctly from pixel values, and sizes above 8 start codes wider than a byte: either
  // way the emitted stream silently decodes to different bytes (or, for NaN, to nothing).
  if (!Number.isInteger(minSize) || minSize < 2 || minSize > 8) {
    throw new RangeError(`GIF LZW minimum code size must be an integer in [2, 8], got ${minSize}`);
  }
  // A literal at or past `clear` cannot be emitted at the starting code size: pixel 8
  // with minSize 3 packs as the clear code (8) and decodes to nothing, and 200 wraps
  // onto wrong codes — silent corruption, not a visible failure. Refuse instead.
  const maxLiteral = (1 << minSize) - 1;
  // Alphabet check folded into the consuming loop below (prefix/data[i] reads):
  // the old standalone pre-scan read every pixel twice per frame. First
  // offending byte still throws, before any of its bytes are emitted.
  // Every production frame has maxLiteral === 7 (MIN_CODE_SIZE), so the
  // per-pixel test inlines to one compare against a frame constant instead
  // of a closure call per pixel; the throw text is unchanged.
  if (epoch >= 2_000_000_000) {
    STAMP.fill(0);
    epoch = 1;
  }
  let ep = epoch++;
  const clear = 1 << minSize;
  const eoi = clear + 1;
  // Growable typed output: push()-per-byte on a number[] plus a Uint8Array.from() copy taxed every frame.
  let out = new Uint8Array(1024);
  let outLen = 0;
  let size = minSize + 1;
  let next = eoi + 1;
  let clearFlag = false;
  let acc = 0;
  let bits = 0;
  const dict = DICT;
  const stamp = STAMP;
  // Per-byte run caches for this call (see the run lane below): 256 slots,
  // objects allocated lazily per byte value actually run. Per-call, not
  // module-level, so no state crosses calls; the epoch tag handles clears.
  interface RunSlot { epoch: number; codes: number[]; longest: number; knownMiss: boolean }
  const runSlots: (RunSlot | undefined)[] = new Array(256);
  // Byte push inlined into emit: the extra pushByte closure call per emitted
  // byte taxed every frame. (No recorded profile puts LZW's share of an
  // export, so no share is claimed here.) Growth and the trailing flush below
  // keep the same checks; output bytes are unchanged. Growth itself is
  // inline (no grow() call per byte): emit runs per LZW code and the old
  // closure was invoked for every emitted byte (the common case is a
  // length test only), so the test lives in emit/flush directly.
  const emit = (code: number) => {
    acc |= code << bits;
    bits += size;
    while (bits >= 8) {
      if (outLen === out.length) {
        const bigger = new Uint8Array(out.length * 2);
        bigger.set(out);
        out = bigger;
      }
      out[outLen++] = acc & 0xff;
      acc >>>= 8;
      bits -= 8;
    }
    if (clearFlag) {
      size = minSize + 1;
      clearFlag = false;
    } else if (next > (1 << size) - 1 && size < 12) size++;
  };
  // The trailing flush writes one byte without emit's loop, so it must grow first:
  // when the stream ends exactly on a capacity boundary (e.g. 1024 bytes at minSize 7) the
  // unchecked write is dropped and the GIF decodes truncated.
  const flush = () => {
    if (bits > 0) {
      if (outLen === out.length) {
        const bigger = new Uint8Array(out.length * 2);
        bigger.set(out);
        out = bigger;
      }
      out[outLen++] = acc & 0xff;
    }
  };
  emit(clear);
  if (data.length === 0) {
    emit(eoi);
    flush();
    return out.slice(0, outLen);
  }
  let prefix = data[0]!;
  if (prefix > maxLiteral) throw new RangeError(`GIF LZW byte ${prefix} exceeds the ${1 << minSize}-symbol alphabet for minimum code size ${minSize}`);
  const emitMiss = (k: number) => {
    emit(prefix);
    if (next < MAX_CODE) {
      const key0 = (prefix << 8) | k;
      dict[key0] = next++;
      stamp[key0] = ep;
    } else {
      if (epoch >= 2_000_000_000) {
        STAMP.fill(0);
        epoch = 1;
      }
      ep = epoch++;
      next = eoi + 1;
      clearFlag = true;
      emit(clear);
    }
    prefix = k;
  };
  const dn = data.length;
  for (let i = 1; i < dn; i++) {
    const k = data[i]!;
    if (k > maxLiteral) throw new RangeError(`GIF LZW byte ${k} exceeds the ${1 << minSize}-symbol alphabet for minimum code size ${minSize}`);
    // Run of one byte (frames are mostly long solid fills): consume it in batch
    // with the scalar loop's exact emit/add order. Scalar steps in a run are
    // hits extending the current string by k, and misses that emit the current
    // code, add its k-extension, and reset the string to the literal k. Once
    // the string is the literal, it is always k^m for the m-th run byte in a
    // hit streak, so the k^m codes are cached in `runCodes` (one dict probe per
    // new length, not per byte) and a hit streak jumps arithmetically to the
    // longest known k^L; the next byte is the miss scalar order would take.
    // Probes only read the dictionary, so a bad byte after the run still throws
    // with the same table state the scalar loop would have built.
    if (i + 1 < dn && data[i + 1] === k) {
      let remaining = 2;
      for (let j = i + 2; j < dn && data[j] === k; j++) remaining++;
      // Until the current string is the literal k, steps are plain scalar ones
      // (a hit chain off a pre-run string, then the miss that resets to k).
      // Note `prefix === k` can also hold on entry by coincidence (previous
      // step ended on the literal): the batch below assumes the string is
      // k^1, which that literal is, so entry state is exact either way.
      while (remaining > 0 && prefix !== k) {
        const keyR = (prefix << 8) | k;
        if (stamp[keyR] === ep) prefix = dict[keyR]!;
        else emitMiss(k);
        remaining--;
        i++;
      }
      if (remaining > 0) {
        // Per-byte run cache for this lzw call: codes[m] = code for k^m,
        // longest = largest m known present, knownMiss = the k^(longest+1)
        // boundary already probed absent. Keyed by epoch because a clear
        // (emitMiss's full-table arm) bumps ep and stales every code.
        // Within an epoch dict entries are write-once, so a cached prefix
        // never changes; the dict can only grow meanwhile via the scalar
        // chain above, which probeExtend still discovers by probing upward
        // from the cached longest. Resuming here instead of rebuilding
        // [0,k] per run entry removes the O(longest) re-probe walk every
        // run paid, the same walk the knownMiss flag removed
        // within a run. Output bytes are unchanged: probes read the same
        // dict/stamp in the same order, only fewer times.
        let slot: RunSlot;
        const existingSlot = runSlots[k];
        if (existingSlot === undefined || existingSlot.epoch !== ep) {
          slot = runSlots[k] = { epoch: ep, codes: [0, k], longest: 1, knownMiss: false };
        } else {
          slot = existingSlot;
        }
        let m = 1; // exponent of the current string
        // probeExtend inlined at its one call site: it closed over slot/k/ep
        // and was allocated per run entry, then invoked once per miss-loop
        // turn. Same probe order and stamps, so emitted bytes are unchanged.
        while (remaining > 0) {
          if (!slot.knownMiss) {
            const codes = slot.codes;
            let longest = slot.longest;
            while (longest < MAX_CODE) {
              const keyP = (codes[longest]! << 8) | k;
              if (stamp[keyP] !== ep) break;
              codes[longest + 1] = dict[keyP]!;
              longest++;
            }
            slot.longest = longest;
            slot.knownMiss = true;
          }
          const longest = slot.longest;
          if (m < longest) {
            const jump = Math.min(remaining, longest - m);
            m += jump;
            remaining -= jump;
            i += jump;
            if (remaining === 0) break;
          }
          // m === longest: the next byte misses, exactly as scalar.
          prefix = slot.codes[longest]!;
          const before = next;
          const willClear = next >= MAX_CODE;
          emitMiss(k);
          remaining--;
          i++;
          if (willClear) {
            // New epoch (emitMiss bumped ep): every cached code is stale,
            // scalar table is empty.
            slot = runSlots[k] = { epoch: ep, codes: [0, k], longest: 1, knownMiss: false };
            m = 1;
          } else {
            slot.codes[longest + 1] = before;
            slot.longest = longest + 1;
            slot.knownMiss = false;
            m = 1;
          }
        }
        prefix = m === 1 ? k : slot.codes[m]!;
      }
      // The run block leaves `i` on the last consumed run byte (each step
      // advanced it past a consumed byte); step back so the for-loop's i++
      // lands on the first post-run byte instead of skipping it.
      i--;
      continue;
    }
    const key = (prefix << 8) | k;
    if (stamp[key] === ep) {
      prefix = dict[key]!;
      continue;
    }
    emitMiss(k);
  }
  emit(prefix);
  emit(eoi);
  flush();
  return out.slice(0, outLen);
}

const GIF_HEADER = new TextEncoder().encode("GIF89a");
// Flat palette bytes written once per export (was eight push calls with a spread per row).
const PALETTE_BYTES = new Uint8Array(PALETTE.flatMap((rgb) => [...rgb]));
const NETSCAPE_LOOP = new TextEncoder().encode("NETSCAPE2.0");
const TITLE_STRIP = /[^\w #./-]/g;

export function encodeGif(
  w: number,
  h: number,
  frames: readonly Uint8Array[] | (() => Iterable<readonly [Uint8Array, number]>),
  delaysCs?: readonly number[],
): Uint8Array {
  // u16() below masks to 16 bits: an out-of-range or fractional dimension/delay would
  // silently wrap (w=70000 -> 4464, h=65577 -> 41) and produce a corrupt GIF, so refuse.
  for (const [name, v] of [["width", w], ["height", h]] as const) {
    if (!Number.isInteger(v) || v < 1 || v > 0xffff) throw new RangeError(`GIF ${name} must be an integer in [1, 65535], got ${v}`);
  }
  // Streaming form: `frames` is a factory yielding [pixels, delayCs] per frame, so the caller
  // reuses one canvas instead of materializing 150 copied frames (~32 MB at 720 wide). The delay
  // travels with its frame, so there is no separate delays array to length-check; each streamed
  // delay is validated as it is written. The array form keeps the old checks byte-for-byte.
  const streamed = typeof frames === "function";
  // Array form: snapshot each frame/delay exactly once, in one indexed pass,
  // and validate + write only from the snapshot. Validating `frames`/`delaysCs`
  // and then re-reading them at write time (the old shape) let a getter-backed
  // array pass validation with a full frame and return a short one (or an
  // out-of-range delay masked by u16) at write time — a corrupt GIF from
  // bytes nobody validated (the lzw() input guard's twin). Index reads run
  // caller getters once each here, and never again below.
  let frameList: readonly Uint8Array[] | null = null;
  let delayList: readonly number[] | null = null;
  if (!streamed) {
    const frameCount = (frames as readonly Uint8Array[]).length;
    if (delaysCs === undefined) throw new RangeError(`GIF frame delay count (0) must match frame count (${frameCount})`);
    const delayCount = delaysCs.length;
    // A shorter delaysCs silently reused FRAME_CS for the missing frames; a longer one was
    // validated above but its extra delays (and implied frames) simply vanished.
    if (delayCount !== frameCount) {
      throw new RangeError(`GIF frame delay count (${delayCount}) must match frame count (${frameCount})`);
    }
    const pxList: Uint8Array[] = [];
    const dList: number[] = [];
    for (let i = 0; i < frameCount; i++) {
      const d: unknown = delaysCs[i];
      if (!Number.isInteger(d) || (d as number) < 0 || (d as number) > 0xffff) throw new RangeError(`GIF frame delay must be an integer in [0, 65535] centiseconds, got ${d}`);
      dList.push(d as number);
    }
    for (let i = 0; i < frameCount; i++) {
      const px: unknown = (frames as readonly Uint8Array[])[i];
      if (px === null || typeof px !== "object" || (px as Uint8Array).length !== w * h) throw new RangeError(`GIF frame has ${(px as Uint8Array)?.length} pixels, expected ${w * h} (${w}x${h})`);
      pxList.push(px as Uint8Array);
    }
    frameList = pxList;
    delayList = dList;
  }
  // Growable typed buffer, as in `lzw`: the old number[] push-per-byte + Uint8Array.from copy
  // taxed every compressed byte. (No recorded profile puts this buffer's share of a
  // 150-frame export, so no share is claimed here; output bytes are pinned by tests/gif.test.ts.)
  let out = new Uint8Array(4096);
  let outLen = 0;
  const ensure = (n: number) => {
    if (outLen + n > out.length) {
      let cap = out.length;
      while (cap < outLen + n) cap *= 2;
      const bigger = new Uint8Array(cap);
      bigger.set(out);
      out = bigger;
    }
  };
  const push = (...bytes: number[]) => {
    ensure(bytes.length);
    for (const b of bytes) out[outLen++] = b;
  };
  const put = (bytes: Uint8Array) => {
    ensure(bytes.length);
    out.set(bytes, outLen);
    outLen += bytes.length;
  };
  const u16 = (n: number) => push(n & 0xff, (n >> 8) & 0xff);
  put(GIF_HEADER);
  u16(w);
  u16(h);
  push(0xf0 | (MIN_CODE_SIZE - 1), 0, 0);
  put(PALETTE_BYTES);
  push(0x21, 0xff, 0x0b);
  put(NETSCAPE_LOOP);
  push(0x03, 0x01, 0x00, 0x00, 0x00);
  const writeFrame = (px: Uint8Array, delayCs: number) => {
    push(0x21, 0xf9, 0x04, 0x00);
    u16(delayCs);
    push(0x00, 0x00, 0x2c);
    u16(0);
    u16(0);
    u16(w);
    u16(h);
    push(0x00, MIN_CODE_SIZE);
    const data = lzw(px);
    for (let o = 0; o < data.length; o += 255) {
      const block = data.subarray(o, o + 255);
      ensure(1 + block.length);
      out[outLen++] = block.length;
      out.set(block, outLen);
      outLen += block.length;
    }
    push(0x00);
  };
  if (streamed) {
    for (const [px, delayCs] of (frames as () => Iterable<readonly [Uint8Array, number]>)()) {
      if (!Number.isInteger(delayCs) || delayCs < 0 || delayCs > 0xffff) throw new RangeError(`GIF frame delay must be an integer in [0, 65535] centiseconds, got ${delayCs}`);
      if (px.length !== w * h) throw new RangeError(`GIF frame has ${px.length} pixels, expected ${w * h} (${w}x${h})`);
      writeFrame(px, delayCs);
    }
  } else {
    frameList!.forEach((px, i) => writeFrame(px, delayList![i] ?? FRAME_CS));
  }
  push(0x3b);
  return out.slice(0, outLen);
}

/**
 * Drawn-name cap: the layout is 5 names per 56px row, so 171 names fill a
 * 2018px-tall canvas (TOP + ROW_GAP*35 + NODE_H). Past that the per-frame
 * costs (whole-canvas fill, edge stepping to far endpoints, LZW over every
 * pixel) grow without bound in the distinct-name count a 6000-post board can
 * name: 6000 one-off ghosts previously produced a >120s, 65535px-tall export
 * whose lower nodes clipped anyway. Names past the cap (appearance order,
 * coordinator first) are not drawn and their edges resolve to no endpoint,
 * exactly as a name the layout never placed; exports at or under the cap are
 * byte-identical to the uncapped layout.
 */
const MAX_DRAWN_NAMES = 171;

export function renderSwarmGif(s: Swarm): Uint8Array {
  // Narrators and monitors stay off the graph, as in the Graph tab.
  const support = new Set<string>();
  for (const m of s.members) if (m.support) support.add(m.name);
  // Same first-appearance order as appearanceOrder (coordinator first, then
  // from/to per post; via skipped), first MAX_DRAWN_NAMES non-support names,
  // collected lazily: stops scanning once the cap fills instead of
  // materializing every distinct name a 6000-post board can name (the old
  // appearanceOrder().filter().slice(0, cap) scanned the whole board to
  // discard everything past the cap). The cap counts drawn names, so a
  // support name early in the order does not consume a slot.
  const names: string[] = [];
  {
    const seen = new Set<string>([s.coordinator]);
    if (!support.has(s.coordinator)) names.push(s.coordinator);
    scan: for (const p of s.posts) {
      if (!seen.has(p.from)) {
        seen.add(p.from);
        if (!support.has(p.from)) {
          names.push(p.from);
          if (names.length >= MAX_DRAWN_NAMES) break scan;
        }
      }
      for (const t of p.to) {
        if (!seen.has(t)) {
          seen.add(t);
          if (!support.has(t)) {
            names.push(t);
            if (names.length >= MAX_DRAWN_NAMES) break scan;
          }
        }
      }
    }
  }
  const memberNames = new Set(s.members.map((m) => m.name));
  const rows = Math.ceil((names.length - 1) / COLS);
  // Height now derives from the capped count (<= 2018px), so the uint16 GIF
  // dimension and the clip-lower-nodes path below are unreachable; the
  // Math.min stays as the header-wrap guard encodeGif's contract requires.
  const height = Math.min(TOP + ROW_GAP * (rows + 1) + NODE_H, 0xffff);
  const cell = WIDTH / COLS;
  const pos = new Map(
    names.map((n, i) => {
      if (i === 0) return [n, { x: WIDTH / 2, y: TOP + NODE_H }] as const;
      const k = i - 1;
      const col = k % COLS;
      return [n, { x: cell * col + cell / 2, y: TOP + NODE_H + ROW_GAP * (Math.floor(k / COLS) + 1) + (col % 2) * (ROW_GAP / 4) }] as const;
    }),
  );

  const nodes = names.map((n) => pos.get(n)!);
  const memberFlags = names.map((n) => memberNames.has(n));
  // One indexed pass for rect origins and row offsets: four `.map` closures over
  // `names` (nodes/memberFlags joined here) each re-walked the list and re-read
  // node fields per render; origins land in the same arrays in the same order.
  let nodeRectXs: number[];
  let nodeRectYs: number[];
  let nodeRowOff: number[];
  {
    const count = names.length;
    nodeRectXs = new Array(count);
    nodeRectYs = new Array(count);
    nodeRowOff = new Array(count);
    for (let i = 0; i < count; i++) {
      const node = nodes[i]!;
      const nx = node.x - NODE_W / 2;
      const ny = node.y - NODE_H / 2;
      nodeRectXs[i] = nx;
      nodeRectYs[i] = ny;
      nodeRowOff[i] = ny * WIDTH + nx;
    }
  }
  // Edge endpoints resolve through `pos` once per edge: `pos` is never mutated after this point,
  // so the per-frame lookups below keep the same points. Edges arrive over frames, so extend as needed.
  const edgeEnds: { a: { x: number; y: number } | undefined; b: { x: number; y: number } | undefined }[] = [];
  const total = s.posts.length;
  const stops = total <= MAX_FRAMES ? Array.from({ length: total }, (_, i) => i + 1)
    : Array.from({ length: MAX_FRAMES }, (_, i) => Math.round(((i + 1) * total) / MAX_FRAMES));
  const progressDenom = Math.max(total, 1);
  const title = `${s.title}`.replace(TITLE_STRIP, "");
  // Per-frame text fits are frame-constant: the title fit and each node's name fit
  // recompute the same slice every frame. Memoize once per render; the client
  // counter glyph ("#upto/total") changes with upto and stays uncached. The same
  // sweep that pins text()'s memo (tests/gifcap2.test.ts) pins this lane's values:
  // fitOnce(s) === fittedText(s, NODE_FIT_CHARS) verbatim, so collision/dedup
  // between distinct names sharing one fit (the cache map's only sharing) cannot
  // substitute another name's fit — the key is the fit input itself.
  const fitCache = new Map<string, string>();
  const fitOnce = (s: string) => {
    let f = fitCache.get(s);
    if (f === undefined) fitCache.set(s, (f = fittedText(s, NODE_FIT_CHARS)));
    return f;
  };
  const titleFit = fittedText(title, TITLE_FIT_CHARS);
  const nameFits = names.map(fitOnce);
  // Pre-lowered once per export: drawLower consumes these verbatim, exactly the
  // strings text()'s memo would resolve for titleFit/nameFits each frame (the
  // unbounded lane's fit is the string itself; a name fit already at budget is
  // its own string, so fit.toLowerCase() is what the memo stores), so per-frame
  // pixels are unchanged and the per-node Map lookup + hash leaves the frame
  // loop. Pinned in tests/gifcap2.test.ts against a per-cell reference that
  // lowercases independently, incl. the repeat-call memo lane.
  const titleLow = titleFit.toLowerCase();
  const nameLows = nameFits.map((f) => f.toLowerCase());
  const canvas = new Canvas(WIDTH, height);
  // Stops ascend, so each post is applied to the phase/edge state once instead of being rescanned
  // per frame: O(posts + frames x edges) replaces the old O(frames x posts) slice/phasesOf/edgesOf
  // prefix work. Semantics mirror phasesOf/edgesOf(posts, expandAll=false) exactly.
  const tracked = new Set(names);
  const lastOwn = new Map<string, number>();
  const lastCalled = new Map<string, number>();
  // Latest two @all stamps from distinct senders (see applyPost/phaseNow).
  let allLatestAt = -1;
  let allLatestFrom: string | null = null;
  let allPrevAt = -1;
  let allPrevFrom: string | null = null;
  // Nested From -> To -> index: no joined key string allocated per mention
  // (shared/replay's edgesOf folds the same way for the same reason).
  const edgeIndex = new Map<string, Map<string, number>>();
  const edgeFrom: string[] = [];
  const edgeTo: string[] = [];
  const addEdge = (from: string, to: string) => {
    // Undrawn endpoints can never draw (their `pos` lookup below is undefined),
    // so recording them only grows the index and the per-frame edge scan without
    // bound in the distinct-name count (a 6000-ghost board named 6000 edges
    // past the 171 cap). Skip before the index: same visible pixels.
    if (!tracked.has(from) || !tracked.has(to)) return;
    let inner = edgeIndex.get(from);
    if (inner === undefined) edgeIndex.set(from, (inner = new Map()));
    if (!inner.has(to)) {
      inner.set(to, edgeFrom.length);
      edgeFrom.push(from);
      edgeTo.push(to);
    }
  };
  const applyPost = (p: Post, i: number) => {
    if (tracked.has(p.from)) {
      lastOwn.set(p.from, i);
      let done: boolean;
      try {
        // Capture text before the reset so a hostile getter cannot poison the shared cursor.
        const text = p.text ?? "";
        DONE.lastIndex = 0;
        done = DONE.test(text);
      } finally {
        // A text getter that poisons the cursor and throws must not strand it for the next caller.
        DONE.lastIndex = 0;
      }
      ownDone.set(p.from, done);
    }
    for (const t of p.to) {
      if (tracked.has(t)) lastCalled.set(t, i);
      addEdge(p.from, t);
    }
    for (const t of p.via) {
      if (tracked.has(t)) lastCalled.set(t, i);
      addEdge(p.from, t);
    }
    // One @all stamp, not a stamp per name: materialize it lazily in phaseNow. Keep the
    // latest stamp and the latest from a different sender: for any name, its latest
    // @all call is one of those two (the other covers the name being the latest sender).
    if (p.all) {
      if (p.from === allLatestFrom) allLatestAt = i;
      else {
        allPrevAt = allLatestAt;
        allPrevFrom = allLatestFrom;
        allLatestAt = i;
        allLatestFrom = p.from;
      }
    }
  };
  // The [done]-tag verdict for a name's last own post is fixed once that post lands, so it is
  // computed once at apply time instead of re-testing the same text on every later frame.
  // DONE is module-shared and exported: reset its cursor before the test and on settle,
  // exactly as shared/replay's phaseAt/phasesOf do, so a leftover cursor from another
  // caller (with a future /g or /y flag) cannot flip this verdict mid-string.
  const ownDone = new Map<string, boolean>();
  const phaseNow = (n: string): Phase | null => {
    const own = lastOwn.get(n) ?? -1;
    let called = lastCalled.get(n) ?? -1;
    if (allLatestAt > called && n !== allLatestFrom) called = allLatestAt;
    if (allPrevAt > called && n !== allPrevFrom) called = allPrevAt;
    if (own < 0 && called < 0) return null;
    return called > own ? "working" : ownDone.get(n) ? "done" : "waiting";
  };
  let applied = 0;
  // Streamed straight into encodeGif: each frame is encoded (and the canvas next cleared) before
  // the following one is drawn, so no 150 copied canvases (~32 MB) are retained at once. The
  // encoder consumes the pixels synchronously, exactly as the old frames array did.
  function* frameStream(): Generator<readonly [Uint8Array, number]> {
    const stopList = stops.length ? stops : [0];
    for (let fi = 0; fi < stopList.length; fi++) {
      const upto = stopList[fi]!;
      while (applied < upto) {
        applyPost(s.posts[applied]!, applied);
        applied++;
      }
      // The canvas starts zeroed and only the last frame is never cleared for a
      // redraw: the first iteration's fill(0) wrote only 0s, so skip it there.
      if (fi > 0) canvas.px.fill(0);
      canvas.drawLower(8, 8, titleLow, TEXT);
      canvas.text(WIDTH - 120, 8, `#${upto}/${total}`, MUTED);
      canvas.rect(8, 26, Math.round(((WIDTH - 16) * upto) / progressDenom), 2, TEXT);
      const last = upto > 0 ? s.posts[upto - 1] : undefined;
      // Membership by direct scan of the last post's mentions: one post's
      // to/via lists are short, so the per-edge test (edges x frames) pays a
      // linear scan over them instead of building a Set for this one
      // frame-constant post every frame. Same membership verdicts.
      const freshToA = last !== undefined ? last.to : null;
      const freshToB = last !== undefined ? last.via : null;
      const lastFrom = last?.from;
      const lastAll = last?.all ?? false;
      for (let ei = edgeEnds.length; ei < edgeFrom.length; ei++) edgeEnds.push({ a: pos.get(edgeFrom[ei]!), b: pos.get(edgeTo[ei]!) });
      for (let ei = 0; ei < edgeFrom.length; ei++) {
        const a = edgeEnds[ei]!.a;
        const b = edgeEnds[ei]!.b;
        if (a && b) {
          const fresh = last !== undefined && edgeFrom[ei] === lastFrom && ((freshToA !== null && freshToA.includes(edgeTo[ei]!)) || (freshToB !== null && freshToB.includes(edgeTo[ei]!)) || (lastAll && edgeTo[ei] !== lastFrom));
          canvas.line(a.x, a.y, b.x, b.y, fresh ? FRESH : EDGE);
        }
      }
      for (let ni = 0; ni < names.length; ni++) {
        // Nodes at/below the capped canvas draw nothing (every rect/text call clips
        // away wholly): skip them before the phase lookup and rect/text work.
        // x is always in bounds here (nodeW < WIDTH by layout), only y can clip away.
        if (nodeRectYs[ni]! >= height) continue;
        const n = names[ni]!;
        const phase = memberFlags[ni] ? phaseNow(n) : null;
        const border = phase === "working" ? WORKING : phase === "waiting" ? WAITING : EDGE;
        const x = nodeRectXs[ni]!;
        const y = nodeRectYs[ni]!;
        // Perimeter only: the FILL rect below overwrites the border rect's
        // interior in the same frame, so filling it first wrote ~2048 dead
        // pixels per node per frame. Strips paint the same visible pixels.
        // Perimeter in place, like the interior fill below: x/y are integers
        // (node centres are) and y+NODE_H-1 < height passed above, with x in bounds
        // by layout, so these fills land exactly where rect()'s clipped fills landed.
        const rowOff = nodeRowOff[ni]!;
        canvas.px.fill(border, rowOff, rowOff + NODE_W);
        canvas.px.fill(border, rowOff + (NODE_H - 1) * WIDTH, rowOff + (NODE_H - 1) * WIDTH + NODE_W);
        for (let py = y + 1; py < y + NODE_H - 1; py++) {
          canvas.px[py * WIDTH + x] = border;
          canvas.px[py * WIDTH + x + NODE_W - 1] = border;
        }
        // Interior fill in place: rect() re-asked Number.isInteger 4x and clamped per call, but
        // x/y are integers (node centers are) and y+NODE_H-1 < height already passed above, with
        // x in bounds by layout — every fill lands exactly where rect()'s clipped fill landed.
        canvas.px.fill(FILL, (y + 1) * WIDTH + x + 1, (y + 1) * WIDTH + x + NODE_W - 1);
        for (let fy = y + 2; fy < y + NODE_H - 1; fy++) {
          const off = fy * WIDTH + x + 1;
          canvas.px.fill(FILL, off, off + NODE_W - 2);
        }
        canvas.drawLower(x + 5, y + 4, nameLows[ni]!, phase === null || phase === "done" ? MUTED : TEXT);
      }
      // The last frame alone may alias the reusable canvas: encodeGif compresses
      // it before anything could redraw, and no later frame exists to clear it.
      yield [canvas.px, fi === stopList.length - 1 ? LAST_FRAME_CS : FRAME_CS] as const;
    }
  }
  // No delays array: the last frame's longer hold travels with that frame, as before.
  return encodeGif(WIDTH, height, () => frameStream());
}
