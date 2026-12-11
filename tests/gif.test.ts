import type { PluginServerContext } from "@getpaseo/plugin/server";
import { expect, test } from "bun:test";
import { readFileSync, rmSync, unlinkSync } from "node:fs";
import { registerSwarmServer } from "../index.server";
import { encodeGif, lzw, renderSwarmGif } from "../server/gif";
import { exportGifRpc } from "../shared/swarm";
import { scratchRoot } from "./scratch";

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
    // Truncated input reads past the end as 0 bits forever, so the loop below would
    // never see EOI and would grow `out` without bound; fail loudly instead.
    if (pos + size > bytes.length * 8) throw new Error("truncated LZW stream");
    let v = 0;
    for (let i = 0; i < size; i++, pos++) v |= ((bytes[pos >> 3]! >> (pos & 7)) & 1) << i;
    return v;
  };
  for (;;) {
    const code = read();
    if (code === clear) { reset(); prev = null; continue; }
    if (code === eoi) break;
    const entry: number[] = code < table.length ? table[code]! : [...prev!, prev![0]!];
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
  // A truncated stream has no EOI past its end; the decoder must throw, not spin.
  expect(() => unlzw(lzw(new Uint8Array(500).fill(2)).subarray(0, 3), 3)).toThrow("truncated");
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
    id: "x", source: "paseo", title: "demo", workspace: "w", coordinator: "lead",
    members: [{ name: "lead", role: "", model: "", state: "working", last: "", agentId: null, provider: "", native: false, needsYou: false, support: false, alert: null, activity: "", unread: null, channels: null }],
    posts: [post(1, "lead", ["w1"]), post(2, "w1", ["lead"]), post(3, "lead", ["w2"])],
    controls: [],
    overview: null,
    plan: null,
    narratorPage: null,
    canSend: false,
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

test("concurrent GIF exports in the same millisecond land on distinct paths, each a whole GIF", async () => {
  const handlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
  const server = { handle: (contract: { name: string }, fn: (input: unknown, ctx: unknown) => unknown) => handlers.set(contract.name, fn) } as unknown as PluginServerContext;
  const exportDir = scratchRoot("gif-");
  registerSwarmServer(server, { exportDir });
  const fn = handlers.get(exportGifRpc.name);
  if (!fn) throw new Error("export handler not registered");
  const paseo = {
    agents: {
      list: async () => ({
        entries: [
          { agent: { id: "root01", provider: "claude", model: null, title: "demo race", status: "idle", labels: {}, updatedAt: "2026-01-01T00:00:00Z", internal: false }, project: { projectName: "p" } },
          { agent: { id: "kid0001", provider: "codex", model: null, title: "kid", status: "idle", labels: { "paseo.parent-agent-id": "root01" }, updatedAt: "2026-01-01T00:00:00Z", internal: false }, project: { projectName: "p" } },
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      ref: (id: string) => ({
        timeline: {
          refetch: async () => ({ epoch: "e", hasOlder: false, startCursor: null, entries: [{ item: { type: "user_message", text: `task ${id}` }, timestamp: "2026-01-01T00:00:00Z", seqStart: 1, seqEnd: 1 }] }),
          subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }),
        },
        send: async () => {},
      }),
    },
  };
  const invoke = () => fn({ id: "paseo:root01" }, { paseo }) as Promise<{ path: string }>;
  const [a, b] = await Promise.all([invoke(), invoke()]);
  try {
    expect(a.path).not.toBe(b.path);
    expect(a.path).toMatch(/demo-race-\d+-\d+-[0-9a-f]{8}\.gif$/);
    expect(b.path).toMatch(/demo-race-\d+-\d+-[0-9a-f]{8}\.gif$/);
    for (const path of [a.path, b.path]) {
      const bytes = readFileSync(path);
      expect(new TextDecoder().decode(bytes.subarray(0, 6))).toBe("GIF89a");
      expect(bytes.at(-1)).toBe(0x3b);
    }
  } finally {
    rmSync(exportDir, { recursive: true, force: true });
    for (const path of [a.path, b.path]) {
      try { unlinkSync(path); } catch {}
    }
  }
});
