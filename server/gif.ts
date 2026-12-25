// Animated GIF of a swarm's mention graph: one frame per post up to MAX_FRAMES, then one per sampled post.
// Own GIF89a/LZW encoder and 3x5 pixel font.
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

/** Set pixels as flat [x, y, ...] in row-major order, and the same pixels as flat horizontal runs [x0, y, x1, y, ...]. */
type GlyphRec = { cells: readonly number[]; spans: readonly number[] };
/** Glyphs by char code. */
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

/** `s` cut to `n` glyphs, keeping the last four: generated names differ only at the end. */
function fittedText(s: string, n: number): string {
  const TAIL = 4;
  // Also catches NaN, and negatives, which slice would count from the end.
  if (!(n > 0)) return "";
  const budget = Math.max(0, Math.floor(n));
  return s.length <= budget ? s : budget > TAIL ? `${s.slice(0, budget - TAIL - 1)}.${s.slice(-TAIL)}` : s.slice(0, budget);
}

const ADV = 4 * FONT_SCALE;
/** Glyphs that fit in a node. */
const NODE_FIT_CHARS = Math.max(0, Math.floor((NODE_W - 8) / ADV));
const TITLE_FIT_CHARS = Math.max(0, Math.floor((WIDTH - 140) / ADV));

export class Canvas {
  readonly px: Uint8Array;
  readonly w: number;
  readonly h: number;
  constructor(w: number, h: number) {
    if (!Number.isInteger(w) || !Number.isInteger(h) || w < 0 || h < 0) {
      throw new RangeError(`Canvas size must be non-negative integers, got ${w}x${h}`);
    }
    this.w = w;
    this.h = h;
    this.px = new Uint8Array(w * h);
  }
  set(x: number, y: number, c: number) {
    // Floor, not |0, which wraps past 2^31 onto live pixels.
    if (x >= 0 && y >= 0 && x < this.w && y < this.h) {
      this.px[Math.floor(y) * this.w + Math.floor(x)] = c;
    }
  }
  rect(x: number, y: number, w: number, h: number, c: number) {
    if (Number.isInteger(x) && Number.isInteger(y) && Number.isInteger(w) && Number.isInteger(h)) {
      const x0 = Math.max(0, x);
      const y0 = Math.max(0, y);
      const x1 = Math.min(this.w, x + w);
      const y1 = Math.min(this.h, y + h);
      if (x1 <= x0 || y1 <= y0) return;
      const px = this.px;
      const W = this.w;
      const rw = x1 - x0;
      for (let off = y0 * W + x0, end = y1 * W + x0; off < end; off += W) px.fill(c, off, off + rw);
      return;
    }
    // Fractional rects: clip the loops first, so an infinite size ends.
    if (!Number.isFinite(x) || !Number.isFinite(y) || !(w > 0) || !(h > 0)) return;
    const i0 = Math.max(0, Math.ceil(-x));
    const i1 = Math.min(w, Math.ceil(this.w - x));
    const j0 = Math.max(0, Math.ceil(-y));
    const j1 = Math.min(h, Math.ceil(this.h - y));
    for (let j = j0; j < j1; j++) for (let i = i0; i < i1; i++) this.set(x + i, y + j, c);
  }
  /** One pixel per step of the longer axis, clipped. Endpoints must be finite: the step count is their distance. */
  line(x0: number, y0: number, x1: number, y1: number, c: number) {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const n = Math.max(Math.abs(dx), Math.abs(dy), 1);
    const px = this.px;
    const W = this.w;
    const H = this.h;
    // A fractional length still reaches its rounded endpoint.
    const steps = Math.ceil(n);
    for (let i = 0; i <= steps; i++) {
      const X = Math.round(x0 + (dx * i) / n);
      const Y = Math.round(y0 + (dy * i) / n);
      if (X >= 0 && Y >= 0 && X < W && Y < H) px[Y * W + X] = c;
    }
  }
  text(x: number, y: number, s: string, c: number, max = Infinity) {
    const fit = max === Infinity ? s : fittedText(s, Number.isFinite(max) ? Math.max(0, Math.floor(max / ADV)) : 0);
    this.drawLower(x, y, fit.toLowerCase(), c);
  }

