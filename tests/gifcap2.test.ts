import { expect, test } from "bun:test";
import { Canvas } from "../server/gif";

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

test("line: near-horizontal crossing with overflowing dx is drawn, not dropped", () => {
  // True line at x=0 sits at y=4.5, which rounds up to row 5 across the canvas.
  expect(plotted(-1e308, 0, 1e308, 9)).toEqual(row(5));
  expect(plotted(1e308, 0, -1e308, 9)).toEqual(row(5));
  expect(plotted(0, -1e308, 19, 1e308)).toEqual(col(10));
  expect(plotted(0, 1e308, 19, -1e308)).toEqual(col(10));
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

test("line: segments that miss the canvas at overflow magnitude draw nothing", () => {
  expect(plotted(-1e308, -1e308, 1e308, -1e308)).toEqual([]);
  expect(plotted(-1e308, -1e308, -1e308, 1e308)).toEqual([]);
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
  const GLYPHS: Record<string, string> = {
    a: "010101111101101", b: "110101110101110", z: "111001010100111",
    "0": "111101101101111", "#": "101111101111101",
  };
  const reference = (x: number, y: number, s: string): Uint8Array => {
    const px = new Uint8Array(W * H);
    let k = 0;
    for (const ch of s.toLowerCase()) {
      const gx = x + k * 8;
      k++;
      const g = GLYPHS[ch];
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
  const textPx = (x: number, y: number, s: string): Uint8Array => {
    const canvas = new Canvas(W, H);
    canvas.text(x, y, s, 1);
    return canvas.px;
  };
  let compared = 0;
  for (const y of [-9, -8, -7, -5, -3, -2, -1, 0, 1, 2, 5, 8, 9, 10])
    for (const x of [0, 1, 5, 14, 18, 19, 20]) {
      expect([...textPx(x, y, "a0#z")], `text(${x},${y})`).toEqual([...reference(x, y, "a0#z")]);
      compared++;
    }
  for (const y of [-1.5, -0.5, 0.5, 1.5, 8.5, 9.5])
    for (const x of [0, 0.5, 3.25, 14.5]) {
      expect([...textPx(x, y, "a0#z")], `text(${x},${y})`).toEqual([...reference(x, y, "a0#z")]);
      compared++;
    }
  for (const y of [-1, 0, 9])
    for (const x of [-3, -1, 17.5, 19]) {
      expect([...textPx(x, y, "A0BZ")], `text(${x},${y})`).toEqual([...reference(x, y, "A0BZ")]);
      compared++;
    }
  expect(compared).toBeGreaterThan(100);
});
