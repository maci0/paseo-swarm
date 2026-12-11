// The last reply per screen, kept in the browser's localStorage so a cold open draws before the
// first RPC reply through. Where there is no localStorage (React Native by default), nothing
// is kept and screens open from the in-memory cache only.
import type { ZodType } from "zod";

const PREFIX = "paseo-swarm:last:";
const ORDER_KEY = `${PREFIX}order`;
/** Larger replies are not kept: parsing them back would cost more than the wait they save. */
const MAX_CHARS = 256 * 1024;
/** Most recently kept screens; the host app shares the origin's storage quota. */
const MAX_KEPT = 8;
/** Cap on the order list: a legit list holds MAX_KEPT keys, so 64 KiB bounds a planted giant before keep() parses/walks it per event; past it, reads as absent and self-heals. */
const MAX_ORDER_CHARS = 64 * 1024;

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
  // Even reading `length` throws where storage access is blocked (SecurityError):
  // unenumerable then, like a store without length/key — keep() must not throw.
  let len: number;
  try {
    len = s.length as number;
  } catch {
    // Unenumerable: orphans go unadopted/un-evicted on this keep. Say so once,
    // or a blocked store reads as "no orphans" while quota leaks untraced.
    warnOnce("enumerate", "store enumeration failed (blocked store); orphan keys are not adopted or evicted on this keep");
    return [];
  }
  // A store without a callable key() or a numeric length cannot be enumerated
  // (isStore passes on get/set/remove alone), so orphans that can only be found
  // by listing go unadopted/un-evicted on this keep — say so once, or the
  // missing lane reads as "no orphans" while the verdict still decides.
  if (typeof len !== "number" || typeof s.key !== "function") {
    warnOnce("enumerate", "store has no enumerable key()/length surface; orphan keys are not adopted or evicted on this keep");
    return [];
  }
  // A non-finite length is not a real store size: enumeration by index cannot
  // trust it (Infinity with no matching key would loop forever below), so treat
  // such a store as unenumerable, like one without length/key at all — and say
  // so, or the scan silently deciding nothing reads as a clean empty shelf.
  if (!Number.isFinite(len)) {
    warnOnce("enumerate", "store length is non-finite; orphan keys are not adopted or evicted on this keep");
    return [];
  }
  // Cap scan iterations too: a finite but lying length (key() never null) would
  // otherwise spin keep() for the full claimed count on every update event.
  const scan = Math.min(Math.max(0, Math.floor(len)), 4096);
  const out: string[] = [];
  // Cap matches collected: a hostile page could plant very many prefixed keys.
  for (let i = 0; i < scan && out.length < 64; i++) {
    let k: string | null;
    try {
      k = s.key(i);
    } catch {
      warnOnce("enumerate", "store enumeration stopped mid-scan (blocked store); later orphan keys are not adopted on this keep");
      break; // a store that throws mid-scan enumerates no further keys
    }
    if (k === null) break; // past the last index: stop rather than spin on a lying length
    // A non-string key() result is a lying store, like a null past the end: skip
    // it, never throw it into the calling effect via startsWith.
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
  // Reading localStorage throws a SecurityError where the browser blocks storage; then nothing is kept.
  try {
    return isStore(g.localStorage) ? g.localStorage : null;
  } catch {
    return null;
  }
}

/**
 * True when the value serializes with a non-finite number. JSON.stringify writes
 * NaN and Infinity as null (a top-level one mangles the whole text to
 * "null"; in arrays the slot becomes null), so text kept from such a
 * reply would recall as null where the reply held a number: a schema
 * accepting null reads back a different value, one rejecting it drops
 * the reply anyway. The walk follows stringify's own shaping — a node's
 * toJSON(key) replaces it once, boxed primitives unwrap — so a number a
 * toJSON hook mints is seen here too (a plain Object.values walk missed
 * it: the hook's NaN stored as null and a nullable schema recalled null).
 * Genuine nulls round-trip exactly and pass. Iterative, so a deeply
 * nested reply cannot overflow the stack; keep() calls this only after
 * stringify produced a text, so a cyclic graph has already been rejected
 * there and this walk, repeating stringify's traversal, terminates.
 */
