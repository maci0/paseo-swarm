import { afterEach, beforeEach, expect, test } from "bun:test";
import { z } from "zod";
import { keep, recall } from "../client/stash";

const schema = z.object({ n: z.number() });
let data: Map<string, string>;
let full = false;

beforeEach(() => {
  data = new Map();
  full = false;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      // Full KeyValueStore surface (length/key enumeration) like real
      // localStorage: stash.storedKeys() scans it to adopt orphans left by
      // another tab. A fake without length/key silently disables that path,
      // so orphan eviction passed untested while production runs it.
      get length() { return data.size; },
      key: (i: number) => [...data.keys()][i] ?? null,
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (full) throw new Error("QuotaExceededError");
        data.set(k, v);
      },
      removeItem: (k: string) => void data.delete(k),
    },
  });
});
afterEach(() => Reflect.deleteProperty(globalThis, "localStorage"));

test("a kept reply comes back only while it still matches the schema", () => {
  expect(recall("a", schema)).toBeUndefined();
  keep("a", { n: 1 });
  const first = recall("a", schema);
  expect(first).toEqual({ n: 1 });
  // Fresh parse per recall: mutating one result must not leak into the next
  // (no shared/cached object behind the verdict).
  if (first) first.n = 99;
  expect(recall("a", schema)).toEqual({ n: 1 });
  data.set("paseo-swarm:last:a", "{not json");
  expect(recall("a", schema)).toBeUndefined();
  data.set("paseo-swarm:last:a", JSON.stringify({ n: "1" }));
  expect(recall("a", schema)).toBeUndefined();
});

test("only the 8 most recent keys are kept, and a re-kept key counts as recent", () => {
  for (let i = 0; i < 8; i++) keep(`k${i}`, { n: i });
  keep("k0", { n: 0 });
  keep("k8", { n: 8 });
  expect(recall("k1", schema)).toBeUndefined();
  expect(recall("k0", schema)).toEqual({ n: 0 });
  expect(recall("k8", schema)).toEqual({ n: 8 });
  expect(JSON.parse(data.get("paseo-swarm:last:order") ?? "[]")).toHaveLength(8);
});

test("an oversized reply drops the old copy instead of keeping a stale one", () => {
  // keep() limits the serialized text (MAX_CHARS in client/stash.ts), not one field:
  // pad to exactly the limit and to one char past it, so the boundary is the one tested.
  const fit = (chars: number) => ({ n: 1, pad: "x".repeat(chars - JSON.stringify({ n: 1, pad: "" }).length) });
  // The fit is the same string keep() measures, so assert the boundary keep() itself
  // enforces: exactly-at-limit keeps, one-over drops. (Asserting the JSON length here
  // would only re-check the helper against itself.)
  const atLimit = fit(256 * 1024);
  const overLimit = fit(256 * 1024 + 1);
  expect(JSON.stringify(atLimit).length).toBe(256 * 1024);
  expect(JSON.stringify(overLimit).length).toBe(256 * 1024 + 1);
  keep("big", atLimit);
  expect(recall("big", schema)).toEqual({ n: 1 });
  keep("big", { n: 1 });
  keep("big", overLimit);
  expect(recall("big", schema)).toBeUndefined();
  expect(JSON.parse(data.get("paseo-swarm:last:order") ?? "[]")).toEqual([]);
});

test("recall refuses an oversized planted value without parsing it", () => {
  // Another tab/version can plant a value past keep()'s MAX_CHARS cap directly
  // in storage; recall() must refuse it the same way keep() refuses to store
  // past the cap, instead of parsing an unbounded text on every cold open.
  const fit = (chars: number) => JSON.stringify({ n: 1, pad: "x".repeat(chars - JSON.stringify({ n: 1, pad: "" }).length) });
  data.set("paseo-swarm:last:planted", fit(256 * 1024));
  expect(recall("planted", schema)).toEqual({ n: 1 });
  data.set("paseo-swarm:last:planted", fit(256 * 1024 + 1));
  expect(recall("planted", schema)).toBeUndefined();
});

test("an oversized planted order list is refused unparsed and self-heals on keep", () => {
  // Another tab/version can plant a multi-megabyte ORDER_KEY directly in
  // storage. keep() parses the order and walks every entry into its dedup
  // Sets on every event, so an unbounded order taxed every keep; past the
  // cap it must read as absent (like a torn list), then self-heal: stored
  // replies are re-adopted as orphans and the fresh reply is kept.
  keep("kept1", { n: 42 });
  data.set("paseo-swarm:last:order", JSON.stringify(Array.from({ length: 50000 }, (_, i) => `k${i}${"x".repeat(200)}`)));
  expect(recall("kept1", schema)).toEqual({ n: 42 });
  keep("screen1", { n: 1 });
  expect(recall("screen1", schema)).toEqual({ n: 1 });
  expect(recall("kept1", schema)).toEqual({ n: 42 });
  const healed = JSON.parse(data.get("paseo-swarm:last:order") ?? "[]") as string[];
  expect(healed).toEqual(["kept1", "screen1"]);
});

test("a full quota leaves the previous copy and throws nothing", () => {
  keep("a", { n: 1 });
  full = true;
  expect(() => keep("a", { n: 2 })).not.toThrow();
  expect(recall("a", schema)).toEqual({ n: 1 });
});

test("a torn order list self-heals: the kept reply is still recalled and re-kept without duplication", () => {
  // Another tab or version left the order key corrupt; keep() must not lose the fresh reply.
  data.set("paseo-swarm:last:order", "{not json");
  keep("a", { n: 1 });
  expect(recall("a", schema)).toEqual({ n: 1 });
  keep("a", { n: 2 });
  expect(recall("a", schema)).toEqual({ n: 2 });
  expect(JSON.parse(data.get("paseo-swarm:last:order") ?? "[]")).toEqual(["a"]);
});

