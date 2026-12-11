import { expect, test } from "bun:test";
import { pluginClientStub, pluginUiStub, reactNativeStub } from "./scratch";
import { idleFromTranscript } from "../server/agy";
import { ART, BEDS } from "../server/art";
import { CHARACTERS } from "../shared/cast";
import { assetsRpc, bedsRpc, dedupeNarratorPage, pickSheets, restoreNarratorPage, sendRpc } from "../shared/swarm";

test("pickSheets sends only the named sheets, and all of them when none are named", () => {
  const all = pickSheets(ART, undefined);
  expect(Object.keys(all).sort()).toEqual(Object.keys(ART).sort());
  expect(Object.keys(pickSheets(ART, [])).sort()).toEqual(Object.keys(ART).sort());
  // Every unit listed, not a whole-run ratio: a named payload carries exactly the named
  // sheets that exist, each byte-identical to its ART entry, and nothing else. A ratio
  // over the whole payload passes/fails on unrelated sheets (a new sheet inflates the
  // denominator, a bigger commander sheet fails the gate without any split regression).
  const one = pickSheets(ART, ["commander", "bubbles", "nope"]);
  expect(Object.keys(one).sort()).toEqual(["bubbles", "commander"]);
  expect(one.commander).toBe(ART.commander);
  expect(one.bubbles).toBe(ART.bubbles);
  expect(one).not.toHaveProperty("nope");
  // Backdrops (BEDS, not ART) stay out of every ART payload, even when named: they are
  // fetched only by the screens that draw them, via bedsRpc.
  for (const bed of Object.keys(BEDS)) {
    expect(BEDS).toHaveProperty(bed);
    expect(ART).not.toHaveProperty(bed);
    expect(pickSheets(ART, [bed])).toEqual({});
    expect(pickSheets(ART, ["commander"])).not.toHaveProperty(bed);
  }
  // No unnamed sheet leaks into a one-sheet payload.
  const single = pickSheets(ART, ["commander"]);
  expect(Object.keys(single)).toEqual(["commander"]);
  for (const key of Object.keys(ART)) {
    if (key !== "commander") expect(single).not.toHaveProperty(key);
  }
});

test("pickSheets named fetch touches only the named sheets (no full payload copy)", () => {
  let enumerated = 0;
  const probe = new Proxy(ART, {
    ownKeys(target) {
      enumerated++;
      return Reflect.ownKeys(target);
    },
  });
  const one = pickSheets(probe, ["commander"]);
  expect(Object.keys(one)).toEqual(["commander"]);
  expect(enumerated).toBe(0);
  const all = pickSheets(probe, undefined);
  expect(Object.keys(all).sort()).toEqual(Object.keys(ART).sort());
  expect(enumerated).toBeGreaterThan(0);
  // Every unit listed, identity per sheet: each all-payload entry is that sheet's own
  // ART object, not a shifted/duplicated entry a whole-payload key check would pass.
  for (const key of Object.keys(ART)) expect(all[key]).toBe(ART[key]);
});

test("pickSheets results are copies: mutating one cannot corrupt the shared ART record", () => {
  // pickSheets runs per RPC; callers own the returned record. If it ever returned ART
  // itself (or a view onto it), one consumer's edit would poison every later response.
  const all = pickSheets(ART, undefined);
  expect(all).not.toBe(ART);
  expect(Object.keys(all).sort()).toEqual(Object.keys(ART).sort());
  const one = pickSheets(ART, ["commander"]);
  expect(one).not.toBe(ART);
  // Mutating the copies must leave ART untouched (values are the shared sheet objects
  // by design; only the record itself is copied).
  delete (all as Record<string, unknown>).commander;
  (one as Record<string, unknown>).injected = 1;
  expect(ART.commander).toBeDefined();
  expect(ART).not.toHaveProperty("injected");
  expect(pickSheets(ART, ["commander"]).commander).toBe(ART.commander);
});

