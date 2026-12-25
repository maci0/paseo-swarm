import { expect, test } from "bun:test";
import { Canvas, encodeGif, lzw } from "../server/gif";

const W = 20;
const H = 10;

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
// fractional origins, and uppercase. Whole-lane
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
  // and lowercasing on both cases; "x"/"k"/"i" are glyphs in the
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
      // A second call on the same canvas draws the same
      // pixels: output must equal the reference applied twice.
      canvas.text(x, y, s, 1);
      const base1 = textReference(x, y, s, new Uint8Array(W * H).fill(9));
      expect(canvas.px, `text2x(${x},${y},${JSON.stringify(s)})`).toEqual(textReference(x, y, s, base1));
    }
  }
  expect(sentinelCompared).toBe(20);
});

// Concurrency (auto-fix): a detached (transfer()ed) buffer is still a genuine
// Uint8Array, so lzw's view/prototype/SAB guards all passed it — but its
// length reads 0 and every byte reads undefined, so the consuming loop
// encoded an empty stream (clear + EOI only) where the caller's pixels
// belonged: a silently truncated frame instead of a refusal (the transfer
// twin of the SAB guard above it in lzw). Pin: detached data refuses in lzw
// and, through writeFrame's length check / lzw, in both encodeGif lanes,
// while a genuine empty view over a live buffer still encodes.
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
// claims drawLower(fit.toLowerCase()) draws exactly what text() does. Pin both lanes pixel-for-pixel against an
// independent per-cell reference (which lowercases itself, never via Canvas),
// including İ — whose lowercase is two code units (i + combining dot): a
// pre-lowering that truncated/iterated differently would shift every later
// glyph slot — and a second call on the same canvas.
test("text: pre-lowered drawLower lane matches text() and per-cell reference, incl. İ", () => {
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
      // A second call on the same canvas changes nothing.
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
  // Uppercase takes the same merged record.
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