test("an exact repeat keep does not repair a deleted or overwritten value, but orphans wait for a different value", () => {
  // Fast path (lastKept* in client/stash.ts): a repeat of this tab's last successful write with
  // the key still most-recent returns after reading the order only, without re-reading the
  // stored value or enumerating orphans. A stored value another tab deleted or overwrote is
  // therefore not repaired by the repeat itself; only the next different keep, which takes
  // the full path, restores it (and likewise only then are orphans adopted).
  // (stash.ts documents this deferral as intentional: polls re-call keep() with the same reply
  // on every event, so re-reading storage on each repeat would pay the scan it exists to skip.)
  keep("a", { n: 1 });
  const intact = [...data.entries()];
  keep("a", { n: 1 });
  expect([...data.entries()]).toEqual(intact);
  data.delete("paseo-swarm:last:a");
  keep("a", { n: 1 });
  expect(recall("a", schema)).toBeUndefined();
  data.set("paseo-swarm:last:a", JSON.stringify({ n: 99 }));
  keep("a", { n: 1 });
  expect(recall("a", schema)).toEqual({ n: 99 });
  keep("a", { n: 2 });
  expect(recall("a", schema)).toEqual({ n: 2 });
  data.set("paseo-swarm:last:a", JSON.stringify({ n: 99 }));
  keep("a", { n: 2 });
  expect(recall("a", schema)).toEqual({ n: 99 });
});

test("orphans from another tab are adopted and evicted on the next distinct keep; an exact repeat after adoption is a no-op", () => {
  // Enumerable store (real localStorage shape): storedKeys adoption only runs on the full path.
  // The merge re-reads order but excludes already-evicted keys, so the stale "a" entry is
  // not re-appended after "b" and no phantom key lingers in order.
  const enumData = new Map<string, string>();
  const enumStore = {
    getItem: (k: string) => enumData.get(k) ?? null,
    setItem: (k: string, v: string) => void enumData.set(k, v),
    removeItem: (k: string) => void enumData.delete(k),
    get length() { return enumData.size; },
    key: (i: number) => [...enumData.keys()][i] ?? null,
  };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: enumStore });
  // Keep "a" first so the next keep("a") is an exact repeat taking the fast path; only
  // then plant nine orphans (another tab's lost order update). The repeat must leave
  // them alone; the next distinct keep adopts them.
  keep("a", { n: 1 });
  for (let i = 0; i < 9; i++) enumData.set(`paseo-swarm:last:orphan${i}`, JSON.stringify({ n: i }));
  keep("a", { n: 1 }); // repeat path: orphans neither adopted nor evicted yet
  expect([...enumData.keys()].filter((k) => k.includes("orphan"))).toHaveLength(9);
  keep("b", { n: 2 }); // full path adopts orphans, merges the stale order, evicts past the cap
  // Adoption puts orphan0..orphan8 after "a" in order; with "b" appended that is 11 keys,
  // so the cap evicts the three oldest ("a", orphan0, orphan1). The merge re-reads order
  // but excludes evicted keys, so "a" is not re-appended as a phantom: order and stored
  // values both hold the 8 most recent (orphan2..orphan8, b).
  const order = JSON.parse(enumData.get("paseo-swarm:last:order") ?? "[]") as string[];
  expect(order).toEqual(["orphan2", "orphan3", "orphan4", "orphan5", "orphan6", "orphan7", "orphan8", "b"]);
  expect(order).toHaveLength(8);
  expect([...enumData.keys()].filter((k) => k.startsWith("paseo-swarm:last:") && k !== "paseo-swarm:last:order")).toHaveLength(8);
  expect(enumData.has("paseo-swarm:last:a")).toBe(false);
  expect(recall("b", schema)).toEqual({ n: 2 });
  expect(recall("a", schema)).toBeUndefined();
});

test("the reserved order key is neither kept nor recalled as a reply", () => {
  // "order" names the eviction list itself (paseo-swarm:last:order): keeping
  // a reply under it would overwrite the order with reply JSON and recall
  // would hand the order list to a screen as data.
  keep("order", { n: 42 });
  expect(recall("order", schema)).toBeUndefined();
  keep("a", { n: 1 });
  expect(recall("a", schema)).toEqual({ n: 1 });
  expect(JSON.parse(data.get("paseo-swarm:last:order") ?? "[]")).toEqual(["a"]);
  expect(data.get("paseo-swarm:last:a")).toBe(JSON.stringify({ n: 1 }));
});

test("without localStorage (native apps) nothing is kept or recalled", () => {
  Reflect.deleteProperty(globalThis, "localStorage");
  expect(() => keep("a", { n: 1 })).not.toThrow();
  expect(recall("a", schema)).toBeUndefined();
});

test("an orphan key another tab left (in storage, not in order) is adopted and evicted past the cap", () => {
  // Production enumeration path: storedKeys() finds "orphan" even though the
  // order list never named it. keep() must adopt it into order, then evict
  // the oldest past MAX_KEPT=8 — with the old fake (no length/key) orphan
  // stayed forever and this leaked-quota bug passed silently.
  keep("a", { n: 1 });
  data.set("paseo-swarm:last:orphan", JSON.stringify({ n: 99 }));
  for (let i = 0; i < 8; i++) keep(`k${i}`, { n: i });
  expect(recall("orphan", schema)).toBeUndefined();
  expect(data.has("paseo-swarm:last:orphan")).toBe(false);
  expect(JSON.parse(data.get("paseo-swarm:last:order") ?? "[]")).toHaveLength(8);
});