test("assetsRpc accepts a sheet filter and rejects an unbounded one", () => {
  expect(assetsRpc.input.parse({})).toEqual({});
  expect(assetsRpc.input.parse({ sheets: ["mage"] })).toEqual({ sheets: ["mage"] });
  // The boundary both ways: 64 named sheets pass (the .max(64) cap), 65 refuse.
  // Checking only the refusal would pass a cap tightened to any smaller limit,
  // and a refused run with fewer results than cases must never read as a pass.
  expect(assetsRpc.input.parse({ sheets: Array.from({ length: 64 }, (_, i) => `s${i}`) }).sheets).toHaveLength(64);
  expect(() => assetsRpc.input.parse({ sheets: Array.from({ length: 65 }, () => "x") })).toThrow();
  // An empty filter means all sheets (pickSheets), and a duplicate name
  // collapses to one entry rather than a second result line.
  expect(assetsRpc.input.parse({ sheets: [] }).sheets).toEqual([]);
  expect(Object.keys(pickSheets(ART, ["commander", "commander"]))).toEqual(["commander"]);
});

// Two valid safe counts summing past 2^53-1: the unguarded total rounds to
// 2^53 (unsafe) and the old safe-check fallback returned 0, hiding real
// needs. Saturating keeps the badge visible at the largest exact count. A
// corrupt seen cursor (NaN/fractional/negative) must show no divider, not
// "nothing new" (NaN: every seq > NaN is false) or "everything new" (-3).
test("headerNeedsYou saturates on overflow; newDividerOf rejects corrupt cursors", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub)
  mock.module("@getpaseo/plugin/client", () => pluginClientStub)
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
  const { headerNeedsYou } = await import("../client/screens");
  const { newDividerOf } = await import("../client/board");
  expect(headerNeedsYou([{ needsYou: Number.MAX_SAFE_INTEGER }, { needsYou: 1 }])).toBe(Number.MAX_SAFE_INTEGER);
  expect(headerNeedsYou([{ needsYou: Number.MAX_SAFE_INTEGER }, { needsYou: Number.MAX_SAFE_INTEGER }])).toBe(Number.MAX_SAFE_INTEGER);
  expect(headerNeedsYou([{ needsYou: 1 }, { needsYou: 2 }])).toBe(3);
  expect(headerNeedsYou([{ needsYou: Number.NaN }, { needsYou: 2 }])).toBe(2);
  // Corrupt counts are skipped per entry, never summed and never zeroing the rest:
  // a negative or fractional count joining the total (or one corrupt entry returning
  // 0 whole) would badge a wrong total either way.
  expect(headerNeedsYou([{ needsYou: -3 }, { needsYou: 2 }])).toBe(2);
  expect(headerNeedsYou([{ needsYou: 1.5 }, { needsYou: 2 }])).toBe(2);
  expect(headerNeedsYou([{ needsYou: Number.POSITIVE_INFINITY }, { needsYou: 2 }])).toBe(2);
  const row = (seq: number) => ({ kind: "post", post: { seq, from: "a", to: [], all: false, via: [], text: "t", brief: false, channel: "", time: "t" } }) as never;
  expect(newDividerOf([row(5), row(3)], 2)).toEqual({ firstNew: 3, newCount: 2 });
  for (const bad of [Number.NaN, 2.5, -3, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    expect(newDividerOf([row(5), row(3)], bad)).toEqual({ firstNew: null, newCount: 0 });
  }
  expect(newDividerOf([row(5)], 0)).toEqual({ firstNew: 5, newCount: 1 });
  // Corrupt post seqs are not board identities either (same rule as swarmHead): a fractional
  // or unsafe (2^53, admitted by zod `.int()`) seq must not count as new or set the divider,
  // where it would reappear on every visit since the seen cursor never advances past it.
  expect(newDividerOf([row(5), row(2.5), row(9007199254740992), row(3)], 2)).toEqual({ firstNew: 3, newCount: 2 });
  expect(newDividerOf([row(2.5)], 2)).toEqual({ firstNew: null, newCount: 0 });
});

// The board's only write RPC: trim + length bounds are the trust boundary on
// user text. Pin the valid->invalid transitions (empty/whitespace-only and
// one-past-max refuse; exactly-max and a padded short message accept trimmed).
test("sendRpc trims and bounds board text at both edges", () => {
  expect(sendRpc.input.parse({ id: "paseo:r", text: "  hi  " })).toEqual({ id: "paseo:r", text: "hi" });
  expect(sendRpc.input.parse({ id: "paseo:r", text: "x".repeat(20_000) }).text).toHaveLength(20_000);
  for (const text of ["", "   ", "x".repeat(20_001)]) {
    expect(() => sendRpc.input.parse({ id: "paseo:r", text }), `len ${text.length}`).toThrow();
  }
  expect(() => sendRpc.input.parse({ id: "paseo:r" })).toThrow();
});

