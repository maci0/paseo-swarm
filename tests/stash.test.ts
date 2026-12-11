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
  expect(JSON.stringify(fit(256 * 1024)).length).toBe(256 * 1024);
  keep("big", fit(256 * 1024));
  expect(recall("big", schema)).toEqual({ n: 1 });
  keep("big", { n: 1 });
  keep("big", fit(256 * 1024 + 1));
  expect(recall("big", schema)).toBeUndefined();
  expect(JSON.parse(data.get("paseo-swarm:last:order") ?? "[]")).toEqual([]);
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
