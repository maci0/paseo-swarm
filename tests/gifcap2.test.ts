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
