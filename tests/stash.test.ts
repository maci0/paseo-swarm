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
  expect(JSON.stringify(fit(256 * 1024)).length).toBe(256 * 1024);
  expect(JSON.stringify(fit(256 * 1024 + 1)).length).toBe(256 * 1024 + 1);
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