test("a keep reentered from a toJSON hook during serialization queues behind the outer keep, in arrival order", () => {
  // Serialization runs before any store write, so the reentrancy guard must
  // already be armed there: an inner keep completing first was overwritten
  // by the outer keep's already-captured text (same key) or landed before
  // the outer key in order (different key). Queued and replayed after the
  // outer keep, the inner keep is the later write in both cases.
  let innerDone = false;
  const outer = {
    toJSON() {
      if (!innerDone) {
        innerDone = true;
        keep("inner", { n: 111 });
      }
      return { n: 1 };
    },
  };
  keep("outer", outer);
  expect(recall("outer", schema)).toEqual({ n: 1 });
  expect(recall("inner", schema)).toEqual({ n: 111 });
  expect(JSON.parse(data.get("paseo-swarm:last:order") ?? "[]")).toEqual(["outer", "inner"]);
});

test("a keep reentered from a toJSON hook to the same key is not overwritten by the outer keep's stale text", () => {
  let innerDone = false;
  const outer = {
    toJSON() {
      if (!innerDone) {
        innerDone = true;
        keep("k", { n: 222 });
      }
      return { n: 1 };
    },
  };
  keep("k", outer);
  // The inner keep arrived after the outer's serialization began, so it is
  // the newer write and must be what recall returns.
  expect(recall("k", schema)).toEqual({ n: 222 });
});

test("a keep reentered from a store read queues behind the outer keep instead of interleaving its order merge", () => {
  // A store whose getItem synchronously calls back into keep() (a storage-event
  // shim) fired on the outer keep's first order read: the inner keep must not
  // complete mid-merge and be overwritten out of the outer snapshot.
  const hookData = new Map<string, string>();
  let fired = false;
  const hookStore = {
    get length() { return hookData.size; },
    key: (i: number) => [...hookData.keys()][i] ?? null,
    getItem: (k: string) => {
      if (!fired && k === "paseo-swarm:last:order") {
        fired = true;
        keep("inner3", { n: 333 });
      }
      return hookData.get(k) ?? null;
    },
    setItem: (k: string, v: string) => void hookData.set(k, v),
    removeItem: (k: string) => void hookData.delete(k),
  };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: hookStore });
  keep("outer3", { n: 3 });
  expect(recall("outer3", schema)).toEqual({ n: 3 });
  expect(recall("inner3", schema)).toEqual({ n: 333 });
  expect(JSON.parse(hookData.get("paseo-swarm:last:order") ?? "[]")).toEqual(["outer3", "inner3"]);
});

// SIMD-review lane equivalence (auto-fix, test-only): hasNonFiniteNumber's
// boxed-primitive and toJSON lanes (client/stash.ts) follow stringify's own
// shaping: a toJSON hook replaces a node once and boxed primitives unwrap via
// valueOf, so a non-finite a hook or a Number wrapper mints is seen by the
// walk exactly as stringify's traversal mangled it to null, while boxed
// finite values and string results keep byte-for-byte. Dropping the unwrap
// (or the toJSON call) walks a Number object's (empty) own keys, finds no
// number, and stores the mangled null a nullable schema reads back as a
// genuine null the reply never held.
test("stash finiteness walk sees boxed and toJSON-minted non-finite numbers, keeps boxed finite", () => {
  let checked = 0;
  const refused = (key: string, value: unknown) => {
    checked++;
    keep(key, value);
    expect(data.has(`paseo-swarm:last:${key}`), key).toBe(false);
  };
  const keptText = (key: string, value: unknown, text: string) => {
    checked++;
    keep(key, value);
    expect(data.get(`paseo-swarm:last:${key}`), key).toBe(text);
  };
  refused("boxed-nan", { n: new Number(Number.NaN) });
  refused("boxed-inf", { n: new Number(Number.POSITIVE_INFINITY) });
  refused("boxed-neginf-arr", [new Number(Number.NEGATIVE_INFINITY)]);
  refused("boxed-nested", { inner: [{ x: new Number(Number.NaN) }] });
  refused("hook-boxed-nan", { toJSON: () => ({ n: new Number(Number.NaN) }) });
  refused("hook-plain-nan", { n: 1, toJSON: () => ({ n: Number.NaN }) });
  keptText("boxed-finite", { n: new Number(5) }, '{"n":5}');
  keptText("boxed-finite-arr", [new Number(5), new String("x")], '[5,"x"]');
  keptText("hook-boxed-finite", { toJSON: () => ({ n: new Number(5) }) }, '{"n":5}');
  keptText("hook-date", { d: new Date("2026-01-01T00:00:00.000Z") }, '{"d":"2026-01-01T00:00:00.000Z"}');
  keptText("boxed-string-null", { s: new String("null") }, '{"s":"null"}');
  expect(recall("boxed-finite", schema)).toEqual({ n: 5 });
  expect(checked).toBe(11);
});