// bedsRpc names the backdrops drawn; omitted or empty means both, more than the
// two that exist is refused, and a named fetch carries only that backdrop.
test("bedsRpc accepts a backdrop filter and rejects an unbounded one", () => {
  expect(bedsRpc.input.parse({})).toEqual({});
  expect(bedsRpc.input.parse({ beds: ["camp"] })).toEqual({ beds: ["camp"] });
  expect(bedsRpc.input.parse({ beds: ["inn"] })).toEqual({ beds: ["inn"] });
  expect(bedsRpc.input.parse({ beds: [] })).toEqual({ beds: [] });
  expect(() => bedsRpc.input.parse({ beds: ["camp", "inn", "camp"] })).toThrow();
  expect(Object.keys(pickSheets(BEDS, ["camp"]))).toEqual(["camp"]);
  expect(Object.keys(pickSheets(BEDS, undefined)).sort()).toEqual(Object.keys(BEDS).sort());
  expect(pickSheets(BEDS, ["nope"])).toEqual({});
});

// The narrator page rides every watch push (up to 64 KB of HTML) but changes rarely:
// the server blanks an unchanged page to "" and the client restores its last full page,
// so a busy board stops re-sending the identical page on every push.
test("dedupeNarratorPage blanks only an unchanged page; restore puts the last full page back", () => {
  const ev = (narratorPage: string | null) => ({ swarm: { narratorPage } as never, exchange: null });
  const first = dedupeNarratorPage(null, ev("<p>v1</p>"));
  expect(first.sent).toBe("<p>v1</p>");
  expect(first.event.swarm?.narratorPage).toBe("<p>v1</p>");
  const repeat = dedupeNarratorPage(first.sent, ev("<p>v1</p>"));
  expect(repeat.event.swarm?.narratorPage).toBe("");
  expect(repeat.sent).toBe("<p>v1</p>");
  const restored = restoreNarratorPage(first.event, repeat.event);
  expect(restored.swarm?.narratorPage).toBe("<p>v1</p>");
  // A changed page travels in full and becomes the restored value.
  const changed = dedupeNarratorPage(repeat.sent, ev("<p>v2</p>"));
  expect(changed.event.swarm?.narratorPage).toBe("<p>v2</p>");
  expect(changed.sent).toBe("<p>v2</p>");
  expect(restoreNarratorPage(repeat.event, changed.event).swarm?.narratorPage).toBe("<p>v2</p>");
  // Removal travels as null (never ""), clears the sent page, and stays removed on the client.
  const removed = dedupeNarratorPage(changed.sent, ev(null));
  expect(removed.event.swarm?.narratorPage).toBeNull();
  expect(removed.sent).toBeNull();
  expect(restoreNarratorPage(changed.event, removed.event).swarm?.narratorPage).toBeNull();
  // A first read that is already empty is removal, not a blanked repeat: it normalizes
  // to null with nothing sent, so a later real page still travels in full.
  const firstEmpty = dedupeNarratorPage(null, ev(""));
  expect(firstEmpty.event.swarm?.narratorPage).toBeNull();
  expect(firstEmpty.sent).toBeNull();
  // A genuinely empty server page normalizes to null, so it never aliases the "" sentinel.
  const emptied = dedupeNarratorPage(changed.sent, ev(""));
  expect(emptied.event.swarm?.narratorPage).toBeNull();
  expect(emptied.sent).toBeNull();
  // A sentinel with no cached full page (cold cache) restores to null, not "".
  expect(restoreNarratorPage(undefined, ev("")).swarm?.narratorPage).toBeNull();
  expect(restoreNarratorPage(ev(null), ev("")).swarm?.narratorPage).toBeNull();
  // Untouched events keep identity (no copy when the page is already full or absent).
  const full = ev("<p>v1</p>");
  expect(restoreNarratorPage(first.event, full)).toBe(full);
  expect(dedupeNarratorPage(null, full).event).toBe(full);
  // A null swarm passes through both halves.
  const none = { swarm: null, exchange: null } as never;
  expect(dedupeNarratorPage("x", none).event).toBe(none);
  expect(dedupeNarratorPage("x", none).sent).toBeNull();
  expect(restoreNarratorPage(first.event, none)).toBe(none);
});

