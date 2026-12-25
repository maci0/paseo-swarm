// The last reply per screen, kept in the browser's localStorage so a cold open draws before the first RPC
// reply. Without localStorage (React Native) nothing is kept.
// Best effort: nothing here throws into the calling effect, and each kind of failure is logged once.
import type { ZodType } from "zod";

const PREFIX = "paseo-swarm:last:";
const ORDER_KEY = `${PREFIX}order`;
/** Larger replies are not kept: parsing them back would cost more than the wait they save. */
const MAX_CHARS = 256 * 1024;
/** Most recently kept screens; the host app shares the origin's storage quota. */
const MAX_KEPT = 8;
/** A longer order list is not ours (it holds MAX_KEPT keys) and reads as absent. */
const MAX_ORDER_CHARS = 64 * 1024;
const NO_STORE = "no localStorage available; replies are not kept across cold opens";

interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  /** Enumeration, where the store offers it (real localStorage does; minimal fakes need not). */
  readonly length?: number;
  key?(index: number): string | null;
}

/** Keys actually stored under the prefix, besides the order key; empty where the store cannot enumerate. */
function storedKeys(s: KeyValueStore): string[] {
  // Even reading `length` throws where the browser blocks storage.
  let len: number;
  try {
    len = s.length as number;
  } catch {
    warnOnce("enumerate", "store enumeration failed (blocked store); orphan keys are not adopted or evicted on this keep");
    return [];
  }
  if (typeof len !== "number" || typeof s.key !== "function") {
    warnOnce("enumerate", "store has no enumerable key()/length surface; orphan keys are not adopted or evicted on this keep");
    return [];
  }
  if (!Number.isFinite(len)) {
    warnOnce("enumerate", "store length is non-finite; orphan keys are not adopted or evicted on this keep");
    return [];
  }
  // Bounds the scan if the store lies about its length.
  const scan = Math.min(Math.max(0, Math.floor(len)), 4096);
  const out: string[] = [];
  for (let i = 0; i < scan && out.length < 64; i++) {
    let k: string | null;
    try {
      k = s.key(i);
    } catch {
      warnOnce("enumerate", "store enumeration stopped mid-scan (blocked store); later orphan keys are not adopted on this keep");
      break;
    }
    if (k === null) break;
    if (typeof k !== "string") continue;
    if (k.startsWith(PREFIX) && k !== ORDER_KEY) out.push(k.slice(PREFIX.length));
  }
  return out;
}

function isStore(s: unknown): s is KeyValueStore {
  return typeof s === "object" && s !== null && "getItem" in s && "setItem" in s && "removeItem" in s;
}

function store(): KeyValueStore | null {
  const g: object = globalThis;
  if (!("localStorage" in g)) return null;
  // Reading localStorage throws where the browser blocks storage.
  try {
    return isStore(g.localStorage) ? g.localStorage : null;
  } catch {
    return null;
  }
}

/** JSON.stringify writes NaN and Infinity as null, which could read back as a real null; refuse the reply instead. */
const NONFINITE_SENTINEL = { tag: "stash-nonfinite" };
function nonFiniteReplacer(_key: string, v: unknown): unknown {
  if ((typeof v === "number" && !Number.isFinite(v)) || (v instanceof Number && !Number.isFinite(v.valueOf()))) throw NONFINITE_SENTINEL;
  return v;
}

function parseJson(text: string, what: string, kind: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    warnOnce(kind, `stored ${what} could not be parsed (malformed JSON from another tab or version); treating it as absent`);
    return undefined;
  }
}

/** The stored order list, oldest first; undefined when absent, oversized or malformed. */
function readOrder(s: KeyValueStore): unknown {
  const text = getItem(s, ORDER_KEY);
  if (text === null) return undefined;
  if (text.length > MAX_ORDER_CHARS) {
    warnOnce("order-oversized", `stored order list exceeds ${MAX_ORDER_CHARS} chars; treating it as absent`);
    return undefined;
  }
  return parseJson(text, "order list", "order-parse");
}