// Sampled GIF frames (>150 posts) must draw the scalar per-prefix phases at every
// stop, not only at the stops a masked node-area compare samples. renderSwarmGif
// advances one incremental applyPost state across sampled stops; a stop that
// applied one post too few (or settled a phase early) draws a wrong border while
// the <=150-post byte hashes and frame counts still pass. This fixture drives
// repeated @all streaks from alternating senders (the two-stamp phaseNow path
// plus per-post [done] verdicts) past the 150 cap and checks every drawn node's
// border pixel against calls()/DONE on that frame's prefix.
test("renderSwarmGif sampled frames draw scalar stop-prefix borders past the frame cap", async () => {
  const { renderSwarmGif } = await import("../server/gif");
  const { calls, DONE } = await import("../shared/replay");
  const { appearanceOrder } = await import("./refs");
  type P = { seq: number; from: string; to: string[]; all: boolean; via: string[]; text: string; time: string; brief: boolean; channel: string };
  const mem = (name: string, support = false) => ({
    name, role: "", model: "m", state: "working" as const, last: "", agentId: null, support,
    alert: null, provider: "p", native: false, needsYou: false, activity: "", unread: null, channels: null,
  });
  const refPhase = (name: string, prefix: P[]): string | null => {
    let own = -1;
    let called = -1;
    prefix.forEach((p, i) => {
      if (p.from === name) own = i;
      if (calls(p, name)) called = i;
    });
    if (own < 0 && called < 0) return null;
    return called > own ? "working" : DONE.test(prefix[own]?.text ?? "") ? "done" : "waiting";
  };
  const parseFrames = (gif: Uint8Array): Uint8Array[] => {
    let o = 6;
    const packed = gif[o + 4]!;
    o += 7;
    if (packed & 0x80) o += 3 * (1 << ((packed & 7) + 1));
    const frames: Uint8Array[] = [];
    const subs = (): Uint8Array[] => {
      const chunks: Uint8Array[] = [];
      for (;;) {
        const n = gif[o++]!;
        if (!n) break;
        chunks.push(gif.subarray(o, o + n));
        o += n;
      }
      return chunks;
    };
    const exts = () => {
      while (gif[o] === 0x21) {
        const label = gif[o + 1]!;
        o += 2;
        if (label === 0xff) {
          const n = gif[o++]!;
          o += n;
        }
        subs();
      }
    };
    exts();
    while (gif[o] === 0x2c) {
      o++;
      const iw = gif[o + 4]! | (gif[o + 5]! << 8);
      const ih = gif[o + 6]! | (gif[o + 7]! << 8);
      const ipacked = gif[o + 8]!;
      o += 9;
      if (ipacked & 0x80) o += 3 * (1 << ((ipacked & 7) + 1));
      const min = gif[o++]!;
      const chunks = subs();
      const data = new Uint8Array(chunks.reduce((a, c) => a + c.length, 0));
      let p = 0;
      for (const c of chunks) {
        data.set(c, p);
        p += c.length;
      }
      let acc = 0;
      let bits = 0;
      let bp = 0;
      const read = (size: number): number => {
        while (bits < size) {
          if (bp >= data.length) throw new Error("LZW overrun");
          acc |= data[bp++]! << bits;
          bits += 8;
        }
        const v = acc & ((1 << size) - 1);
        acc >>>= size;
        bits -= size;
        return v;
      };
      const clear = 1 << min;
      const eoi = clear + 1;
      let dict: number[][] = [];
      let size = min + 1;
      let prev: number[] | null = null;
      const px = new Uint8Array(iw * ih);
      let np = 0;
      const reset = () => {
        dict = Array.from({ length: clear }, (_, i) => [i]);
        dict[clear] = [];
        dict[eoi] = [];
        size = min + 1;
      };
      reset();
      for (;;) {
        const code = read(size);
        if (code === clear) {
          reset();
          prev = null;
          continue;
        }
        if (code === eoi) break;
        let entry: number[];
        if (code < dict.length && dict[code]?.length) entry = dict[code]!;
        else if (code === dict.length && prev) entry = [...prev, prev[0]!];
        else throw new Error("bad LZW code");
        for (const b of entry) px[np++] = b;
        if (prev) dict.push([...prev, entry[0]!]);
        prev = entry;
        if (dict.length === (1 << size) && size < 12) size++;
      }
      expect(np).toBe(iw * ih);
      frames.push(px);
      exts();
    }
    return frames;
  };
  const TOP = 40;
  const NODE_H = 18;
  const ROW_GAP = 56;
  const COLS = 5;
  const WIDTH = 720;
  const NODE_W = 130;
  const streak: [string, boolean, string][] = [
    ["lead", true, ""],
    ["w1", false, "[done] q"],
    ["lead", true, ""],
    ["lead", true, ""],
    ["w1", true, ""],
    ["w2", false, ""],
    ["lead", false, "hi"],
    ["w2", true, ""],
    ["w2", true, ""],
    ["ghost", true, ""],
    ["sup", true, "[done] s"],
    ["w1", false, "hi"],
    ["lead", false, ""],
  ];
  const posts: P[] = Array.from({ length: 210 }, (_, i) => {
    const [from, all, text] = streak[i % streak.length]!;
    return { seq: i + 1, from, to: i % 3 === 0 ? ["w2"] : [], via: [], all, text, time: "", brief: false, channel: "" };
  });
  posts[0] = { ...posts[0]!, from: "lead", to: ["w1", "w2"], via: [], all: false };
  const members = [mem("lead"), mem("w1"), mem("w2"), mem("sup", true)];
  const memberNames = new Set(members.map((m) => m.name));
  const swarm = { id: "x", source: "paseo" as const, title: "demo", coordinator: "lead", members, posts, controls: [], overview: null, plan: null, narratorPage: null, canSend: true, workspace: "" };
  const drawn = appearanceOrder("lead", posts).filter((n) => n !== "sup");
  expect(drawn).toEqual(["lead", "w1", "w2", "ghost"]);
  const frames = parseFrames(renderSwarmGif(swarm as never));
  expect(frames.length).toBe(150);
  const stops = Array.from({ length: 150 }, (_, i) => Math.round(((i + 1) * 210) / 150));
  expect(stops.at(-1)).toBe(210);
  const pos = new Map(
    drawn.map((n, i) => {
      if (i === 0) return [n, { x: WIDTH / 2, y: TOP + NODE_H }] as const;
      const k = i - 1;
      const col = k % COLS;
      const cell = WIDTH / COLS;
      return [n, { x: cell * col + cell / 2, y: TOP + NODE_H + ROW_GAP * (Math.floor(k / COLS) + 1) + (col % 2) * (ROW_GAP / 4) }] as const;
    }),
  );
  let borders = 0;
  let working = 0;
  let waiting = 0;
  for (let f = 0; f < frames.length; f++) {
    const prefix = posts.slice(0, stops[f]!);
    for (const n of drawn) {
      const at = pos.get(n)!;
      const border = frames[f]![(at.y - NODE_H / 2) * WIDTH + (at.x - NODE_W / 2)]!;
      const ph = memberNames.has(n) ? refPhase(n, prefix) : null;
      if (ph === "working") working++;
      if (ph === "waiting") waiting++;
      const want = ph === "working" ? 3 : ph === "waiting" ? 4 : 1;
      borders++;
      expect(border, `frame ${f} stop ${stops[f]} node ${n} ph=${ph}`).toBe(want);
    }
  }
  expect(borders).toBe(600);
  expect(working).toBeGreaterThan(100);
  expect(waiting).toBeGreaterThan(50);
  // A name first reached only through `via` draws no node (appearanceOrder skips
  // via, as in graph.tsx): the border loop above enumerates drawn names from
  // appearanceOrder itself, so it cannot see a via-only name wrongly added or
  // dropped. Pin the exclusion with a literal height: six drawn names
  // (lead + w1..w5) fit one row band; a seventh (via-only "vg") would add a row.
  // Height comes from the decoded frame size, not from appearanceOrder.
  const viaPosts: P[] = [
    { seq: 1, from: "lead", to: ["w1", "w2", "w3", "w4", "w5"], via: ["vg"], all: false, text: "hi", time: "", brief: false, channel: "" },
  ];
  const viaSwarm = { ...swarm, members: [mem("lead"), mem("w1"), mem("w2"), mem("w3"), mem("w4"), mem("w5"), mem("vg")], posts: viaPosts };
  const viaFrames = parseFrames(renderSwarmGif(viaSwarm as never));
  expect(viaFrames.length).toBe(1);
  expect(viaFrames[0]!.length / WIDTH).toBe(TOP + ROW_GAP * 2 + NODE_H);
}, 30_000);