function hasNonFiniteNumber(value: unknown, budget: number): boolean {
  // Twin stacks (values + keys) instead of [value, key] tuples: a candidate reply
  // paid one tuple allocation per node here. No speed-up figure is claimed for the
  // twin-stack form (none was recorded beside an interleaved base in this repo; an
  // isolated walk micro-benchmark would not measure the keep() verdict — the
  // stringify plus this walk); what is pinned is the verdict: a kept non-finite is
  // refused, a genuine null kept (tests/tasks.test.ts, tests/replay.test.ts).
  // Order is unchanged: children pushed reversed onto both stacks together pop
  // in key order.
  const vals: unknown[] = [value];
  const keysStack: string[] = [""];
  // Node budget (serialized length): this walk re-reads the value, so a
  // stateful hook can mint a cycle the stringify never saw and spin forever.
  // Honest walks visit <=1 node per serialized char; tripping it = diverged.
  let nodes = 0;
  while (vals.length > 0) {
    if (++nodes > budget) return true;
    let v = vals.pop();
    const key = keysStack.pop()!;
    if ((typeof v === "object" && v !== null) || typeof v === "function") {
      const toJSON = (v as { toJSON?: unknown }).toJSON;
      if (typeof toJSON === "function") v = (toJSON as (k: string) => unknown).call(v, key);
      if (v instanceof Number || v instanceof String || v instanceof Boolean) v = v.valueOf();
    }
    if (typeof v === "number") {
      if (!Number.isFinite(v)) return true;
    } else if (Array.isArray(v)) {
      for (let i = v.length - 1; i >= 0; i--) { vals.push(v[i]); keysStack.push(String(i)); }
    } else if (v !== null && typeof v === "object") {
      // Object.keys + index (not Object.entries tuples): the walk only needs [value, key],
      // so no [key, value] pair is allocated per node. What is pinned is the
      // verdict: a kept non-finite is refused, a genuine null kept.
      const keys = Object.keys(v);
      for (let i = keys.length - 1; i >= 0; i--) { vals.push(v[keys[i] as keyof typeof v]); keysStack.push(keys[i]!); }
    }
  }
  return false;
}

/**
 * Whether serialized `text` can carry a null JSON.stringify wrote for a
 * non-finite number: the top-level "null", or a null slot after `:`, `,`
 * or `[`. A quoted string can fake those bytes (a string holding `":null`),
 * so a candidate only earns the source walk in hasNonFiniteNumber — a
 * text with no candidate null has no mangled slot and skips the walk.
 */
function mayHoldMangledNull(text: string): boolean {
  // One scan for "null" instead of four: a text with no mangled slot (the common
  // case — up to MAX_CHARS of reply per keep) paid four full passes here before
  // the walk gate let it through. A hit at index 0 is the top-level "null" itself
  // (text === "null" exactly when the first hit covers the whole text, and a
  // longer text starting with "null" is a candidate the same way "[nullx" was
  // under the includes form). Same verdicts on every stringify output: a null
  // slot is always preceded by one of `:`, `,`, `[`, and a "null" preceded by
  // anything else never came from a slot.
  let i = text.indexOf("null");
  while (i !== -1) {
    if (i === 0 || text[i - 1] === ":" || text[i - 1] === "," || text[i - 1] === "[") return true;
    i = text.indexOf("null", i + 4);
  }
  return false;
}

function parseJson(text: string, what: string, kind: string): unknown {
  // Malformed stored JSON reads as absent, but not silently: say once per
  // `kind` that it decides nothing, or a corrupt copy reads as "nothing kept".
  // Kinds differ per lane, or one lane's warning eats the other's.
  try {
    return JSON.parse(text);
  } catch {
    warnOnce(kind, `stored ${what} could not be parsed (malformed JSON from another tab or version); treating it as absent`);
    return undefined;
  }
}

/** The stored order list, parsed only within MAX_ORDER_CHARS (see there); oversized reads as absent, like a torn list. */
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
    // A store that throws on read reads as absent, but not silently: a blocked
    // read making recall() return undefined on every cold open reads as
    // "nothing kept" with no trace, exactly the no-store case warnOnce names.
    warnOnce("read", `read of ${key} failed (blocked store); treating it as absent`);
    return null;
  }
}

