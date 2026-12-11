import { expect, test } from "bun:test";
import { encodeGif, lzw, renderSwarmGif } from "../server/gif";

/** Standard GIF LZW decoder, written independently of the encoder. */
function unlzw(bytes: Uint8Array, minSize: number): number[] {
  const clear = 1 << minSize;
  const eoi = clear + 1;
  let size = minSize + 1;
  let table: number[][] = [];
  const reset = () => {
    table = Array.from({ length: clear + 2 }, (_, i) => [i]);
    size = minSize + 1;
  };
  reset();
  const out: number[] = [];
  let pos = 0;
  let prev: number[] | null = null;
  const read = () => {
    let v = 0;
    for (let i = 0; i < size; i++, pos++) v |= ((bytes[pos >> 3]! >> (pos & 7)) & 1) << i;
    return v;
  };
  for (;;) {
    const code = read();
    if (code === clear) { reset(); prev = null; continue; }
    if (code === eoi) break;
    const entry = code < table.length ? table[code]! : [...prev!, prev![0]!];
    out.push(...entry);
    if (prev) table.push([...prev, entry[0]!]);
    prev = entry;
    if (table.length === 1 << size && size < 12) size++;
  }
  return out;
}

test("lzw round-trips, including past a full 4096-entry table", () => {
  const noisy = Uint8Array.from({ length: 40_000 }, (_, i) => (i * 7919 + (i >> 5)) % 8);
  for (const data of [new Uint8Array([3]), new Uint8Array(500).fill(2), noisy]) {
    expect(unlzw(lzw(data), 3)).toEqual([...data]);
  }
});

/**
 * Structural GIF walk: counts GCEs/images by skipping sub-blocks, so compressed-data
 * byte pairs (0x21 0xF9, 0x2C) inside a frame cannot inflate the count. Returns the
 * number of image descriptors, or -1 if the stream is malformed or truncated.
 * A planted extra/missing frame must change this count — and fail the tests below.
 */
function gifFrameCount(gif: Uint8Array): number {
  let i = 13;
  if (gif[10]! & 0x80) i += 3 * 2 ** ((gif[10]! & 0x7) + 1); // global color table
  let frames = 0;
  const skipSubBlocks = () => {
    while (i < gif.length && gif[i] !== 0) i += 1 + gif[i]!;
    i++; // block terminator
  };
  while (i < gif.length) {
    const b = gif[i++];
    if (b === 0x3b) break; // trailer
    if (b === 0x21) {
      i++; // label
      skipSubBlocks();
    } else if (b === 0x2c) {
      frames++;
      i += 8; // left, top, width, height
      if (gif[i]! & 0x80) i += 3 * 2 ** ((gif[i]! & 0x7) + 1); // local color table
      i += 2; // packed field + LZW min code size
      skipSubBlocks();
    } else return -1;
  }
  return i <= gif.length ? frames : -1;
}

test("encodeGif writes a looping GIF89a with one image per frame", () => {
  const gif = encodeGif(4, 2, [new Uint8Array(8), new Uint8Array(8).fill(5)], [10, 10]);
  expect(new TextDecoder().decode(gif.subarray(0, 6))).toBe("GIF89a");
  expect(gif[6]).toBe(4);
  expect(gif.at(-1)).toBe(0x3b);
  expect(gifFrameCount(gif)).toBe(2);
  expect(gifFrameCount(encodeGif(4, 2, [new Uint8Array(8)], [10]))).toBe(1);
});

test("renders one frame per post", () => {
  const post = (seq: number, from: string, to: string[]) => ({ seq, from, to, all: false, via: [], text: "", time: "", brief: false, channel: "" });
  const gif = renderSwarmGif({
    id: "x", source: "paseo", title: "demo", coordinator: "lead",
    members: [{ name: "lead", role: "", model: "", state: "working", last: "", agentId: null, support: false, alert: null }],
    posts: [post(1, "lead", ["w1"]), post(2, "w1", ["lead"]), post(3, "lead", ["w2"])],
    controls: [],
    overview: null,
    plan: null,
  });
  expect(gifFrameCount(gif)).toBe(3);
  // Cap: more than 150 posts still yield at most 150 frames, decoys in compressed data excluded.
  const many = (n: number) => ({
    id: "x", source: "paseo" as const, title: "demo", workspace: "", coordinator: "lead",
    members: [{ name: "lead", role: "", model: "m", state: "working" as const, last: "", agentId: null, support: false, alert: null, provider: "p", native: false, needsYou: false, activity: "", unread: null, channels: null }],
    posts: Array.from({ length: n }, (_, i) => post(i + 1, "lead", ["w1"])),
    controls: [], overview: null, plan: null, narratorPage: null, canSend: true,
  });
  expect(gifFrameCount(renderSwarmGif(many(200)))).toBe(150);
  expect(gifFrameCount(renderSwarmGif(many(0)))).toBe(1);
});