  /** Draws a string that is already lowercase. A surrogate pair takes one blank glyph slot. */
  drawLower(x: number, y: number, low: string, c: number) {
    const px = this.px;
    const W = this.w;
    const H = this.h;
    const intY = Number.isInteger(y);
    const intX = Number.isInteger(x);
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
      // Glyphs fully inside at integer x fill whole runs; the rest go through rect, which clips.
      const inX = intX && gx >= 0 && gx + 3 * FONT_SCALE <= W;
      if (inX) {
        if (intY) {
          // A run cut by the top or bottom edge keeps its visible row.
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

/** LZW dictionary: `(prefix << 8) | byte` to code, valid only where STAMP equals the current epoch, so a clear is O(1).
 *  Shared by all calls, so `lzw` must stay synchronous and never call back into caller code. */
const DICT = new Int32Array(MAX_CODE * 256);
const STAMP = new Int32Array(MAX_CODE * 256);
let epoch = 1;

/** GIF LZW with the code-size timing standard decoders expect. */
export function lzw(data: Uint8Array, minSize = MIN_CODE_SIZE): Uint8Array {
  // Only a genuine Uint8Array: a proxy or subclass can run caller code on a read, which may reenter and corrupt DICT.
  // isView is false for a proxy.
  if (!ArrayBuffer.isView(data) || Object.getPrototypeOf(data) !== Uint8Array.prototype) {
    throw new TypeError(`GIF LZW data must be a Uint8Array, got ${data === null ? "null" : typeof data}`);
  }
  // Another thread could change shared bytes mid-encode.
  if (data.buffer instanceof SharedArrayBuffer) {
    throw new TypeError("GIF LZW data must not be backed by a SharedArrayBuffer (another thread could mutate it mid-encode)");
  }
  // A detached buffer reads as empty and would encode a blank frame.
  if ((data.buffer as { detached?: boolean }).detached) {
    throw new TypeError("GIF LZW data must not be backed by a detached ArrayBuffer (its bytes were transferred away; encoding it would emit an empty stream)");
  }
  // Below 2 the clear and end codes collide with pixels; above 8 codes start wider than a byte.
  if (!Number.isInteger(minSize) || minSize < 2 || minSize > 8) {
    throw new RangeError(`GIF LZW minimum code size must be an integer in [2, 8], got ${minSize}`);
  }
  // A larger literal would be read as a control code.
  const maxLiteral = (1 << minSize) - 1;
  // Before the epoch leaves the Int32 range.
  if (epoch >= 2_000_000_000) {
    STAMP.fill(0);
    epoch = 1;
  }
  let ep = epoch++;
  const clear = 1 << minSize;
  const eoi = clear + 1;
  let out = new Uint8Array(1024);
  let outLen = 0;
  let size = minSize + 1;
  let next = eoi + 1;
  let clearFlag = false;
  let acc = 0;
  let bits = 0;
  const dict = DICT;
  const stamp = STAMP;
  // Known codes for runs of one byte, valid for one epoch: codes[m] is the code of m repeats, `longest` the largest
  // known m, and `knownMiss` says that longest + 1 is absent.
  interface RunSlot { epoch: number; codes: number[]; longest: number; knownMiss: boolean }
  const runSlots: (RunSlot | undefined)[] = new Array(256);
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
    return out.subarray(0, outLen);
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
    // A run of one byte, the common case in flat frames, is consumed in jumps to the longest known repeat.
    // Emits exactly what the per-byte path below would.
    if (i + 1 < dn && data[i + 1] === k) {
      let remaining = 2;
      for (let j = i + 2; j < dn && data[j] === k; j++) remaining++;
      // The current string must first become the single literal k.
      while (remaining > 0 && prefix !== k) {
        const keyR = (prefix << 8) | k;
        if (stamp[keyR] === ep) prefix = dict[keyR]!;
        else emitMiss(k);
        remaining--;
        i++;
      }
      if (remaining > 0) {
        let slot: RunSlot;
        const existingSlot = runSlots[k];
        if (existingSlot === undefined || existingSlot.epoch !== ep) {
          slot = runSlots[k] = { epoch: ep, codes: [0, k], longest: 1, knownMiss: false };
        } else {
          slot = existingSlot;
        }
        let m = 1; // exponent of the current string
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
          // The next byte is a miss.
          prefix = slot.codes[longest]!;
          const before = next;
          const willClear = next >= MAX_CODE;
          emitMiss(k);
          remaining--;
          i++;
          if (willClear) {
            // The table was cleared.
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
      // `i` is on the first byte after the run; the loop adds one.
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
  return out.subarray(0, outLen);
}

const GIF_HEADER = new TextEncoder().encode("GIF89a");
const PALETTE_BYTES = new Uint8Array(PALETTE.flatMap((rgb) => [...rgb]));
const NETSCAPE_LOOP = new TextEncoder().encode("NETSCAPE2.0");
const TITLE_STRIP = /[^\w #./-]/g;

export function encodeGif(
  w: number,
  h: number,
  frames: readonly Uint8Array[] | (() => Iterable<readonly [Uint8Array, number]>),
  delaysCs?: readonly number[],
): Uint8Array {
  // u16 below masks to 16 bits, so a larger value would wrap into a corrupt header.
  for (const [name, v] of [["width", w], ["height", h]] as const) {
    if (!Number.isInteger(v) || v < 1 || v > 0xffff) throw new RangeError(`GIF ${name} must be an integer in [1, 65535], got ${v}`);
  }
  // The factory form yields [pixels, delayCs] and may reuse one canvas, since each frame is encoded before the next is drawn.
  const streamed = typeof frames === "function";
  // Array form: read each entry once, so what was validated is what gets written.
  let frameList: readonly Uint8Array[] | null = null;
  let delayList: readonly number[] | null = null;
  if (!streamed) {
    const frameCount = (frames as readonly Uint8Array[]).length;
    if (delaysCs === undefined) throw new RangeError(`GIF frame delay count (0) must match frame count (${frameCount})`);
    const delayCount = delaysCs.length;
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
  return out.subarray(0, outLen);
}

/** Names drawn, in order of appearance: 35 rows, a canvas 2018 px tall. More would grow every frame's cost without bound. Edges to
 *  names past the cap are not drawn. */
const MAX_DRAWN_NAMES = 171;

export function renderSwarmGif(s: Swarm): Uint8Array {
  // Narrators and monitors stay off the graph, as in the Graph tab.
  const support = new Set<string>();
  for (const m of s.members) if (m.support) support.add(m.name);
  // The first MAX_DRAWN_NAMES names in order of appearance, coordinator first. Names only reached through `via` are not drawn.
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
  const height = TOP + ROW_GAP * (rows + 1) + NODE_H;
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
  const edgeEnds: { a: { x: number; y: number } | undefined; b: { x: number; y: number } | undefined }[] = [];
  const total = s.posts.length;
  const stops = total <= MAX_FRAMES ? Array.from({ length: total }, (_, i) => i + 1)
    : Array.from({ length: MAX_FRAMES }, (_, i) => Math.round(((i + 1) * total) / MAX_FRAMES));
  const progressDenom = Math.max(total, 1);
  const title = `${s.title}`.replace(TITLE_STRIP, "");
  const titleLow = fittedText(title, TITLE_FIT_CHARS).toLowerCase();
  const nameLows = names.map((n) => fittedText(n, NODE_FIT_CHARS).toLowerCase());
  const canvas = new Canvas(WIDTH, height);
  // Each post is applied once as the frames advance. Phases must match phasesOf in shared/replay.
  const tracked = new Set(names);
  const lastOwn = new Map<string, number>();
  const lastCalled = new Map<string, number>();
  // The latest @all posts of two different senders: for any name, its latest @all call is one of them.
  let allLatestAt = -1;
  let allLatestFrom: string | null = null;
  let allPrevAt = -1;
  let allPrevFrom: string | null = null;
  const edgeIndex = new Map<string, Map<string, number>>();
  const edgeFrom: string[] = [];
  const edgeTo: string[] = [];
  const addEdge = (from: string, to: string) => {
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
      ownDone.set(p.from, DONE.test(p.text));
    }
    for (const t of p.to) {
      if (tracked.has(t)) lastCalled.set(t, i);
      addEdge(p.from, t);
    }
    for (const t of p.via) {
      if (tracked.has(t)) lastCalled.set(t, i);
      addEdge(p.from, t);
    }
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
  // Frames share one canvas; encodeGif reads each before the next is drawn.
  function* frameStream(): Generator<readonly [Uint8Array, number]> {
    const stopList = stops.length ? stops : [0];
    for (let fi = 0; fi < stopList.length; fi++) {
      const upto = stopList[fi]!;
      while (applied < upto) {
        applyPost(s.posts[applied]!, applied);
        applied++;
      }
      if (fi > 0) canvas.px.fill(0);
      canvas.drawLower(8, 8, titleLow, TEXT);
      canvas.text(WIDTH - 120, 8, `#${upto}/${total}`, MUTED);
      canvas.rect(8, 26, Math.round(((WIDTH - 16) * upto) / progressDenom), 2, TEXT);
      const last = upto > 0 ? s.posts[upto - 1] : undefined;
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
        const n = names[ni]!;
        const phase = memberFlags[ni] ? phaseNow(n) : null;
        const border = phase === "working" ? WORKING : phase === "waiting" ? WAITING : EDGE;
        const x = nodeRectXs[ni]!;
        const y = nodeRectYs[ni]!;
        // Border and fill are written directly: nodes always lie fully inside the canvas at integer positions.
        const rowOff = nodeRowOff[ni]!;
        canvas.px.fill(border, rowOff, rowOff + NODE_W);
        canvas.px.fill(border, rowOff + (NODE_H - 1) * WIDTH, rowOff + (NODE_H - 1) * WIDTH + NODE_W);
        for (let py = y + 1; py < y + NODE_H - 1; py++) {
          canvas.px[py * WIDTH + x] = border;
          canvas.px[py * WIDTH + x + NODE_W - 1] = border;
        }
        canvas.px.fill(FILL, (y + 1) * WIDTH + x + 1, (y + 1) * WIDTH + x + NODE_W - 1);
        for (let fy = y + 2; fy < y + NODE_H - 1; fy++) {
          const off = fy * WIDTH + x + 1;
          canvas.px.fill(FILL, off, off + NODE_W - 2);
        }
        canvas.drawLower(x + 5, y + 4, nameLows[ni]!, phase === null || phase === "done" ? MUTED : TEXT);
      }
      yield [canvas.px, fi === stopList.length - 1 ? LAST_FRAME_CS : FRAME_CS] as const;
    }
  }
  return encodeGif(WIDTH, height, () => frameStream());
}