// Last text this tab successfully stored, per store instance: subscription updates re-call keep() with the
// same reply on every event, and re-reading the order key plus enumerating every stored key
// (O(origin size), capped at 64) to discover nothing changed is pure overhead on that path.
// Only an exact repeat of this tab's last successful write takes the fast path; anything else
// falls through to the full scan below, so another tab's orphans are still adopted.
let lastKeptStore: KeyValueStore | null = null;
let lastKeptKey = "";
let lastKeptText = "";
// The exact value lastKeptText was serialized from: the calling effect re-passes the
// same query-data reference on every event, so identity alone proves the text unchanged
// and skips re-stringifying a reply that can run to MAX_CHARS. Ceiling: a caller that
// mutates that object in place between keeps reads as unchanged and keeps the older
// text until a different value arrives; react-query data is replaced, never mutated
// in place, so that ceiling is unreachable from the one caller.
let lastKeptValue: unknown;
// Reentrancy guard: armed before ANY reentrant-capable work in keep() — value
// serialization (a toJSON hook calling keep()), the finiteness walk (calls
// toJSON again), and store reads/writes (a storage-event shim, a test fake
// whose setItem/removeItem/getItem calls back into keep()) must not interleave
// with the outer call's order merge: the inner call reads a half-written order,
// then the outer call's stale snapshot overwrites the inner key out of `order`
// (orphaning its value, evicted unseen past the cap) — or, for a same-key
// reentry during serialization, the outer keep's already-captured text lands
// last and silently discards the newer inner value. Reentrant calls queue the
// (key, value) pair and replay after the outer call, so each keep's
// read-modify-write runs to completion. Only keeps raised during the OUTER
// keepOnce replay; keeps raised while replaying are refused (see keep()).
// Otherwise a hook that reenters on every replay write extends the drain
// without limit — the queue stays non-empty forever and keep() never returns
// — or, with a drop-oldest cap, eats the not-yet-replayed entries faster than
// the drain consumes them.
let keepDepth = 0;
const keepQueue: [KeyValueStore, string, unknown][] = [];
// Head index into keepQueue: draining shifts one item per replay (each shift
// re-copies the <=64-entry tail), and the 64-cap drop-oldest shifts too.
// Advancing the head is O(1); the array is compacted once per drain (or when
// the dead prefix passes half the array), so queued length stays bounded
// by the 64-cap plus the dead prefix. Live entries are indices
// [keepQueueHead, keepQueue.length).
let keepQueueHead = 0;

/** The reply last kept under `key` that still matches `schema`, else undefined. */
export function recall<T>(key: string, schema: ZodType<T>): T | undefined {
  // "order" names the order list itself (PREFIX + key === ORDER_KEY): reading
  // it back as a kept reply would hand the eviction order to a screen as data.
  if (!key || key === "order") return undefined;
  const s = store();
  const text = s ? getItem(s, PREFIX + key) : null;
  // Oversized planted value (another tab/version bypassing keep()'s cap):
  // refuse without parsing, as keep() refuses to store past MAX_CHARS.
  if (!text || text.length > MAX_CHARS) return undefined;
  const parsed = schema.safeParse(parseJson(text, `reply for ${key}`, "reply-parse"));
  return parsed.success ? parsed.data : undefined;
}

/**
 * One-line notice for a keep() fallback that decides nothing (quota, blocked
 * store): the cold-open copy is best-effort and must never throw into the
 * calling effect, but a silent no-store reads as "kept" — recall() then
 * returns undefined on every cold open with no trace. Warn once per kind,
 * like server/seen.ts warnOnce; a repeat offence stays quiet.
 */
const stashWarned = new Set<string>();
function warnOnce(kind: string, msg: string): void {
  if (stashWarned.has(kind)) return;
  stashWarned.add(kind);
  console.error(`stash: ${msg} (decides nothing; cold open falls back to first reply)`);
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
    // A blocked store throws here too: the key stays stored and the next keep retries.
    // Say so once: a key that never evicts reads as a kept-copy leak with no trace.
    warnOnce("remove", `remove of ${key} failed (blocked store); key stays stored until a later keep retries`);
  }
}

