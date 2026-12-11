import { expect, test } from "bun:test";
import { Canvas, encodeGif, lzw } from "../server/gif";

// Numeric lane (auto-fix): Canvas.line's huge/overflow path, reached when the
// step count passes 2^31 — via finite opposite-sign extremes (dx/dy overflow
// to Infinity) or step counts past 2^31 with finite deltas. The old path
// scaled dx/dy by their own magnitude: with scale = Infinity and a finite
// other delta, the sign-equality arms returned NaN and the segment was
// dropped whole, and with both deltas overflowing, (p - o0) lost p against
// |o0| ~ 1e308, so every column plotted the same other value. Pin both, plus
// the finite-huge pixels the old arithmetic already produced (must not move).

const W = 20;
const H = 10;
const plotted = (x0: number, y0: number, x1: number, y1: number): string[] => {
  const canvas = new Canvas(W, H);
  canvas.line(x0, y0, x1, y1, 1);
  const pts: string[] = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (canvas.px[y * W + x]) pts.push(`${x},${y}`);
  return pts;
};
const row = (y: number): string[] => Array.from({ length: W }, (_, x) => `${x},${y}`);
const col = (x: number): string[] => Array.from({ length: H }, (_, y) => `${x},${y}`);

// Per-cell reference for Canvas.text: each glyph bit fills a 2x2 block, floored and clipped.
const TEXT_GLYPHS: Record<string, string> = {
  a: "010101111101101", b: "110101110101110", k: "101101110101101", x: "101101010101101", i: "111010010010111", z: "111001010100111",
  "0": "111101101101111", "#": "101111101111101",
};
const textReference = (x: number, y: number, s: string, base?: Uint8Array): Uint8Array => {
  const px = new Uint8Array(base ?? new Uint8Array(W * H));
  let k = 0;
  for (const ch of s.toLowerCase()) {
    const gx = x + k * 8;
    k++;
    const g = TEXT_GLYPHS[ch];
    if (!g) continue;
    for (let b = 0; b < 15; b++) {
      if (g[b] !== "1") continue;
      const rx = gx + (b % 3) * 2;
      const ry = y + Math.floor(b / 3) * 2;
      for (let j = 0; j < 2; j++)
        for (let i = 0; i < 2; i++) {
          const X = Math.floor(rx + i);
          const Y = Math.floor(ry + j);
          if (X >= 0 && Y >= 0 && X < W && Y < H) px[Y * W + X] = 1;
        }
    }
  }
  return px;
};

test("line: near-horizontal crossing with overflowing dx is drawn, not dropped", () => {
  // True line at x=0 sits at y=4.5, which rounds up to row 5 across the canvas.
  // Numeric lane (auto-fix): the reversed overflow crossings below sit just
  // under the exact .5 (their halved-endpoint slope keeps only half the rise),
  // so the exact samples -- the stepper's own rounding of the true line --
  // round to row 4 / column 9, not the intercept form's row 5 / column 10.
  // Forward crossings stay row 5 / column 10 (exact .5 rounds toward +inf).
  expect(plotted(-1e308, 0, 1e308, 9)).toEqual(row(5));
  expect(plotted(1e308, 0, -1e308, 9)).toEqual([...Array.from({ length: W - 1 }, (_, i) => `${i + 1},4`), "0,5"]);
  expect(plotted(0, -1e308, 19, 1e308)).toEqual(col(10));
  expect(plotted(0, 1e308, 19, -1e308)).toEqual(["10,0", ...Array.from({ length: H - 1 }, (_, i) => `9,${i + 1}`)]);
});

test("line: opposite-sign diagonal at overflow magnitude steps per column", () => {
  const diag = Array.from({ length: H }, (_, i) => `${i},${i}`);
  expect(plotted(-1e308, -1e308, 1e308, 1e308)).toEqual(diag);
  expect(plotted(1e308, 1e308, -1e308, -1e308)).toEqual(diag);
});

test("line: axis-aligned overflow crossings keep their lane", () => {
  expect(plotted(-1e308, 5, 1e308, 5)).toEqual(row(5));
  expect(plotted(5, -1e308, 5, 1e308)).toEqual(col(5));
  expect(plotted(-1e308, 9, 1e308, 9)).toEqual(row(9));
});

test("line: finite-huge segments keep the pixels the old slope form produced", () => {
  expect(plotted(-3e9, 0, 3e9, 9)).toEqual(row(5));
  expect(plotted(0, -3e9, 19, 3e9)).toEqual(col(10));
  const diag = Array.from({ length: H }, (_, i) => `${i},${i}`);
  expect(plotted(-3e9, -3e9, 3e9, 3e9)).toEqual(diag);
  expect(plotted(0, 0, 3e9, 9)).toEqual(row(0));
});