// lzw on long solid runs pins the run-skipping encoder byte-for-byte against a
// scalar reference (the run path must agree on every run length, including
// runs that fill the dictionary and force the clear-code reset mid-run).
test("lzw solid runs match a scalar reference byte-for-byte", async () => {
  const { lzw } = await import("../server/gif");
  // Scalar reference: the plain miss/hit loop, no run handling.
  const reference = (data: Uint8Array, minSize = 3): Uint8Array => {
    const clear = 1 << minSize, eoi = clear + 1;
    let dict = new Map<string, number>();
    let next = eoi + 1, size = minSize + 1, clearFlag = false, acc = 0, bits = 0;
    const out: number[] = [];
    const emit = (code: number) => {
      acc |= code << bits; bits += size;
      while (bits >= 8) { out.push(acc & 0xff); acc >>>= 8; bits -= 8; }
      if (clearFlag) { size = minSize + 1; clearFlag = false; } else if (next > (1 << size) - 1 && size < 12) size++;
    };
    emit(clear);
    if (data.length === 0) { emit(eoi); if (bits > 0) out.push(acc & 0xff); return Uint8Array.from(out); }
    let prefix = data[0]!;
    for (let i = 1; i < data.length; i++) {
      const k = data[i]!;
      const key = `${prefix},${k}`;
      const hit = dict.get(key);
      if (hit !== undefined) { prefix = hit; continue; }
      emit(prefix);
      if (next < 4096) dict.set(key, next++);
      else { next = eoi + 1; clearFlag = true; dict = new Map(); emit(clear); }
      prefix = k;
    }
    emit(prefix); emit(eoi);
    if (bits > 0) out.push(acc & 0xff);
    return Uint8Array.from(out);
  };
  for (const len of [1, 2, 3, 7, 100, 5000, 60000]) {
    for (const byte of [0, 3, 7]) {
      const data = new Uint8Array(len).fill(byte);
      expect([...lzw(data)], `solid ${byte}x${len}`).toEqual([...reference(data)]);
    }
  }
  // Runs interleaved with changes and a long trailing run.
  const mixed = new Uint8Array(9000);
  mixed.fill(5, 0, 3000); mixed.fill(1, 3000, 3001); mixed.fill(7, 3001, 8000); mixed.fill(2, 8000);
  expect([...lzw(mixed)]).toEqual([...reference(mixed)]);
});