function getItem(s: KeyValueStore, key: string): string | null {
  try {
    return s.getItem(key);
  } catch {
    warnOnce("read", `read of ${key} failed (blocked store); treating it as absent`);
    return null;
  }
}

// The last reply this tab stored. Subscriptions keep the same reply on every event; an exact repeat skips
// the scan and both writes.
let lastKeptStore: KeyValueStore | null = null;
let lastKeptKey = "";
let lastKeptText = "";
// Compared by identity to skip the stringify: react-query replaces data and never mutates it.
let lastKeptValue: unknown;
// Greater than 0 while a keep runs. A keep() raised inside one (a toJSON hook, a shimmed store) is queued and
// replayed after it, so their order updates do not interleave; one raised during the replay is dropped, so
// the replay ends.
let keepDepth = 0;
const keepQueue: [KeyValueStore, string, unknown][] = [];

/** The reply last kept under `key` that still matches `schema`, else undefined. */
export function recall<T>(key: string, schema: ZodType<T>): T | undefined {
  // "order" is the order list's own key.
  if (!key || key === "order") return undefined;
  const s = store();
  if (!s) { warnOnce("nostore", NO_STORE); return undefined; }
  const text = getItem(s, PREFIX + key);
  if (!text) return undefined;
  if (text.length > MAX_CHARS) { warnOnce("oversized-recall", `stored reply exceeds ${MAX_CHARS} chars for ${key}; treating it as absent`); return undefined; }
  const parsed = schema.safeParse(parseJson(text, `reply for ${key}`, "reply-parse"));
  if (!parsed.success) { warnOnce("schema", "stored reply could not be parsed now; treating it as absent"); return undefined; }
  return parsed.data;
}

/** Kinds of failure already logged. */
const stashWarned = new Set<string>();
function warnOnce(kind: string, msg: string): void {
  if (stashWarned.has(kind)) return;
  stashWarned.add(kind);
  console.error(`stash: ${msg} (cold open falls back to first reply)`);
}

/** False when the quota is full (QuotaExceededError); the previous copy stays and the next change retries. */
function trySet(s: KeyValueStore, key: string, value: string): boolean {
  try {
    s.setItem(key, value);
  } catch {
    warnOnce("quota", `write to ${key} failed (quota or blocked store); keeping previous copy`);
    return false;
  }
  return true;
}

function tryRemove(s: KeyValueStore, key: string): void {
  try {
    s.removeItem(key);
  } catch {
    // The key stays stored; a later keep retries.
    warnOnce("remove", `remove of ${key} failed (blocked store); key stays stored until a later keep retries`);
  }
}

/**
 * Keeps `value` under `key`, dropping the oldest keys past MAX_KEPT. Another tab keeping at the same
 * moment can lose a key from the order list; the next keep adopts stored keys the list lacks.
 */
export function keep(key: string, value: unknown): void {
  // "order" is the order list's own key.
  if (!key || key === "order") return;
  if (keepDepth > 0) {
    // Dropped before store() is read: that read can call back in here.
    if (keepDepth > 1) return;
    keepDepth++;
    let s: KeyValueStore | null;
    try {
      s = store();
    } finally {
      keepDepth--;
    }
    if (!s) {
      warnOnce("nostore", NO_STORE);
      return;
    }
    // Drops the oldest: eviction would drop it first anyway.
    if (keepQueue.length >= 64) keepQueue.shift();
    keepQueue.push([s, key, value]);
    return;
  }
  // Before the store is read or the value serialized: both can call back in here.
  keepDepth++;
  try {
    const s = store();
    if (!s) {
      warnOnce("nostore", NO_STORE);
      return;
    }
    keepOnce(s, key, value);
    keepDepth++;
    try {
      for (const [qs, qk, qv] of keepQueue) keepOnce(qs, qk, qv);
    } finally {
      keepDepth--;
    }
  } finally {
    keepDepth--;
    keepQueue.length = 0;
  }
}