// Whole-segment reject lane equivalence: the reject keyed on rounded endpoints
// dropped segments whose ceil(n) overshoot step plots inside. (-6,10)->(-0.5,9.5)
// rounds its far endpoint to (0,10) -- out on y -- yet the stepper's last step
// plots (0,9); the old reject returned whole, so that pixel (and the whole
// wall-adjacent fractional fringe) was lost. Pin every pixel against the scalar
// stepper (Math.round(x0+dx*i/n) for i<=ceil(n), clipped) over half/integer
// crossings of each wall plus the far-outside families that must stay empty.
test("line: wall-adjacent overshoot pixels match the scalar stepper, far-outside stays empty", () => {
  const reference = (x0: number, y0: number, x1: number, y1: number): Uint8Array => {
    const px = new Uint8Array(W * H);
    const n = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
    const dx = x1 - x0;
    const dy = y1 - y0;
    for (let i = 0; i <= Math.ceil(n); i++) {
      const X = Math.round(x0 + (dx * i) / n);
      const Y = Math.round(y0 + (dy * i) / n);
      if (X >= 0 && X < W && Y >= 0 && Y < H) px[Y * W + X] = 1;
    }
    return px;
  };
  const near = new Canvas(W, H);
  near.line(-6, 10, -0.5, 9.5, 1);
  expect(near.px).toEqual(reference(-6, 10, -0.5, 9.5));
  let compared = 0;
  const coords = [-6, -1.5, -0.5, 0, 0.5, 5, 9.5, 10, 18.9, 19.5, 20, 25];
  for (const x0 of coords)
    for (const y0 of coords)
      for (const x1 of coords)
        for (const y1 of coords) {
          const c = new Canvas(W, H);
          c.line(x0, y0, x1, y1, 1);
          expect(c.px, `line(${x0},${y0})->(${x1},${y1})`).toEqual(reference(x0, y0, x1, y1));
          compared++;
        }
  // Exact sweep size (12^4 coords): a looser bound would pass a generator edit
  // that silently shrinks the sweep toward vacuity — while still clearing 10000
  // (§6 planted-fault discipline).
  expect(compared).toBe(20736);
  for (const [x0, y0, x1, y1] of [
    [-30, 5, -5, 5], [25, 5, 40, 5], [5, -30, 5, -5], [5, 15, 5, 30],
    [-1e308, -1e308, -5e307, -5e307], [1e308, 0, 5e307, 5],
  ] as const) {
    const c = new Canvas(W, H);
    c.line(x0, y0, x1, y1, 1);
    expect(c.px.every((v) => v === 0), `line(${x0},${y0})->(${x1},${y1})`).toBe(true);
  }
  for (const [x0, y0, x1, y1] of [
    [Number.NaN, 0, 5, 5], [0, Number.NaN, 5, 5],
    [Number.POSITIVE_INFINITY, 0, 5, 5], [0, 0, Number.POSITIVE_INFINITY, 5],
    [Number.NEGATIVE_INFINITY, 0, Number.POSITIVE_INFINITY, 9],
  ] as const) {
    const c = new Canvas(W, H);
    c.line(x0, y0, x1, y1, 1);
    expect(c.px.every((v) => v === 0), `line(${x0},${y0})->(${x1},${y1})`).toBe(true);
  }
});


// Integer-endpoint lane equivalence: every all-integer-endpoint segment takes
// Canvas.line's Bresenham lane (integer midpoint/error recurrence), not the
// fractional stepper the wall sweep above pins. The wall sweep's integer
// coordinates sit on or outside the walls, so interior steep/shallow slopes
// (every octant, |dx| vs |dy| straddling 1, zero-length) never ran the lane
// against the scalar reference. Pin every pixel against the scalar stepper
// on sentinel-prefilled canvases, so a lane writing a stray pixel (or losing
// one) shows against the 2s the reference leaves behind.
test("line: integer-endpoint lane matches the scalar stepper on interior slopes", () => {
  const reference = (x0: number, y0: number, x1: number, y1: number): Uint8Array => {
    const px = new Uint8Array(W * H).fill(2);
    const n = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
    const dx = x1 - x0;
    const dy = y1 - y0;
    for (let i = 0; i <= Math.ceil(n); i++) {
      const X = Math.round(x0 + (dx * i) / n);
      const Y = Math.round(y0 + (dy * i) / n);
      if (X >= 0 && X < W && Y >= 0 && Y < H) px[Y * W + X] = 1;
    }
    return px;
  };
  const compared: string[] = [];
  const check = (x0: number, y0: number, x1: number, y1: number): void => {
    const c = new Canvas(W, H);
    c.px.fill(2);
    c.line(x0, y0, x1, y1, 1);
    expect(c.px, `line(${x0},${y0})->(${x1},${y1})`).toEqual(reference(x0, y0, x1, y1));
    compared.push(`${x0},${y0}->${x1},${y1}`);
  };
  // Every endpoint pair on an interior/exterior integer grid: all octants,
  // axis-aligned, diagonal, zero-length, and segments crossing one wall,
  // two walls, or missing the canvas entirely.
  const xs = [-21, -20, -1, 0, 1, 5, 10, 19, 20, 21];
  const ys = [-11, -10, -1, 0, 1, 4, 9, 10, 11];
  for (const x0 of xs)
    for (const y0 of ys)
      for (const x1 of xs)
        for (const y1 of ys) check(x0, y0, x1, y1);
  // Every slope with |dx|, |dy| <= 20 from four origins: the Bresenham error
  // term's sign/parity boundaries (|dx| = |dy|, off by one either way) run
  // even where neither endpoint approaches a wall.
  for (const [ox, oy] of [[0, 0], [19, 9], [5, 5], [-5, -5]] as const)
    for (let dx = -20; dx <= 20; dx++)
      for (let dy = -20; dy <= 20; dy++) check(ox, oy, ox + dx, oy + dy);
  // Exact integer-lane sweep size (10*9*10*9 = 90*90 grid + 4 origins *
  // 41*41 slopes): a looser bound would pass a generator edit that shrinks
  // the sweep near-vacuous.
  expect(compared.length).toBe(14824);
});