test("shipped dirs carry only sources the plugin loads (no stray pack files)", () => {
  // package.json "files" ships whole directories (client/, server/, shared/,
  // assets/), so anything dropped there ships: an editor backup, an embed-art
  // temp/lock leftover, or a half-written export would reach every install
  // unchecked. `bun pm pack --dry-run` today lists exactly the sources below
  // plus package.json/README/LICENSE; keep the on-disk set equal to it by
  // extension, so a new kind of file cannot ride along silently. A genuinely
  // new source kind must widen this list deliberately, in the same change.
  const { readdirSync, statSync } = require("node:fs") as typeof import("node:fs");
  const { basename: basenameOf, join } = require("node:path") as typeof import("node:path");
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
    );
  for (const dir of ["client", "server", "shared"]) {
    for (const f of walk(dir)) {
      // A dotfile passes the extension check below (`.evil-hidden.ts`
      // ends in .ts): `bun pm pack` packs it anyway (proved: a planted
      // server/.evil-hidden.ts and server/art.ts.tmp-123 both packed),
      // so name the dotfile case the extension check cannot see.
      expect(!basenameOf(f).startsWith("."), f).toBe(true);
      expect(f.endsWith(".ts") || f.endsWith(".tsx"), f).toBe(true);
      expect(statSync(f).isFile()).toBe(true);
    }
  }
  for (const f of walk("assets")) {
    expect(!basenameOf(f).startsWith("."), f).toBe(true);
    expect(f.endsWith(".png") || f.endsWith(".json"), f).toBe(true);
  }
  expect(walk("client").length).toBeGreaterThan(0);
  expect(walk("server").length).toBeGreaterThan(0);
});

// server/agy.ts isWsCode replaces a regex-per-char whitespace test with a char-code
// test. No speed-up is claimed for it (none recorded beside an interleaved base);
// the proof it owes is equivalence. Pin the accepted set over every code unit:
// exactly the JSON-parseable whitespace (space/tab/CR/LF). The wider \s set minus
// U+2028/U+2029 is admitted by the gate yet unparseable, so it reads torn either
// way; widening the gate alone cannot flip a verdict here, but narrowing it to
// drop space/tab/CR/LF would, and that narrowing is what this pins.
test("agy whitespace gate admits exactly the JSON-parseable prefixes", () => {
  const planner = JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [] });
  const accepted: number[] = [];
  for (let c = 0; c < 65536; c++) {
    if (idleFromTranscript(String.fromCharCode(c) + planner) === true) accepted.push(c);
  }
  expect(accepted).toEqual([0x09, 0x0a, 0x0d, 0x20]);
  // Wider whitespace (NBSP, U+3000, U+2028/U+2029, ...) reaches the parse and is
  // skipped as torn, exactly as the pre-char-code trim() gate + whole-line
  // JSON.parse form skipped it.
  for (const c of [0xa0, 0x1680, 0x2003, 0x2028, 0x2029, 0x3000, 0xfeff]) {
    expect(idleFromTranscript(String.fromCharCode(c) + planner)).toBeNull();
  }
});

// Sheet sizes are the figures the deferral comments in client/screens.tsx rest
// on. Pin them per sheet (every unit listed, not a whole-payload ratio): a new
// or resized sheet then fails here deliberately instead of passing silently
// behind a stale size claim.
test("sheet sizes match the figures the deferral comments rest on", () => {
  const uri = (name: string) => ART[name]!.uri.length;
  const characterNames = [...CHARACTERS, "commander"].sort();
  expect(characterNames).toHaveLength(19);
  const sizes = characterNames.map((n) => uri(n));
  expect(Math.min(...sizes)).toBe(24_910);
  expect(Math.max(...sizes)).toBe(42_794);
  // The always sheets and the two backdrops, by the same unit (data-URI chars).
  expect(uri("bubbles") + uri("campfire")).toBe(10_692);
  expect(BEDS.inn!.uri.length).toBe(56_518);
  expect(BEDS.camp!.uri.length).toBe(59_902);
  // Every ART/BEDS entry is accounted for: the 19 character sheets plus the
  // three non-character sheets, and nothing else ships.
  expect(Object.keys(ART).sort()).toEqual([...characterNames, "bubbles", "campfire", "chest"].sort());
  expect(Object.keys(BEDS).sort()).toEqual(["camp", "inn"]);
});