/**
 * Keeps `value` under `key`, dropping the oldest keys past MAX_KEPT. Another tab keeping at the
 * same moment can lose this tab's order update, orphaning its key; the next keep adopts stored
 * keys the order no longer lists, so orphans are still evicted instead of leaking quota forever.
 */
export function keep(key: string, value: unknown): void {
  // "order" names the order list itself (PREFIX + key === ORDER_KEY): keeping
  // a reply under it would overwrite the eviction order with reply JSON (and
  // read back as that reply in no screen), corrupting eviction for every key.
  if (!key || key === "order") return;
  if (keepDepth > 0) {
    // Refuse replay successors BEFORE store(): that read is a callback point,
    // and a getter reentering keep() on every read recursed store()->keep()
    // unbounded. Pinning depth across the read makes its reentry refused.
    if (keepDepth > 1) return;
    keepDepth++;
    let s: KeyValueStore | null;
    try {
      s = store();
    } finally {
      keepDepth--;
    }
    if (!s) {
      warnOnce("nostore", "no localStorage available; replies are not kept across cold opens");
      return;
    }
    // Reentrant call from inside an in-flight keep (a toJSON hook during
    // serialization, or a store hook during a read/write): queue it rather
    // than interleaving its order read-modify-write with the outer call's.
    // `keepDepth === 2` means the drain is already replaying queued keeps: a
    // keep raised now is a successor of a replay, and replaying successors is
    // what let a hook reentering on every write spin the drain forever (each
    // replay queued the next). Refuse successors; the caller's next ordinary
    // keep (the effect re-fires on every event) re-keeps the value then. This
    // bounds everything: queue length by the cap below, drain work by the
    // outer generation's entries, total writes by (1 + 64) keepBodies. The
    // VALUE is queued, not its text: serialization happens at replay, under
    // the same guard, in arrival order.
    // Cap at 64 entries, dropping the OLDEST queued keep, never the new one:
    // replay is in arrival order and eviction keeps the most recent MAX_KEPT,
    // so refusing the newest arrival inverted recency — a 70-keep volley from
    // one hook kept v0..v63 and discarded v64..v69, exactly the keeps a full
    // replay would have retained past the cap. Dropping oldest loses only
    // keys the replay's own eviction would have removed anyway.
    if (keepQueue.length - keepQueueHead >= 64) keepQueueHead++;
    if (keepQueueHead > 32 && keepQueueHead * 2 >= keepQueue.length) {
      keepQueue.splice(0, keepQueueHead);
      keepQueueHead = 0;
    }
    keepQueue.push([s, key, value]);
    return;
  }
  // Arm the guard before keepOnce serializes the value: a toJSON hook (or the
  // finiteness walk, which calls toJSON again) reentering keep() here must
  // queue behind this call, not complete first and be overwritten by it.
  // store() reads the localStorage property under the same arm: that read is
  // itself a callback point (a shimmed or proxied global can reenter keep()
  // from its getter), and entering unguarded let an inner keep run to
  // completion inside the read, after which this older call overwrote it last.
  keepDepth++;
  try {
    const s = store();
    if (!s) {
      // No localStorage here (React Native by default, blocked storage): keeping
      // is a silent no-op by design, but say so once — a cold open that always
      // waits for the first RPC must not read as a kept-copy bug elsewhere.
      warnOnce("nostore", "no localStorage available; replies are not kept across cold opens");
      return;
    }
    keepOnce(s, key, value);
    keepDepth++;
    try {
      for (let n = 0; n < 64 && keepQueueHead < keepQueue.length; n++) {
        const [qs, qk, qv] = keepQueue[keepQueueHead++]!;
        keepOnce(qs, qk, qv);
      }
    } finally {
      keepDepth--;
    }
  } finally {
    keepDepth--;
    keepQueue.length = 0;
    keepQueueHead = 0;
  }
}