test("line: segments that miss the canvas at overflow magnitude draw nothing", () => {
  expect(plotted(-1e308, -1e308, 1e308, -1e308)).toEqual([]);
  expect(plotted(-1e308, -1e308, -1e308, 1e308)).toEqual([]);
});

// Numeric lane (auto-fix): the huge lane clamped `from`/`to` independently
// (max(lo,min(hi,..)) / max(lo,min(hi,..))), so a segment wholly past one
// wall collapsed its empty visible span onto the edge pixel and plotted it
// extrapolated past the nearest endpoint: (20.5,5)->(1e308,1e308) drew
// (19,4) although round(x)>=21 everywhere, and (-1e308,-1e308)->(-0.6,5)
// drew (0,0) although round(x)<=-1 everywhere. The scalar stepper plots both
// empty; an endpoint inside the rounding window (-0.4 rounds to 0) still
// plots its edge pixel.
test("line: huge-lane segments wholly past a wall plot no extrapolated edge pixel", () => {
  expect(plotted(20.5, 5, 1e308, 1e308)).toEqual([]);
  expect(plotted(-1e308, -1e308, -0.6, 5)).toEqual([]);
  expect(plotted(5, 20.5, 4, 1e308)).toEqual([]);
  expect(plotted(5, -1e308, 4, -0.6)).toEqual([]);
  // Rounding-window endpoints still land: -0.4 rounds to column 0.
  // Numeric lane (auto-fix): that endpoint pixel is (0,5) -- the endpoint's
  // own row -- not (0,0): slope 1 with intercept 0 extrapolated the far
  // endpoint's row across the canvas; the exact line at column 0 is y=5.
  expect(plotted(-1e308, -1e308, -0.4, 5)).toEqual(["0,5"]);
  expect(plotted(19.4, 5, 1e308, 1e308)).toEqual(["19,5"]);
  // Numeric lane (auto-fix): an endpoint far outside at 1e308 magnitude with
  // the other endpoint on the canvas edge: the exact line at the in-canvas
  // endpoint is that endpoint, so (0,5)->(5,0) plots only (5,0) and
  // (-1e308,0)->(1e308,1) plots row 1 (exact other(0)=0.5 rounds up), where
  // the halved/subnormal slope forms plotted extrapolated rows 0..5 = x=y.
  expect(plotted(-1e308, -1e308, 5, 0)).toEqual(["5,0"]);
  expect(plotted(-1e308, -1e308, 0, 5)).toEqual(["0,5"]);
  expect(plotted(-1e308, -1e308, 0, -1)).toEqual([]);
  expect(plotted(-1e308, 0, 1e308, 1)).toEqual(row(1));
});

// SIMD-review lane equivalence (auto-fix, test-only): the huge lane's
// intercept form is provisional — when exact re-sampling disagrees it
// clears the pixels it just wrote, restoring the prior bytes ("sentinel-
// prefill safe"), then plots the exact samples. Every huge-lane pin above
// draws on a zeroed canvas, where a restore-to-zero (or no restore at all
// on a pixel the exact lane does not repaint) reads identically to a
// correct restore: on the sentinel-prefilled canvas the provisional
// pixels land on 9s, so only a byte-exact restore brings them back.
// The cases are the named verify-and-restore families in server/gif.ts:
// the reversed halved-slope overflow crossing, the extrapolated far
// endpoint at slope 1, and the asymmetric both-huge miss. The reference
// is the zeroed-canvas pixel set itself over a 9-filled base — the exact
// samples the restore must leave, with every untouched pixel still 9.
test("line: huge-lane verify-and-restore brings back sentinel bytes it overwrote", () => {
  const cases: readonly (readonly [number, number, number, number])[] = [
    [1e308, 0, -1e308, 9],
    [-1e308, 0, 1e308, 9],
    [0, 1e308, 19, -1e308],
    [-1e308, -1e308, -0.4, 5],
    [-1e308, -3e307, 3e9, 3e9],
    [-3e307, -1e307, 3e307, 1e307],
    [-1e17, -28571428571428572, 1e17, 28571428571428572],
  ];
  let compared = 0;
  for (const [x0, y0, x1, y1] of cases) {
    const want = new Uint8Array(W * H).fill(9);
    for (const pt of plotted(x0, y0, x1, y1)) {
      const [px, py] = pt.split(",").map(Number);
      want[py! * W + px!] = 1;
    }
    const canvas = new Canvas(W, H);
    canvas.px.fill(9);
    canvas.line(x0, y0, x1, y1, 1);
    expect(canvas.px, `line(${x0},${y0})->(${x1},${y1})`).toEqual(want);
    compared++;
  }
  // Exact sweep size: a dropped case must fail, not pass vacuously.
  expect(compared).toBe(7);
});

// Numeric lane (auto-fix): a fractional/NaN/negative Canvas size truncated
// w*h (1.5x2 -> a 3-byte buffer at w=1.5, whose fractional iy*w+ix writes
// vanished into a sparse property instead of pixels) or threw a bare
// TypedArray RangeError. Refuse up front; a genuine 0 size still constructs.
test("Canvas: fractional, NaN, and negative sizes refuse instead of truncating w*h", () => {
  for (const [w, h] of [[1.5, 2], [2, 2.5], [Number.NaN, 2], [2, Number.NaN], [-1, 2], [2, -1]] as const)
    expect(() => new Canvas(w, h), `${w}x${h}`).toThrow(RangeError);
  expect(new Canvas(0, 0).px.length).toBe(0);
  expect(new Canvas(3, 2).px.length).toBe(6);
});