// lzw's module-level DICT/STAMP safety rests on run-to-completion: a genuine
// Uint8Array's index reads run no caller code. A plain object cast through
// `as never` reads length/indices through getters that can reenter lzw or
// shrink length mid-loop (proven: length 6-then-3 encoded 3 bytes at length
// 6, silently). Refuse non-Uint8Array data before any such read.
test("lzw refuses non-Uint8Array data instead of reading caller getters mid-encode", async () => {
  const { lzw } = await import("../server/gif");
  expect(() => lzw({ length: 4, 0: 1, 1: 2, 2: 3, 3: 4 } as never)).toThrow(TypeError);
  expect(() => lzw(null as never)).toThrow(TypeError);
  let fired = false;
  const evil: Record<string, unknown> = { 0: 1, 1: 2, 2: 3, 3: 4, 4: 5, 5: 6 };
  Object.defineProperty(evil, "length", { configurable: true, get: () => { fired = true; return 6; } });
  expect(() => lzw(evil as never)).toThrow(TypeError);
  expect(fired).toBe(false); // refused before the first caller-code read
  // Genuine typed arrays (incl. subarray) still encode identically.
  expect([...lzw(new Uint8Array([1, 2, 3, 4]))]).toEqual([24, 50, 148]);
  // A Uint8Array subclass passes `instanceof` but can shadow `length` on its
  // prototype with a getter that reenters lzw (bumping the shared epoch under
  // the outer call) or shrinks mid-loop: refuse it before any such read.
  class Evil extends Uint8Array {}
  let subFired = false;
  Object.defineProperty(Evil.prototype, "length", {
    configurable: true,
    get() {
      subFired = true;
      return 6;
    },
  });
  expect(() => lzw(new Evil([1, 2, 3, 1, 2, 3]))).toThrow(TypeError);
  expect(subFired).toBe(false);
  expect([...lzw(new Uint8Array([1, 2, 3, 1, 2, 3]).subarray(0, 6))]).toEqual([...lzw(new Uint8Array([1, 2, 3, 1, 2, 3]))]);
  // A Proxy over a genuine array passes both `instanceof` and the exact-prototype
  // check (the prototype read answers through the target), yet its traps run
  // caller code on every read: a `length` trap shrinking on the second read used
  // to truncate the stream silently mid-loop, and an index trap serving invented
  // bytes encoded bytes the backing store never held. `ArrayBuffer.isView` is
  // false for any Proxy (no typed-array slots) and fires no trap, so it is the
  // discriminator: refuse before the first trap runs.
  const backing = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 0]);
  let trapFired = false;
  let lengthReads = 0;
  const prox = new Proxy(backing, {
    get(t, p) {
      trapFired = true;
      if (p === "length" && ++lengthReads === 2) return 2; // shrink under the consuming loop
      return Reflect.get(t, p, t);
    },
  });
  expect(prox instanceof Uint8Array).toBe(true); // the old guard's blind spot, pinned
  trapFired = false;
  expect(() => lzw(prox as never)).toThrow(TypeError);
  expect(trapFired).toBe(false); // refused before any trap ran
  const lying = new Proxy(backing, {
    get(t, p) {
      trapFired = true;
      if (typeof p === "string" && /^[0-9]+$/.test(p) && Number(p) > 2) return 7;
      return Reflect.get(t, p, t);
    },
  });
  trapFired = false;
  expect(() => lzw(lying as never)).toThrow(TypeError);
  expect(trapFired).toBe(false);
});

// Numeric lane: stepDelay with a subnormal speed over a real gap overflows
// the gap to Infinity, a huge real gap, so MAX_STEP_MS (10000), not MIN.
// -0 speed reads as non-positive and steps at MIN (its 2-slot cache keys -0
// and 0 alike, both non-positive). Pins the overflow branch of the clamp.
test("stepDelay subnormal-speed overflow clamps to max, not min", async () => {
  const { stepDelay } = await import("../shared/replay");
  expect(stepDelay("2026-01-01T00:00:00Z", "2026-01-01T00:00:04Z", 1e-320)).toBe(10_000);
  expect(stepDelay("2026-01-01T00:00:00Z", "2026-01-01T00:00:04Z", 5e-324)).toBe(10_000);
  expect(stepDelay("2026-01-01T00:00:00Z", "2026-01-01T00:00:04Z", Number.MIN_VALUE)).toBe(10_000);
  expect(stepDelay("2026-01-01T00:00:00Z", "2026-01-01T00:00:04Z", -0)).toBe(50);
});