/** Serialize `value` (unless the identity fast path proves it stored) and keep it under `key`. Only called from keep(), under the reentrancy guard. */
function keepOnce(s: KeyValueStore, key: string, value: unknown): void {
  // Values with no JSON text (undefined, a function) or no finite text (a cycle) are not
  // kept, as a store that throws on write is not: keep() never throws into the calling effect.
  let text: string | undefined;
  // Same value this tab last kept under this key (still the most-recent entry in
  // the stored order): nothing to serialize or write. One short order read confirms
  // another tab did not demote the key meanwhile, exactly as keepBody's text fast
  // path does; a demoted key falls through to the full path below.
  if (value === lastKeptValue && s === lastKeptStore && key === lastKeptKey) {
    const raw = readOrder(s);
    if (Array.isArray(raw) && raw[raw.length - 1] === key) return;
    // Demoted by another tab: the identity lane used to fall through to a full
    // re-stringify plus a second synchronous order read (and parse) in keepBody
    // on every event until this key is re-kept most-recent. Reuse the order just
    // read, and reuse the last-kept text when it still names this value:
    // keepBody's text fast path re-proves the stored text against it, and a
    // mismatch (mutation under the same reference, or a cleared last-kept slot)
    // serializes below exactly as the old fall-through did. A value with no JSON
    // text takes the same below-path refusal, never a stored copy.
    if (lastKeptText !== "") {
      keepBody(s, key, lastKeptText, value, raw);
      return;
    }
  }
  try {
    text = JSON.stringify(value);
  } catch {
    // A throwing toJSON or a cycle: keep() still must not throw into the
    // effect, but a silent drop reads as "kept" — recall() then returns
    // undefined on every cold open with no trace. Warn once per kind.
    warnOnce("stringify", `reply for ${key} could not be serialized (throwing toJSON or cycle); not kept`);
    return;
  }
  if (text === undefined) return;
  // A non-finite number would be stored as null (see hasNonFiniteNumber):
  // keep nothing rather than a mangled copy a (nullable) schema reads as null.
  // Cheap text gate first: a text with no null slot has no mangled slot, so
  // the per-item walk over a reply that can run to MAX_CHARS is skipped;
  // a candidate text still takes the walk, which decides genuine nulls.
  // The walk re-reads the value (toJSON/getters again), so a hook that
  // throws on its second read must not escape into the calling effect:
  // keep() never throws, so an unreadable value is not kept (previous
  // copy stays; a first-read non-finite hidden behind the throw is not
  // risked as a mangled null either).
  if (mayHoldMangledNull(text)) {
    let nonFinite = false;
    try {
      // Re-serialize first: the walk re-reads the value, so a hook/getter
      // whose second read returns different text flipped between the two
      // reads — the walk's verdict would then describe the second read,
      // not `text`, and a first-read NaN mangled to null could pass as a
      // genuine null. A second text differing from the first is unreadable
      // the same way a second-read throw is: not kept, previous stays.
      if (JSON.stringify(value) !== text) {
        warnOnce("nonfinite", `reply for ${key} changed between serialization and the finiteness walk (stateful toJSON or getter); not kept`);
        return;
      }
      // Budget: serialized length (see hasNonFiniteNumber).
      nonFinite = hasNonFiniteNumber(value, text.length);
      // The walk itself re-reads the value (getters/toJSON again), so a hook
      // flipping during the walk passes the compare above yet hides a
      // first-read non-finite behind a finite walk read — and `text` (the
      // mangled copy) is what would be stored. Re-serialize after the walk,
      // exactly as before it: any change means unreadable, not kept.
      if (!nonFinite && JSON.stringify(value) !== text) {
        warnOnce(
          "nonfinite",
          `reply for ${key} changed during the finiteness walk (stateful toJSON or getter); not kept`,
        );
        return;
      }
    } catch {
      warnOnce("nonfinite", `reply for ${key} could not be re-read for the finiteness walk (throwing toJSON or getter); not kept`);
      return;
    }
    if (nonFinite) {
      warnOnce("nonfinite", `reply for ${key} holds a non-finite number that would store as null; not kept`);
      return;
    }
  }
  // Serialized (or identity-proven) above: keepBody stamps the source value so
  // the next identical keep skips the stringify. keepBody clears it wherever
  // it clears the text (eviction of this key, oversized drop); the alreadyLast
  // return below re-stamps it too, since that path also proves the text stored.
  keepBody(s, key, text, value);
}