// Numeric lane (auto-fix): the huge lane's finite arm formed the other
// coordinate as e0 + slope*(p - o0), which loses p entirely once |o0| dwarfs
// the canvas (ulp at 5e307 swallows a 0..19 pixel): (-5e307,-5e307) ->
// (5e307,5e307) drew the top row instead of the diagonal, and 1e16/1e17
// diagonals stepped by ulps (2, 16) instead of 1. The intercept form keeps p
// exact at every magnitude; the 3e9 pixels pinned above (ulp << canvas)
// are unchanged, as the overflow-magnitude pixels are.
test("line: finite-huge diagonals step per pixel, not per ulp", () => {
  const diag = Array.from({ length: H }, (_, i) => `${i},${i}`);
  expect(plotted(-5e307, -5e307, 5e307, 5e307)).toEqual(diag);
  expect(plotted(5e307, 5e307, -5e307, -5e307)).toEqual(diag);
  expect(plotted(-1e16, -1e16, 1e16, 1e16)).toEqual(diag);
  expect(plotted(-1e17, -1e17, 1e17, 1e17)).toEqual(diag);
  expect(plotted(-5e307, -5e307, 5e307, -5e307)).toEqual([]);
});

// Numeric lane (auto-fix): rect()'s fractional lane looped `j < h` / `i < w`
// through set()'s per-pixel clip, so an Infinite (or 1e308) fractional bound
// never terminated — rect(0,0,1.5,Infinity) hung the export — while every
// finite bound plotted only the floored in-canvas cells. The lane now clips
// its loop bounds to those cells (pinned here against the floored-cell
// reference over the same sweep the clip was derived from), so Infinity
// draws the visible cells and terminates.
test("rect: fractional lane clips to floored in-canvas cells and terminates on Infinite bounds", () => {
  const rectPx = (x: number, y: number, w: number, h: number): string[] => {
    const canvas = new Canvas(W, H);
    canvas.rect(x, y, w, h, 1);
    const pts: string[] = [];
    for (let yy = 0; yy < H; yy++) for (let xx = 0; xx < W; xx++) if (canvas.px[yy * W + xx]) pts.push(`${xx},${yy}`);
    return pts;
  };
  const reference = (x: number, y: number, w: number, h: number): string[] => {
    const pts: string[] = [];
    for (let j = 0; j < h; j++)
      for (let i = 0; i < w; i++) {
        const X = Math.floor(x + i);
        const Y = Math.floor(y + j);
        if (X >= 0 && Y >= 0 && X < W && Y < H && !pts.includes(`${X},${Y}`)) pts.push(`${X},${Y}`);
      }
    return pts.sort();
  };
  let rectCompared = 0;
  for (const x of [-1.5, -0.5, 0, 0.5, 3.25, 19.5])
    for (const y of [-1.5, -0.5, 0, 0.5, 9.5])
      for (const w of [0, 0.5, 1, 2.5, 25])
        for (const h of [0, 0.5, 1, 2.5, 25]) {
          const expected = reference(x, y, w, h);
          const got = rectPx(x, y, w, h);
          expect([...got].sort(), `rect(${x},${y},${w},${h})`).toEqual(expected);
          rectCompared++;
        }
  expect(rectCompared).toBe(750);
  // Infinite bounds draw exactly the visible cells (pre-fix: hang).
  expect([...rectPx(0, 0, 1.5, Infinity)].sort()).toEqual(reference(0, 0, 1.5, H + 1));
  expect([...rectPx(0, 0, Infinity, 1.5)].sort()).toEqual(reference(0, 0, W + 1, 1.5));
  expect(rectPx(-1e308, 0, 1e308, 1.5)).toEqual([]);
  expect(rectPx(Number.NaN, 0, 2, 2)).toEqual([]);
});

// SIMD-review lane equivalence (auto-fix, test-only): Canvas.text's span lane
// claims pixels bit-identical to the per-cell rect() path ("Clipped/fractional
// cells keep the rect() path, pixels bit-identical either way"), but a span
// row half out of the canvas (ry = -1 or ry = H - 1) was skipped whole where
// rect() plots its one visible pixel row. Pin every output pixel against an
// independent per-cell reference (2x2 cell fills, each pixel floored and
// clipped — rect()/set() semantics) over integer origins straddling each edge,
// fractional origins, and uppercase through the lowercase memo. Whole-lane
// hashes elsewhere (renderSwarmGif boards) never clip a span row: every
// production caller draws fully inside, so only this direct sweep sees it.
test("text: span lane pixels match the per-cell reference at every clip edge", () => {
  const textPx = (x: number, y: number, s: string): Uint8Array => {
    const canvas = new Canvas(W, H);
    canvas.text(x, y, s, 1);
    return canvas.px;
  };
  let compared = 0;
  for (const y of [-9, -8, -7, -5, -3, -2, -1, 0, 1, 2, 5, 8, 9, 10])
    for (const x of [0, 1, 5, 14, 18, 19, 20]) {
      expect([...textPx(x, y, "a0#z")], `text(${x},${y})`).toEqual([...textReference(x, y, "a0#z")]);
      compared++;
    }
  for (const y of [-1.5, -0.5, 0.5, 1.5, 8.5, 9.5])
    for (const x of [0, 0.5, 3.25, 14.5]) {
      expect([...textPx(x, y, "a0#z")], `text(${x},${y})`).toEqual([...textReference(x, y, "a0#z")]);
      compared++;
    }
  for (const y of [-1, 0, 9])
    for (const x of [-3, -1, 17.5, 19]) {
      expect([...textPx(x, y, "A0BZ")], `text(${x},${y})`).toEqual([...textReference(x, y, "A0BZ")]);
      compared++;
    }
  // Exact sweep size (14*7 + 6*4 + 3*4): a looser bound would pass a
  // generator edit that silently shrinks the sweep to near-vacuity.
  expect(compared).toBe(134);
});