// SIMD-review lane equivalence (auto-fix, test-only): renderSwarmGif's lazy
// drawn-name scan is the incremental form of appearanceOrder().filter(!support)
// .slice(0, 171) (its comment's former form) and GIF bytes are the exact
// contract (hash pins above). The support-counted-cap pin covers a support
// name reached via `to`; these lanes pin the scan's other arms: a support
// coordinator (seeded in `seen`, excluded from `names` by the support guard,
// so the centre slot goes to the next name), a support sender whose `to`
// names still draw without consuming a drawn slot, and a via-only name
// (never drawn, never consuming a slot — GIF identical to the board without
// it). Height reads the header u16, hashes pin layout order.
test("renderSwarmGif drawn-name scan: support coordinator, support sender, via-only name", async () => {
  const { renderSwarmGif } = await import("../server/gif");
  const { createHash } = await import("node:crypto");
  type P = { seq: number; from: string; to: string[]; all: boolean; via: string[]; text: string; time: string; brief: boolean; channel: string };
  const mem = (name: string, support = false) => ({
    name, role: "", model: "m", state: "working" as const, last: "", agentId: null, support,
    alert: null, provider: "p", native: false, needsYou: false, activity: "", unread: null, channels: null,
  });
  const post = (seq: number, from: string, to: string[], via: string[] = []): P => ({
    seq, from, to, via, all: false, text: "x", time: "", brief: false, channel: "",
  });
  const hash = (g: Uint8Array) => createHash("sha256").update(g).digest("hex");
  const height = (g: Uint8Array) => g[8]! | (g[9]! << 8);
  const swarm = (o: Record<string, unknown>) => ({
    id: "x", source: "paseo" as const, title: "t", workspace: "", controls: [], overview: null, plan: null,
    narratorPage: null, canSend: true, ...o,
  });
  const supCoord = renderSwarmGif(swarm({
    coordinator: "sup", members: [mem("sup", true), mem("lead"), mem("w1")],
    posts: [post(1, "sup", ["lead"]), post(2, "lead", ["w1"])],
  }) as never);
  expect(height(supCoord)).toBe(170);
  expect(hash(supCoord)).toBe("78cb019a48cfaf3797b4734e3217571a56f4c5257f373dcdb888434ca7141b57");
  const supSender = renderSwarmGif(swarm({
    coordinator: "lead", members: [mem("lead"), mem("sup", true), mem("w1"), mem("w2")],
    posts: [post(1, "sup", ["w1", "w2"]), post(2, "lead", ["w2"])],
  }) as never);
  expect(hash(supSender)).toBe("565bca7474ef75b6dc5308c5c004e1e517f4b73a6c6fe547ae50065d1e60766c");
  const leadSender = renderSwarmGif(swarm({
    coordinator: "lead", members: [mem("lead"), mem("sup", true), mem("w1"), mem("w2")],
    posts: [post(1, "lead", ["w1", "w2"]), post(2, "lead", ["w2"])],
  }) as never);
  expect(hash(supSender)).not.toBe(hash(leadSender));
  const viaBoard = renderSwarmGif(swarm({
    coordinator: "lead", members: [mem("lead"), mem("w1"), mem("vg")],
    posts: [post(1, "lead", ["w1"], ["vg"])],
  }) as never);
  const noVia = renderSwarmGif(swarm({
    coordinator: "lead", members: [mem("lead"), mem("w1")],
    posts: [post(1, "lead", ["w1"])],
  }) as never);
  expect(height(viaBoard)).toBe(height(noVia));
  expect([...viaBoard]).toEqual([...noVia]);
});

// SIMD-review lane equivalence (auto-fix, test-only): Canvas.text's span lane
// (GLYPH_SPANS fills) and Canvas.line's integer-endpoint lane are exact-byte
// lanes of renderSwarmGif; the hash boards above use a handful of glyphs
// ("demo", w1, lead) and centre-to-row edges. A title carrying every glyph
// character exercises every span table entry, uppercase folds through the
// per-Canvas lowercase memo to the identical bytes, and a full edge web
// (lead<->each, chain) steps shallow and steep integer lines in both slope
// signs through the integer lane. Hashes pin the pixels exactly: a drifted
// span extent or a rounding slip in the integer lane changes bytes here
// while the boards above still pass.
test("renderSwarmGif glyph spans and integer edge lanes are byte-exact", async () => {
  const { renderSwarmGif } = await import("../server/gif");
  const { createHash } = await import("node:crypto");
  type P = { seq: number; from: string; to: string[]; all: boolean; via: string[]; text: string; time: string; brief: boolean; channel: string };
  const mem = (name: string) => ({
    name, role: "", model: "m", state: "working" as const, last: "", agentId: null, support: false,
    alert: null, provider: "p", native: false, needsYou: false, activity: "", unread: null, channels: null,
  });
  const post = (seq: number, from: string, to: string[]): P => ({
    seq, from, to, via: [], all: false, text: "x", time: "", brief: false, channel: "",
  });
  const hash = (g: Uint8Array) => createHash("sha256").update(g).digest("hex");
  const swarm = (o: Record<string, unknown>) => ({
    id: "x", source: "paseo" as const, workspace: "", coordinator: "lead",
    members: [mem("lead"), mem("w1")], controls: [], overview: null, plan: null,
    narratorPage: null, canSend: true, ...o,
  });
  const glyphTitle = "abcdefghijklmnopqrstuvwxyz0123456789-/#.";
  const lower = renderSwarmGif(swarm({ title: glyphTitle, posts: [post(1, "lead", ["w1"])] }) as never);
  expect(hash(lower)).toBe("df833ee673692837454663ece18e932f27c9769e0346ae62ea645c656f23996b");
  const upper = renderSwarmGif(swarm({ title: glyphTitle.toUpperCase(), posts: [post(1, "lead", ["w1"])] }) as never);
  expect([...upper]).toEqual([...lower]);
  const names = ["lead", "w1", "w2", "w3", "w4", "w5", "w6", "w7"];
  const posts: P[] = [post(1, "lead", names.slice(1))];
  names.slice(1).forEach((n, i) => posts.push(post(i + 2, n, ["lead"])));
  names.slice(1).forEach((n, i) => {
    const nx = names[i + 2];
    if (nx) posts.push(post(10 + i, n, [nx]));
  });
  const web = renderSwarmGif(swarm({ title: "demo", members: names.map((n) => mem(n)), posts }) as never);
  expect(hash(web)).toBe("d96aed57fb010e438741476d58addb8a8066e71eaa02ec4e2963270ff250f267");
});

