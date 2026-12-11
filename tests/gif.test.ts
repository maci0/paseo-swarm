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

test("encodeGif writes a looping GIF89a with one image per frame", () => {
  const gif = encodeGif(4, 2, [new Uint8Array(8), new Uint8Array(8).fill(5)], [10, 10]);
  expect(new TextDecoder().decode(gif.subarray(0, 6))).toBe("GIF89a");
  expect(gif[6]).toBe(4);
  expect(gif.at(-1)).toBe(0x3b);
  expect(gif.filter((b, i) => b === 0x2c && gif[i - 1] === 0x00 && gif[i - 2] === 0x00).length).toBeGreaterThanOrEqual(2);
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
  const frames = gif.filter((b, i) => b === 0xf9 && gif[i - 1] === 0x21).length;
  expect(frames).toBe(3);
});