// Bench-verdict lane: text()'s span/GLYPH fast path claims "pixels
// bit-identical either way" to the per-cell rect() path, so a non-glyph
// char (skipped by both), a glyph char at fractional origins, and a
// repeated call drawing over a sentinel-prefilled canvas must all match
// the independent per-cell reference exactly. The sentinel prefill also
// proves no span-lane cell is left unwritten where the reference writes:
// a stale-cache or unwritten-span regression would leave 9s where the
// reference puts 1s (and vice versa) instead of matching byte for byte.
test("text: span lane matches per-cell reference on sentinel-prefilled canvases incl. non-glyph chars", () => {
  // Non-glyph interleave (" ", "ı") exercises the advance-without-draw path
  // and the lowercase memo on both cases; "x"/"k"/"i" are glyphs in the
  // thin reference above (full production table), not non-glyphs.
  // Exact sweep size (5 strings x 4 origins, each compared twice).
  let sentinelCompared = 0;
  for (const s of ["a0#z", "x aK0", "A0BZ", "zz a0#", "iIıx0"]) {
    for (const [x, y] of [[0, 0], [1, 1], [3.25, 0.5], [14, 8]] as const) {
      const canvas = new Canvas(W, H);
      canvas.px.fill(9);
      canvas.text(x, y, s, 1);
      expect(canvas.px, `text(${x},${y},${JSON.stringify(s)})`).toEqual(textReference(x, y, s, new Uint8Array(W * H).fill(9)));
      sentinelCompared++;
      // A second call on the same canvas reuses the lowercase memo and the
      // span cache: output must equal the reference applied twice.
      canvas.text(x, y, s, 1);
      const base1 = textReference(x, y, s, new Uint8Array(W * H).fill(9));
      expect(canvas.px, `text2x(${x},${y},${JSON.stringify(s)})`).toEqual(textReference(x, y, s, base1));
    }
  }
  expect(sentinelCompared).toBe(20);
});

// SIMD-review lane equivalence (auto-fix, test-only): Canvas.text's bounded
// lowercase memo is a lane over the unbounded toLowerCase() it replaces
// ("value is fit.toLowerCase(), so output is byte-identical") — at the 4096
// cap it evicts the oldest half in one pass, and an evicted-or-wrong memo
// hit would draw a stale string's glyphs (or skip a live one) exactly where
// the per-cell reference draws the requested text. Pin every pixel against
// the independent per-cell reference across the eviction boundary, twice:
// once evicting the string under test, once reading it back resident —
// a memo that stopped evicting, or keyed on anything but the exact fit
// string, fails while ordinary (under-cap) text tests stay green.
test("text: lowercase memo eviction lane matches per-cell reference across the cap", () => {
  // Distinct fit strings: each differs only in the non-glyph "!" run length,
  // so every memo key is unique while the drawn pixels stay glyph-shaped.
  const fit = (n: number): string => `A0${"!".repeat(n)}Z`;
  const SENTINEL = new Uint8Array(W * H).fill(9);
  const canvas = new Canvas(W, H);
  // Fill the memo to the cap (4096 entries), drawing only fit(0)'s glyphs.
  canvas.text(0, 0, fit(0), 1);
  canvas.px.set(SENTINEL);
  for (let n = 1; n < 4096; n++) canvas.text(0, 0, fit(n), 1);
  expect(canvas.lowerCache.size).toBe(4096);
  expect(canvas.lowerCache.has(fit(0))).toBe(true);
  // The 4097th distinct fit evicts the oldest half (fit(0)..fit(2047)).
  canvas.text(0, 0, fit(4096), 1);
  expect(canvas.lowerCache.size).toBe(2049);
  expect(canvas.lowerCache.has(fit(0))).toBe(false);
  expect(canvas.lowerCache.has(fit(2048))).toBe(true);
  // Evicted lane: re-drawing fit(0) must re-lowercase it and draw its glyphs.
  canvas.px.set(SENTINEL);
  canvas.text(0, 0, fit(0), 1);
  expect(canvas.px, "evicted fit(0)").toEqual(textReference(0, 0, fit(0), SENTINEL));
  // Resident lane: fit(3000) survived eviction; its memo hit must draw fit(3000).
  canvas.px.set(SENTINEL);
  canvas.text(0, 0, fit(3000), 1);
  expect(canvas.px, "resident fit(3000)").toEqual(textReference(0, 0, fit(3000), SENTINEL));
});