/** Serializes and stores one reply. Called only by keep(), which holds the depth guard. */
function keepOnce(s: KeyValueStore, key: string, value: unknown): void {
  // undefined for a value with no JSON text.
  let text: string | undefined;
  // Same reply again: done, unless another tab has kept a different key since.
  if (value === lastKeptValue && s === lastKeptStore && key === lastKeptKey) {
    const raw = readOrder(s);
    if (Array.isArray(raw) && raw[raw.length - 1] === key) return;
    // Reuse the stored text and the order just read.
    if (lastKeptText !== "") {
      keepBody(s, key, lastKeptText, value, raw);
      return;
    }
  }
  try {
    text = JSON.stringify(value, nonFiniteReplacer);
  } catch (e) {
    if (e === NONFINITE_SENTINEL) {
      warnOnce("nonfinite", `reply for ${key} holds a non-finite number that would store as null; not kept`);
      return;
    }
    warnOnce("stringify", `reply for ${key} could not be serialized (throwing toJSON or cycle); not kept`);
    return;
  }
  if (text === undefined) { warnOnce("stringify", "reply not kept (no JSON text)"); return; }
  keepBody(s, key, text, value);
}

function keepBody(s: KeyValueStore, key: string, text: string, value: unknown, rawIn?: unknown): void {
  // An exact repeat is not checked against the stored value, so a copy another tab removed comes back only
  // with the next different reply. `rawIn` is the order list when the caller has just read it.
  const raw = rawIn !== undefined ? rawIn : readOrder(s);
  if (s === lastKeptStore && key === lastKeptKey && text === lastKeptText) {
    if (Array.isArray(raw) && raw[raw.length - 1] === key) return;
  }
  // Deduplicated: a repeated key would count twice toward MAX_KEPT.
  const order: string[] = [];
  const listed = new Set<string>();
  if (Array.isArray(raw)) {
    for (const k of raw) {
      if (typeof k === "string" && k !== key && !listed.has(k)) { listed.add(k); order.push(k); }
    }
  }
  // Already stored and newest: no write, no scan.
  const alreadyLast = Array.isArray(raw) && raw[raw.length - 1] === key && order.length === raw.length - 1;
  if (alreadyLast && getItem(s, PREFIX + key) === text) {
    lastKeptStore = s;
    lastKeptKey = key;
    lastKeptText = text;
    lastKeptValue = value;
    return;
  }
  for (const orphan of storedKeys(s)) if (orphan !== key && !listed.has(orphan)) { listed.add(orphan); order.push(orphan); }
  if (text.length > MAX_CHARS) {
    warnOnce("oversized", `reply for ${key} exceeds ${MAX_CHARS} chars; dropping kept copy`);
    // Nothing stored and nothing to drop.
    if (getItem(s, PREFIX + key) === null && order.length === (Array.isArray(raw) ? raw.length : 0)) return;
    tryRemove(s, PREFIX + key);
    trySet(s, ORDER_KEY, JSON.stringify(order));
    if (s === lastKeptStore && key === lastKeptKey) {
      lastKeptStore = null;
      lastKeptKey = "";
      lastKeptText = "";
      lastKeptValue = undefined;
    }
    return;
  }
  order.push(key);
  // Written before anything is evicted: if the quota refuses it, the older copies stay.
  if (!trySet(s, PREFIX + key, text)) return;
  for (const old of order.splice(0, Math.max(0, order.length - MAX_KEPT))) tryRemove(s, PREFIX + old);
  trySet(s, ORDER_KEY, JSON.stringify(order));
  lastKeptStore = s;
  lastKeptKey = key;
  lastKeptText = text;
  lastKeptValue = value;
}