function keepBody(s: KeyValueStore, key: string, text: string, value: unknown, rawIn?: unknown): void {
  // Exact repeat of this tab's last successful write and still the most-recent key: skip the
  // orphan enumeration and both writes. One short order read confirms another tab did not
  // demote this key in the meantime; but the stored value itself is NOT re-read here, so a
  // repeat cannot repair a value another tab deleted or overwrote underneath this tab — it
  // only defers repair to the next different keep, which takes the full path and restores.
  // That deferral is the point of the no-op: the effect re-calls keep() with the same reply on
  // every event, so re-reading storage on each repeat would pay the scan it exists to skip.
  // The order list is read once here and reused below when the fast path misses:
  // a repeat that was demoted by another tab would
  // otherwise pay two identical synchronous reads (and two parses) per event.
  // `rawIn` is the order keepOnce just read on its demotion miss: reusing it
  // skips the duplicate synchronous read (and parse) of the same key the
  // fall-through used to pay per event. Undefined reads the order here, as before.
  const raw = rawIn !== undefined ? rawIn : readOrder(s);
  if (s === lastKeptStore && key === lastKeptKey && text === lastKeptText) {
    if (Array.isArray(raw) && raw[raw.length - 1] === key) return;
  }
  // Deduped: a torn or another-version order list can repeat a key, and counting the repeat
  // toward MAX_KEPT below would splice (and delete) a live key one slot early.
  // One pass builds both `order` and its membership set: the old filter+Set
  // allocated an intermediate array, then `listed` rebuilt a second Set over
  // the same keys below. Same deduped first-occurrence order, same members.
  const order: string[] = [];
  const listed = new Set<string>();
  if (Array.isArray(raw)) {
    for (const k of raw) {
      if (typeof k === "string" && k !== key && !listed.has(k)) { listed.add(k); order.push(k); }
    }
  }
  // Same reply re-kept for the most-recent key (the effect fires keep() on every event): skip both
  // writes. Order is untouched only when `key` was already last in the stored list. This check
  // runs before the orphan enumeration below, so the hot no-op path pays no storage scan.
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
    // Nothing to drop and the key was already absent from both stores: writing the same
    // order back would be a redundant synchronous localStorage round-trip.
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
  // Write the new value BEFORE evicting anything: evict-first loses the older copies
  // outright when this write then fails on quota, leaving this tab with nothing kept
  // (trySet failing already means the value was not stored; the spliced-out keys would
  // be gone from storage too, even though the order write below never happens).
  if (!trySet(s, PREFIX + key, text)) return;
  const evicted = new Set(order.splice(0, Math.max(0, order.length - MAX_KEPT)));
  for (const old of evicted) tryRemove(s, PREFIX + old);
  // Re-read the order list and merge in any keys another tab kept since this tab read it:
  // writing back the stale snapshot taken above would drop the other tab's just-kept key
  // from order (orphaning its value past MAX_KEPT until the next keep adopts it).
  const current = readOrder(s);
  if (Array.isArray(current)) {
    // Only keys already in this tab's pre-write snapshot (the `order` slice above
    // mutated it, so rebuild from listed) or adopted orphans may be kept from
    // the merge: a key that appeared in storage after the snapshot — an orphan
    // another tab had not yet listed — would otherwise be appended below `key` and
    // then survive eviction even past the cap, in a slot the cap never counts.
    // The snapshot copy is unnecessary: the merge test below already excludes
    // `key`, so membership in listed ∪ {key} decides exactly as membership in
    // listed for every key reaching it; `listed` itself is not mutated in this
    // block, so reading it directly preserves the snapshot verdict.
    const seen = new Set(order);
    for (const k of current) {
      if (typeof k === "string" && k !== key && listed.has(k) && !evicted.has(k) && !seen.has(k)) {
        seen.add(k);
        order.push(k);
      }
    }
    // One merge can re-overflow the cap; evict the oldest merged keys (still never `key`,
    // which was pushed last above and merged keys are appended after it). One splice
    // drops the whole excess in a single memmove instead of a shift per key (each
    // shift re-copies the tail) — same survivors, same evicted set, same order.
    if (order.length > MAX_KEPT) {
      for (const old of order.splice(0, order.length - MAX_KEPT)) {
        if (old !== key) tryRemove(s, PREFIX + old);
      }
    }
  }
  trySet(s, ORDER_KEY, JSON.stringify(order));
  lastKeptStore = s;
  lastKeptKey = key;
  lastKeptText = text;
  lastKeptValue = value;
}