// Concurrency (auto-fix): a detached (transfer()ed) buffer is still a genuine
// Uint8Array, so lzw's view/prototype/SAB guards all passed it — but its
// length reads 0 and every byte reads undefined, so the consuming loop
// encoded an empty stream (clear + EOI only) where the caller's pixels
// belonged: a silently truncated frame instead of a refusal (the transfer
// twin of the SAB guard above it in lzw). Pin: detached data refuses in lzw
// and, through writeFrame's length check / lzw, in both encodeGif lanes,
// while a genuine empty view over a live buffer still encodes.
// Numeric lane (auto-fix): huge-lane intercept cancellation dropped crossings at 1e200/3e307 (intercept ~1e291, all samples outside); lane now re-samples exactly only when intercept plots nothing, pinned intercept pixels unchanged, true misses stay empty.
test("line: huge-lane crossings dropped by intercept cancellation plot their exact samples", () => {
  const thirdRow = ["0,0","1,0","2,1","3,1","4,1","5,2","6,2","7,2","8,3","9,3","10,3","11,4","12,4","13,4","14,5","15,5","16,5","17,6","18,6","19,6"];
  expect(plotted(-3e307, -1e307, 3e307, 1e307)).toEqual(thirdRow);
  expect(plotted(-1e200, -1e200 / 3, 1e200, 1e200 / 3)).toEqual(thirdRow);
  expect(plotted(-1e200 / 3, -1e200, 1e200 / 3, 1e200)).toEqual(Array.from({ length: H }, (_, y) => `${Math.round(y / 3)},${y}`));
  expect(plotted(-1e200, -1e200, 1e200, -1e200)).toEqual([]);
  expect(plotted(-1e308, -6.6e307, 1e308, 6.7e307)).toEqual([]);
});

// Auto-fix (huge-lane partial cancellation): the float intercept lane
// re-sampled exactly only when it plotted NOTHING. An inexact slope at a
// huge magnitude cancels only partly — intercept + slope*p lands inside the
// canvas at shifted pixels, so the plottedAny fallback never fired and the
// wrong pixels stuck ((-1e17,-2e17/7)->(1e17,2e17/7) drew 7 shifted pixels
// where the exact line draws 20). Pin those families to the exact line
// (dominant-axis samples of the true segment, other coordinate rounded
// half-up over the exact rational — the stepper's semantics), plus the
// mirrored slopes: a gate that trusts any finite slope plotting something
// fails all three.
test("line: huge-lane inexact-slope partial cancellation plots the exact line, not shifted intercept pixels", () => {
  const plottedSet = (x0: number, y0: number, x1: number, y1: number): string[] => {
    const canvas = new Canvas(W, H);
    canvas.line(x0, y0, x1, y1, 1);
    const pts: string[] = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (canvas.px[y * W + x]) pts.push(`${x},${y}`);
    return pts;
  };
  // Exact expectations (verified against exact rational sampling): slope 2/7
  // rising crosses the 20-wide canvas in 20 pixels; falling leaves at x=1.
  expect(plottedSet(-1e17, -28571428571428572, 1e17, 28571428571428572)).toEqual([
    "0,0", "1,0", "2,1", "3,1", "4,1", "5,1", "6,2", "7,2", "8,2", "9,3",
    "10,3", "11,3", "12,3", "13,4", "14,4", "15,4", "16,5", "17,5", "18,5", "19,5",
  ]);
  expect(plottedSet(-1e17, 28571428571428572, 1e17, -28571428571428572)).toEqual(["0,0", "1,0"]);
  // Slope 5/3 x-dominant: exact line exits the bottom at x=5.
  expect(plottedSet(-1e17, -166666666666666660, 1e17, 166666666666666660)).toEqual([
    "0,0", "1,1", "1,2", "2,3", "2,4", "3,5", "4,6", "4,7", "5,8", "5,9",
  ]);
});

test("lzw/encodeGif refuse a detached-buffer frame whose bytes were transferred away", () => {
  const detached = (): Uint8Array => {
    const v = new Uint8Array([1, 2, 3, 1]);
    (v.buffer as unknown as { transfer: () => ArrayBuffer }).transfer();
    return v;
  };
  expect(() => lzw(detached(), 8)).toThrow(TypeError);
  expect(() => lzw(detached(), 8)).toThrow("detached");
  expect(() => encodeGif(2, 2, [detached()], [10])).toThrow(RangeError);
  expect(() => encodeGif(2, 2, () => [[detached(), 10] as const])).toThrow(RangeError);
  // A genuine empty view over a live buffer is not detached and still encodes
  // (clear + EOI), so the refusal keys on detachment, not on length 0.
  const live = lzw(new Uint8Array(new ArrayBuffer(0)), 8);
  expect([...live]).toEqual([0, 3, 2]);
  // A live subarray of a larger buffer is unaffected by the check: it
  // encodes exactly the viewed bytes [1,2,3], not merely "something".
  const big = new Uint8Array([9, 1, 2, 3, 9]);
  expect([...lzw(big.subarray(1, 4), 8)]).toEqual([...lzw(new Uint8Array([1, 2, 3]), 8)]);
});

// Bench-verdict lane (auto-fix, test-only): renderSwarmGif's pre-lowered lane
// claims drawLower(fit.toLowerCase()) is exactly what text()'s memo resolves
// ("pixels unchanged", ref. toLowerCase()), bypassing the lowercase cache on
// every node every frame. Pin both lanes pixel-for-pixel against an
// independent per-cell reference (which lowercases itself, never via Canvas),
// including İ — whose lowercase is two code units (i + combining dot): a
// pre-lowering that truncated/iterated differently would shift every later
// glyph slot — and a second call reusing the memo on the same canvas.
test("text: pre-lowered drawLower lane matches text() memo lane and per-cell reference, incl. İ", () => {
  const lanes = ["A0#Z", "x aK0", "İ", "A0İa", "zz a0#"];
  let preLoweredCompared = 0;
  for (const s of lanes) {
    for (const [x, y] of [[0, 0], [1, 1], [3.25, 0.5]] as const) {
      const viaText = new Canvas(W, H);
      viaText.text(x, y, s, 1);
      expect(viaText.px, `text(${x},${y},${JSON.stringify(s)})`).toEqual(textReference(x, y, s));
      const viaPre = new Canvas(W, H);
      viaPre.drawLower(x, y, s.toLowerCase(), 1);
      expect(viaPre.px, `drawLower(${x},${y},${JSON.stringify(s)})`).toEqual(textReference(x, y, s));
      preLoweredCompared++;
      // Second call on the same canvas exercises the now-resident memo entry.
      viaText.text(x, y, s, 1);
      expect(viaText.px, `text2x(${x},${y},${JSON.stringify(s)})`).toEqual(textReference(x, y, s, textReference(x, y, s)));
    }
  }
  expect(preLoweredCompared).toBe(15);
});