// lint-tree's walk-to-read net: identity (dev/ino) and size checks alone let a
// same-size in-place edit between the walk and the read through as the walked
// file's bytes (proven: '{"a": 1}' rewritten to '{"a": 9}' mid-run exited 0 as
// "all parse" over bytes the walk never typed). The read re-verifies the walked
// mtime/ctime stamps, so the edit refuses by name instead. Driven through a
// scratch-tree subprocess like tests/preload.test.ts's lint cases: the first
// parse callback performs the edit, standing in for a concurrent writer.
test("lint-tree refuses a same-size in-place edit between the walk and the read", async () => {
  const { mkdirSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { scratchRoot } = await import("./scratch");
  const root = join(import.meta.dir, "..");
  const dir = scratchRoot("lint-tree-race-");
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    mkdirSync(join(dir, "sub"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    // lint-tree pin-checks Bun against .tool-versions like the gate does.
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "scripts", "lint-tree.ts"), readFileSync(join(root, "scripts", "lint-tree.ts"), "utf8"));
    writeFileSync(join(dir, "scripts", "driver.ts"), `
import { writeFileSync } from "node:fs";
import { lintTree } from "./lint-tree";
let calls = 0;
lintTree({
  label: "lint:json", kind: "JSON", noneHint: "(x)",
  isTarget: (n) => n.endsWith(".json"),
  parse: () => {
    calls++;
    // First parse: a concurrent writer rewrites the not-yet-read sibling in
    // place, same size, different (still valid) bytes.
    if (calls === 1) writeFileSync("sub/b.json", '{\\"a\\": 9}\\n');
    return null;
  },
});
`);
    const run = async () => {
      const proc = Bun.spawn(["bun", "scripts/driver.ts"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code, out, err };
    };
    writeFileSync(join(dir, "sub", "a.json"), '{"a": 1}\n');
    writeFileSync(join(dir, "sub", "b.json"), '{"a": 1}\n');
    const raced = await run();
    expect(raced.code).toBe(1);
    expect(raced.err).toContain("sub/b.json changed since the walk");
    // Untouched tree still decides clean: the stamp check refuses edits, not reads.
    writeFileSync(join(dir, "sub", "b.json"), '{"a": 1}\n');
    writeFileSync(join(dir, "scripts", "driver.ts"), `
import { lintTree } from "./lint-tree";
lintTree({
  label: "lint:json", kind: "JSON", noneHint: "(x)",
  isTarget: (n) => n.endsWith(".json"),
  parse: () => null,
});
`);
    const clean = await run();
    expect(clean.code).toBe(0);
    expect(clean.out).toContain("all parse");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Benchmark-verdict lane (auto-fix): the reentrant keep queue's 64-cap is
// drop-oldest (client/stash.ts): a 70-keep volley from one hook keeps the
// newest 64 queued keeps, so replay + the MAX_KEPT=8 eviction retain only
// k62..k69. Refusing the newest arrival instead kept v0..v63 and discarded
// v64..v69 (the exact keeps a full replay would retain), yet the small
// arrival-order test above (2 queued keeps) still passed. Count verdict
// only: which keys recall, never wall time.
test("stash reentrant queue cap drops oldest, keeping the newest volley tail", () => {
  let fired = false;
  const outer = {
    toJSON() {
      if (!fired) {
        fired = true;
        for (let i = 0; i < 70; i++) keep(`k${i}`, { n: i });
      }
      return { n: 999 };
    },
  };
  keep("outer", outer);
  expect(recall("k62", schema)).toEqual({ n: 62 });
  expect(recall("k69", schema)).toEqual({ n: 69 });
  expect(recall("k61", schema)).toBeUndefined();
  expect(recall("k0", schema)).toBeUndefined();
  expect(recall("outer", schema)).toBeUndefined();
  expect(JSON.parse(data.get("paseo-swarm:last:order") ?? "[]")).toEqual([
    "k62", "k63", "k64", "k65", "k66", "k67", "k68", "k69",
  ]);
});

// SIMD-review lane equivalence (auto-fix, test-only): the reentrant keep
// queue's two bounds (client/stash.ts). A keep raised while the drain is
// replaying (keepDepth === 2, a successor) is refused so a hook reentering
// on every replay write cannot spin the drain forever; a volley past the
// 64-entry cap drops the OLDEST queued keep, never the newest, so replay in
// arrival order retains exactly the keeps a full replay would keep past
// MAX_KEPT. Unpinned, both faults pass every single-reentry test above: a
// replaying-successor loop never returns from keep(), and a refuse-newest
// cap keeps v0..v63 and discards the newest values.
test("stash queue: successor keeps are refused during replay and the 64-cap drops oldest, not newest", () => {
  let outerDone = false;
  let firstDone = false;
  const first = {
    toJSON() {
      if (!firstDone) {
        firstDone = true;
        keep("second", { n: 2 });
      }
      return { n: 1 };
    },
  };
  const outer = {
    toJSON() {
      if (!outerDone) {
        outerDone = true;
        keep("first", first);
      }
      return { n: 0 };
    },
  };
  keep("outer-q", outer);
  expect(recall("outer-q", schema)).toEqual({ n: 0 });
  expect(recall("first", schema)).toEqual({ n: 1 });
  expect(data.has("paseo-swarm:last:second")).toBe(false);
  keep("second", { n: 2 });
  expect(recall("second", schema)).toEqual({ n: 2 });
  let volleyDone = false;
  const volley = {
    toJSON() {
      if (!volleyDone) {
        volleyDone = true;
        for (let i = 0; i < 70; i++) keep(`v${i}`, { n: i });
      }
      return { n: -1 };
    },
  };
  keep("volley-outer", volley);
  expect(data.has("paseo-swarm:last:v0")).toBe(false);
  expect(data.has("paseo-swarm:last:v5")).toBe(false);
  expect(recall("v6", schema)).toBeUndefined();
  expect(recall("v62", schema)).toEqual({ n: 62 });
  expect(recall("v69", schema)).toEqual({ n: 69 });
  const order = JSON.parse(data.get("paseo-swarm:last:order") ?? "[]") as string[];
  expect(order).toHaveLength(8);
  expect(order.at(-1)).toBe("v69");
  expect(order).not.toContain("v0");
});