// Hotpath lane equivalence: GLYPH merges span+cells into one record — every
// glyph's pixels must equal its per-cell reference exactly (the span merge
// and per-cell fallback both read the merged record).
test("text: merged glyph record pixels match per-cell reference for every production glyph", () => {
  // Reference glyph table for the whole production alphabet (a-z 0-9 -/#.).
  const FULL: Record<string, string> = {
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
  const refFor = (x: number, y: number, s: string): Uint8Array => {
    const px = new Uint8Array(W * H);
    let k = 0;
    for (const ch of s.toLowerCase()) {
      const gx = x + k * 8;
      k++;
      const g = FULL[ch];
      if (!g) continue;
      for (let b = 0; b < 15; b++) {
        if (g[b] !== "1") continue;
        const rx = gx + (b % 3) * 2;
        const ry = y + Math.floor(b / 3) * 2;
        for (let j = 0; j < 2; j++)
          for (let i = 0; i < 2; i++) {
            const X = Math.floor(rx + i);
            const Y = Math.floor(ry + j);
            if (X >= 0 && Y >= 0 && X < W && Y < H) px[Y * W + X] = 1;
          }
      }
    }
    return px;
  };
  const ALL = Object.keys(FULL);
  let compared = 0;
  for (const ch of ALL) {
    const canvas = new Canvas(W, H);
    canvas.text(1, 1, `x${ch}z`, 1);
    expect(canvas.px, ch).toEqual(refFor(1, 1, `x${ch}z`));
    compared++;
  }
  // Exact production-alphabet size (26 letters + 10 digits + "-/#."), not
  // ALL.length: deriving the count from the sweep's own table passes a
  // dropped glyph (table and count shrink together) while every remaining
  // glyph still matches — the sweep would decide nothing about the missing
  // char. Hardcoded like the neighbouring 20736/14824 sweep pins.
  expect(compared).toBe(40);
  expect(ALL.length).toBe(40);
  // Uppercase through the lowercase memo takes the same merged record.
  const up = new Canvas(W, H);
  up.text(1, 1, "QWERTYUIOP", 1);
  expect(up.px).toEqual(refFor(1, 1, "qwertyuiop"));
});

// Bench-verdict lane: Canvas.rect's integer lane claims the same clipped
// cells as its fractional set() path ("Integer rects ... fill whole rows
// at once instead of paying a set() call per pixel"), and the fractional
// lane in tests/gifcap.test.ts is already pinned against a per-cell
// reference. No test ran the integer lane against that reference:
// whole-board hashes draw only on-canvas rects, so a clipped row dropped
// or a negative-size rect filling past its origin passed unseen. Pin
// every pixel against the per-cell set() reference, on a sentinel
// prefill, for interior, each-edge clip, fully-outside, zero-size,
// negative-size, and huge-integer rects (huge sizes must fill the
// visible cells, not loop or wrap).
test("rect: integer lane pixels match the per-cell reference incl. clips and huge sizes", () => {
  const RW = 6;
  const RH = 4;
  const reference = (x: number, y: number, w: number, h: number): Uint8Array => {
    const px = new Uint8Array(RW * RH).fill(9);
    for (let j = 0; j < h; j++)
      for (let i = 0; i < w; i++) {
        const X = Math.floor(x + i);
        const Y = Math.floor(y + j);
        if (Number.isInteger(X) && Number.isInteger(Y) && X >= 0 && Y >= 0 && X < RW && Y < RH) px[Y * RW + X] = 1;
      }
    return px;
  };
  const rectPx = (x: number, y: number, w: number, h: number): Uint8Array => {
    const canvas = new Canvas(RW, RH);
    canvas.px.fill(9);
    canvas.rect(x, y, w, h, 1);
    return canvas.px;
  };
  let compared = 0;
  const cases: readonly (readonly [number, number, number, number])[] = [
    [1, 1, 3, 2], [-2, 1, 4, 2], [4, 3, 5, 5], [0, 0, 6, 4], [-1, -1, 3, 3],
    [5, 0, 1, 1], [6, 0, 1, 1], [0, 4, 1, 1], [2, 2, 0, 3], [2, 2, 3, 0],
    [-5, -5, 3, 3], [1, 1, -2, 3], [1, 1, 3, -2], [0, 0, 0, 0], [1, 1, 0, 0],
  ];
  for (const [x, y, w, h] of cases) {
    expect(rectPx(x, y, w, h), `rect(${x},${y},${w},${h})`).toEqual(reference(x, y, w, h));
    compared++;
  }
  // Exact sweep size (15 cases), not cases.length: deriving the count from
  // the cases array passes a deleted case (array and count shrink together).
  expect(compared).toBe(15);
  expect(cases.length).toBe(15);
  // Huge integer sizes: the visible cells fill (x + w overflows past the
  // canvas and clips), a rect wholly past an edge stays empty, and a
  // negative huge size draws nothing (no width loop to wrap).
  expect(rectPx(0, 0, 1e308, 1e308)).toEqual(new Uint8Array(RW * RH).fill(1));
  expect(rectPx(5, 3, 1e308, 1e308)).toEqual(reference(5, 3, 1, 1));
  expect(rectPx(6, 0, 1e308, 2)).toEqual(reference(6, 0, 1, 2));
  expect(rectPx(1, 1, -1e308, 2)).toEqual(new Uint8Array(RW * RH).fill(9));
});

// Bench-verdict lane: Canvas.text's indexed code-unit walk claims a valid
// surrogate pair advances the glyph slot once, "exactly the code points
// for..of yielded" (drawLower in server/gif.ts). Every other text pin uses
// BMP strings, so a pair counted as two slots (glyphs after it landing one
// slot right) or a lone surrogate eating its neighbour passed unseen. Pin
// pixels against the for..of per-cell reference on sentinel canvases for
// paired, lone-high, lone-low, and reversed surrogates plus the glyphs
// after them (a mis-advance moves those glyphs, so the pin sees it).
test("text: surrogate pairs advance one glyph slot, matching the for..of reference", () => {
  const cases = ["a\uD83D\uDE00#0", "A\uD83D\uDE00#", "a\uD800#0", "a\uD800\uDC00#", "a\uDC00#0", "ab"];
  let compared = 0;
  for (const s of cases) {
    const canvas = new Canvas(W, H);
    canvas.px.fill(9);
    canvas.text(0, 0, s, 1);
    expect(canvas.px, JSON.stringify(s)).toEqual(textReference(0, 0, s, new Uint8Array(W * H).fill(9)));
    compared++;
  }
  // Exact sweep size (6 cases), not cases.length: deriving the count from
  // the cases array passes a deleted case (array and count shrink together).
  expect(compared).toBe(6);
  expect(cases.length).toBe(6);
});

// SIMD-review lane equivalence (auto-fix, test-only): Canvas.rect's
// fractional lane (server/gif.ts) clips by the floored cells: it derives an
// integer guard from the resolved bounds (`x0 = max(0, ceil(x - floor(x)))`,
// `x1 = min(w, ceil(W - x))`, likewise the y arm), then writes floored cells
// under a strict per-cell bounds check. The integer-lane pin above feeds the
// fractional lane case [1.5, 0.5, 2, 2] only through cell floors that never
// clip at fractional offsets; a guard that skipped the offset correction
// (bounding by ceil(x + w) instead of x + ceil(...)) or ran unbounded
// would write/settle cells past an edge on the clip lanes below, and a
// guard bounded only on one axis leaves the other axis past-edge. The
// per-cell reference writes exactly the floored in-canvas cells reachable
// without looping unbounded extents: its loop window is derived from the
// canvas itself (cells outside floors never land), which is the same
// verdict as the pre-lane per-cell loop with those bounds resolved.
// canvases are sentinel-prefilled (9) so an unwritten or over-written cell
// shows; the counter pins the sweep size so a dropped case fails.
test("rect: fractional lane clips to floored cells at fractional offsets on every edge", () => {
  const RW = 6;
  const RH = 4;
  const reference = (x: number, y: number, w: number, h: number): Uint8Array => {
    const px = new Uint8Array(RW * RH).fill(9);
    const j0 = Math.max(0, Math.ceil(-y));
    const j1 = Math.min(h, Math.ceil(RH - y));
    const i0 = Math.max(0, Math.ceil(-x));
    const i1 = Math.min(w, Math.ceil(RW - x));
    for (let j = j0; j < j1; j++)
      for (let i = i0; i < i1; i++) {
        const X = Math.floor(x + i);
        const Y = Math.floor(y + j);
        if (Number.isInteger(X) && Number.isInteger(Y) && X >= 0 && Y >= 0 && X < RW && Y < RH) px[Y * RW + X] = 1;
      }
    return px;
  };
  const rectPx = (x: number, y: number, w: number, h: number): Uint8Array => {
    const canvas = new Canvas(RW, RH);
    canvas.px.fill(9);
    canvas.rect(x, y, w, h, 1);
    return canvas.px;
  };
  // Fractional offsets clipping at each edge (left/top/right/bottom), exact
  // boundary floors (x = -0.5 floors to -1, x + w landing past the wall),
  // sub-cell spans (w < 1), and an interior offset the guard must not clip.
  const cases: readonly (readonly [number, number, number, number])[] = [
    [-0.5, 0.5, 3, 2],
    [0.5, -0.5, 3, 3],
    [4.5, 0.5, 3, 2],
    [0.5, 2.5, 3, 3],
    [-1.5, -1.5, 4, 4],
    [5.5, 3.5, 4, 4],
    [0.5, 0.5, 0.5, 0.5],
    [-0.5, -0.5, 1, 1],
    [1.5, 1.5, 2, 2],
  ];
  let compared = 0;
  for (const [x, y, w, h] of cases) {
    expect(rectPx(x, y, w, h), `rect(${x},${y},${w},${h})`).toEqual(reference(x, y, w, h));
    compared++;
  }
  // Exact sweep size (9 cases), not cases.length: deriving the count from
  // the cases array passes a deleted case (array and count shrink together).
  expect(compared).toBe(9);
  expect(cases.length).toBe(9);
});
