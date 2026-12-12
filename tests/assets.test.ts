import { expect, test } from "bun:test";
import { claimScratch, lcg, pluginClientStub, pluginUiStub, reactNativeStub, scratchRoot, sweepScratch, trackedRoot } from "./scratch";
import { activityFromTranscript, alertFromTranscript, idleFromTranscript, mentionsOf, parseAgySwarm } from "../server/agy";
import { oneLine } from "../server/native";
import { mergeTail } from "../server/timeline";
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
  const beforeCommander = ART.commander;
  expect(beforeCommander, "commander sheet present before mutation").toBeDefined();
  expect(beforeCommander).toBe(one.commander);
  delete (all as Record<string, unknown>).commander;
  (one as Record<string, unknown>).injected = 1;
  expect(ART.commander, "deleting from a pickSheets copy leaves ART intact: commander still present").toBe(beforeCommander);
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
  expect(() => assetsRpc.input.parse({ sheets: Array.from({ length: 65 }, () => "x") })).toThrow(/<=64 items/);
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
  // Corrupt post seqs are not board identities either (same rule as boardHead): a fractional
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
    expect(() => sendRpc.input.parse({ id: "paseo:r", text }), `len ${text.length}`).toThrow(text.length > 20_000 ? /<=20000 characters/ : />=1 characters/);
  }
  expect(() => sendRpc.input.parse({ id: "paseo:r" })).toThrow(/expected string, received undefined/);
});

// bedsRpc names the backdrops drawn; omitted or empty means both, more than the
// two that exist is refused, and a named fetch carries only that backdrop.
test("bedsRpc accepts a backdrop filter and rejects an unbounded one", () => {
  expect(bedsRpc.input.parse({})).toEqual({});
  expect(bedsRpc.input.parse({ beds: ["camp"] })).toEqual({ beds: ["camp"] });
  expect(bedsRpc.input.parse({ beds: ["inn"] })).toEqual({ beds: ["inn"] });
  expect(bedsRpc.input.parse({ beds: [] })).toEqual({ beds: [] });
  expect(() => bedsRpc.input.parse({ beds: ["camp", "inn", "camp"] })).toThrow(/<=2 items/);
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

test("restoreNarratorPage refuses a provably older snapshot carrying the kept page verbatim", () => {
  // A `swarm.get` snapshot taken after the page was published but at an older
  // board head carries that same page text: accepting its older posts/exchange
  // would re-stamp the page at the older head (the stranding the differing-page
  // refusal prevents, with the page text unchanged).
  const mk = (page: string, seq: number, upd: string, exchange: unknown = null) =>
    ({
      exchange,
      swarm: {
        narratorPage: page,
        overview: { updatedAt: upd, asOfSeq: seq },
        posts: [{ seq }],
      },
    }) as never;
  const settled = { text: "q", at: 5, reply: "done", error: null, working: false };
  const prev = restoreNarratorPage(undefined, mk("<p>v2</p>", 10, "2026-01-01T00:00:00Z", settled));
  const staleSamePage = restoreNarratorPage(prev, mk("<p>v2</p>", 5, "2026-01-02T00:00:00Z")) as unknown as {
    swarm: { narratorPage: string; posts: { seq: number }[] };
    exchange: { reply: string | null } | null;
  };
  expect(staleSamePage.swarm.posts).toEqual([{ seq: 10 }]);
  expect(staleSamePage.exchange).toMatchObject({ reply: "done" });
  // Equal head with an older stamp refuses too; an identical repeat and a
  // newer head still land with identity, as before.
  const staleStamp = restoreNarratorPage(prev, mk("<p>v2</p>", 10, "2025-12-31T00:00:00Z")) as unknown as { swarm: { posts: { seq: number }[] } };
  expect(staleStamp.swarm.posts).toEqual([{ seq: 10 }]);
  const repeat = mk("<p>v2</p>", 10, "2026-01-01T00:00:00Z", settled);
  expect(restoreNarratorPage(prev, repeat)).toBe(repeat);
  const newerHead = mk("<p>v2</p>", 11, "2025-12-31T00:00:00Z");
  expect(restoreNarratorPage(prev, newerHead)).toBe(newerHead);
});

test("shipped dirs carry only sources the plugin loads (no stray pack files)", () => {
  // package.json "files" ships whole directories (client/, server/, shared/),
  // so anything dropped there ships: an editor backup, an embed-art
  // temp/lock leftover, or a half-written export would reach every install
  // unchecked. An extension check alone let a stray `.ts` ride along (it
  // ends in an allowed extension), so pin the exact on-disk set per shipped
  // dir instead: a genuinely new file must widen this list deliberately, in
  // the same change, and then ships on purpose. assets/ is not shipped whole:
  // "files" names only the icon and screenshots paseo-plugin.json declares,
  // because the art PNGs and sheets.json under assets/art/ are regen inputs
  // already embedded as data URIs in server/art.ts — shipping them duplicated
  // ~716KB every install paid to unpack and discard. Their on-disk set is
  // pinned by the sheet tests below, not here.
  const { readdirSync, statSync } = require("node:fs") as typeof import("node:fs");
  const { basename: basenameOf, join } = require("node:path") as typeof import("node:path");
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
    );
  const shipped: Record<string, string[]> = {
    client: [
      "client/art.tsx",
      "client/board.tsx",
      "client/bits.tsx",
      "client/graph.tsx",
      "client/keys.ts",
      "client/markdown.ts",
      "client/members.tsx",
      "client/narrator.tsx",
      "client/overview.tsx",
      "client/raw.tsx",
      "client/rich.tsx",
      "client/screens.tsx",
      "client/stash.ts",
    ],
    server: [
      "server/agy-watch.ts",
      "server/agy.ts",
      "server/agysend.ts",
      "server/art.ts",
      "server/channels.ts",
      "server/gif.ts",
      "server/native.ts",
      "server/overview.ts",
      "server/paseo-watch.ts",
      "server/paseo.ts",
      "server/seen.ts",
      "server/timeline.ts",
      "server/timers.ts",
    ],
    shared: ["shared/cast.ts", "shared/narrator.ts", "shared/replay.ts", "shared/swarm.ts", "shared/tasks.ts"],
  };
  for (const [dir, expected] of Object.entries(shipped)) {
    // One walk per dir: the per-file checks and the exact-set compare read the
    // same list instead of re-walking the tree (and re-stat-ing via readdir).
    const files = walk(dir);
    for (const f of files) {
      // A dotfile passes the extension check below (`.evil-hidden.ts`
      // ends in .ts): `bun pm pack` packs it anyway (proved: a planted
      // server/.evil-hidden.ts and server/art.ts.tmp-123 both packed),
      // so name the dotfile case the extension check cannot see.
      expect(!basenameOf(f).startsWith("."), f).toBe(true);
      expect(f.endsWith(".ts") || f.endsWith(".tsx"), f).toBe(true);
      expect(statSync(f).isFile()).toBe(true);
    }
    expect(files.sort()).toEqual([...expected].sort());
  }
  // The shipped assets are exactly the icon and screenshots the plugin
  // manifest declares; every other file under assets/ stays in the repo
  // only (regen inputs), so a new screenshot must be named in both lists.
  const pkg = JSON.parse(require("node:fs").readFileSync("package.json", "utf8")) as { files: string[] };
  const manifest = JSON.parse(require("node:fs").readFileSync("paseo-plugin.json", "utf8")) as {
    icon: string;
    media: string[];
  };
  const shippedAssets = pkg.files.filter((f) => f.startsWith("assets/")).sort();
  expect(shippedAssets).toEqual([manifest.icon, ...manifest.media].sort());
  for (const f of shippedAssets) expect(statSync(f).isFile(), f).toBe(true);
  // `bun pm pack` has no .gitignore/.npmignore filter for whole-dir
  // "files" entries (proved by planting), so the negations are the only
  // line keeping embed-art leftovers, tarballs, backups and dotfiles
  // (incl. .DS_Store) out of a pack run between gate runs: pin them present.
  for (const negated of [
    "!server/art.ts.tmp-*",
    "!server/art.ts.lock*",
    "!**/*.tgz",
    "!**/*.bak",
    "!**/.*",
  ])
    expect(pkg.files, negated).toContain(negated);
});

// Installed-set check (§2): the walk above pins on-disk dirs, but the install
// rule is package.json "files" (whole client//server//shared/ dirs + named
// entries) — a new top-level "files" entry, or Bun packing files the walk
// does not name (dotfiles, .tgz leftovers), ships unchecked. Dry-run the
// pack into no tarball and pin its exact printed set to the declared
// deliverables: "files" entries expanded over their on-disk trees, plus the
// always-packed package.json/LICENSE/README.md. A name-pattern match alone
// would let other additions through; exact equality refuses them by name.
// --dry-run writes nothing; --ignore-scripts keeps lifecycle scripts out.
test("packed install set is exactly the declared deliverables", () => {
  const { readdirSync: readDir, statSync: stat } = require("node:fs") as typeof import("node:fs");
  const pkg = JSON.parse(require("node:fs").readFileSync("package.json", "utf8")) as { files: string[] };
  const declared = new Set<string>();
  for (const rawEntry of pkg.files) {
    // "files" may carry a glob (OVERVIEW.*.md): expand it over the tree
    // instead of stat-ing the pattern, or the declared set refuses a valid
    // pack. A pattern matching nothing declares nothing — the pack compare
    // below still refuses the drift by name.
    const entries = /[*?[]/.test(rawEntry) ? [...new Bun.Glob(rawEntry).scanSync({ cwd: process.cwd(), onlyFiles: false })] : [rawEntry];
    for (const raw of entries) {
      const entry = raw.replace(/\/+$/, "");
      if (stat(entry).isDirectory()) {
        const walkDir = (d: string): void => {
          for (const e of readDir(d, { withFileTypes: true })) {
            const p = `${d}/${e.name}`;
            if (e.isDirectory()) walkDir(p);
            else declared.add(p);
          }
        };
        walkDir(entry);
      } else {
        declared.add(entry);
      }
    }
  }
  for (const always of ["package.json", "LICENSE", "README.md"]) declared.add(always);
  // Pinned env like every other entry point: the tarball's gzip header,
  // entry mtimes and name order must not depend on the host that packs,
  // so two packs of the same tree diff identical (verified: bun pm pack
  // writes a fixed 1985-10-26 mtime and zero-mtime gzip header today,
  // but the stamp is the contract a future bun must keep honors here).
  const proc = Bun.spawnSync(["bun", "pm", "pack", "--dry-run", "--ignore-scripts"], {
    cwd: process.cwd(),
    env: { ...process.env, LC_ALL: "C", TZ: "UTC", SOURCE_DATE_EPOCH: process.env.SOURCE_DATE_EPOCH && /^[0-9]+$/.test(process.env.SOURCE_DATE_EPOCH) ? process.env.SOURCE_DATE_EPOCH : "0" },
  });
  expect(proc.exitCode, "bun pm pack --dry-run must exit 0").toBe(0);
  const out = new TextDecoder().decode(proc.stdout) + new TextDecoder().decode(proc.stderr);
  const packed = out
    .split("\n")
    .filter((l) => l.startsWith("packed "))
    .map((l) => l.trimEnd().split(/\s+/).at(-1) ?? "")
    .filter(Boolean)
    .sort();
  expect(packed.length, "pack dry-run printed no files — deciding nothing").toBeGreaterThan(0);
  expect(packed, "installed set drifted from declared deliverables (a new files entry or pack rule must widen this deliberately)").toEqual([...declared].sort());
  // Byte reproducibility (§1/§8): the dry-run above pins WHICH files ship;
  // two real packs under different SDE/TZ/locale must also pin the BYTES.
  // Bun hardcodes the tar/stamp today (proved: identical sha256 across
  // SDE, touched mtimes and a sleep), but that is Bun's current default,
  // not a repo contract — a future Bun honoring file mtimes/SDE would
  // silently make the shipped tarball host/time-dependent. Pack twice
  // into scratch destinations and require identical bytes, refused
  // (not vacuously green) when either pack writes nothing.
  const { createHash: sha256Of } = require("node:crypto") as typeof import("node:crypto");
  const { join: joinPath } = require("node:path") as typeof import("node:path");
  const { mkdirSync: mkDir, readFileSync: readBytes, readdirSync: listDir, rmSync: removeTree } = require("node:fs") as typeof import("node:fs");
  const packRoot = scratchRoot("pack-sde-");
  try {
    const packBytes = (label: string, extraEnv: Record<string, string>): string => {
      const dest = joinPath(packRoot, label);
      mkDir(dest, { recursive: true });
      const run = Bun.spawnSync(["bun", "pm", "pack", "--ignore-scripts", "--destination", dest], {
        cwd: process.cwd(),
        env: { ...process.env, LC_ALL: "C", TZ: "UTC", SOURCE_DATE_EPOCH: "0", ...extraEnv },
      });
      expect(run.exitCode, `bun pm pack (${label}) must exit 0`).toBe(0);
      const tarballs = listDir(dest).filter((n) => n.endsWith("tgz"));
      expect(tarballs.length, `bun pm pack (${label}) wrote no tarball — deciding nothing`).toBe(1);
      return sha256Of("sha256").update(readBytes(joinPath(dest, tarballs[0]!))).digest("hex");
    };
    const first = packBytes("a", {});
    const second = packBytes("b", { LC_ALL: "en_US.UTF-8", TZ: "Pacific/Kiritimati", SOURCE_DATE_EPOCH: "1700000000" });
    expect(first.length, "first pack hash empty — deciding nothing").toBeGreaterThan(0);
    expect(second, "two packs of the same tree under different SDE/TZ/locale differ — tarball bytes are host/time-dependent").toBe(first);
    // Modes are the one host variable Bun copies verbatim (proved: chmod
    // 0777/0600 on shipped files changed the tarball sha256 with identical
    // contents/SDE/locale), so the byte pin above is only a contract while
    // shipped modes stay at the tracked 0644 — a slice-art/mktemp 0600
    // publish or a umask-077 embed-art write would otherwise ship a
    // host-dependent tarball behind a green byte compare on a clean tree.
    // Pin every declared file's mode here, and pin the canonical pack entry
    // (scripts/pack.sh) refusing a non-0644 shipped file in a scratch copy.
    const { chmodSync: chmodPath, copyFileSync: copyOne, statSync: statMode } = require("node:fs") as typeof import("node:fs");
    for (const f of declared) {
      expect(statMode(f).mode & 0o777, `${f} mode is not 0644 — bun pm pack copies modes verbatim into the tarball`).toBe(0o644);
    }
    const copyRoot = joinPath(packRoot, "tree");
    mkDir(copyRoot, { recursive: true });
    const copyInto = (rel: string): void => {
      const src = joinPath(process.cwd(), rel);
      const dst = joinPath(copyRoot, rel);
      mkDir(joinPath(dst, ".."), { recursive: true });
      if (statMode(src).isDirectory()) {
        for (const n of listDir(src)) copyInto(`${rel}/${n}`);
      } else {
        copyOne(src, dst);
        chmodPath(dst, 0o644);
      }
    };
    for (const rel of ["package.json", "paseo-plugin.json", "LICENSE", "README.md", "OVERVIEW.md", "index.client.tsx", "index.server.ts", ".tool-versions", "client", "server", "shared", "assets", "scripts/pack.sh"]) copyInto(rel);
    chmodPath(joinPath(copyRoot, "scripts/pack.sh"), 0o755);
    const runPackSh = () => Bun.spawnSync(["bash", "scripts/pack.sh", "--destination", joinPath(packRoot, "via-sh")], {
      cwd: copyRoot,
      env: { ...process.env, LC_ALL: "C", TZ: "UTC", SOURCE_DATE_EPOCH: "0" },
    });
    const refused = runPackSh();
    expect(refused.exitCode, "pack.sh must accept an all-0644 shipped set").toBe(0);
    const viaSh = listDir(joinPath(packRoot, "via-sh")).filter((n) => n.endsWith("tgz"));
    expect(viaSh.length, "pack.sh wrote no tarball on an all-0644 tree — deciding nothing").toBe(1);
    expect(sha256Of("sha256").update(readBytes(joinPath(packRoot, "via-sh", viaSh[0]!))).digest("hex"), "pack.sh tarball differs from a direct bun pm pack of the same tree").toBe(first);
    chmodPath(joinPath(copyRoot, "index.server.ts"), 0o600);
    const badMode = runPackSh();
    expect(badMode.exitCode, "pack.sh must refuse a 0600 shipped file instead of packing its mode").not.toBe(0);
    expect(new TextDecoder().decode(badMode.stdout) + new TextDecoder().decode(badMode.stderr), "pack.sh refusal must name the offending file").toContain("index.server.ts");
    // Missing/symlinked shipped inputs and the OVERVIEW.*.md glob refused by
    // name (proved: each packed a silently incomplete/chmod-verbatim tarball
    // exit 0 before the pack.sh missing-input walk). Restore 0644 after the
    // mode lane so the refusal under test is the lane named, not the mode.
    chmodPath(joinPath(copyRoot, "index.server.ts"), 0o644);
    const { copyFileSync: restoreOne, rmSync: removeOne, symlinkSync: linkOne } = require("node:fs") as typeof import("node:fs");
    const expectPackRefusal = (label: string, named: string): void => {
      const run = runPackSh();
      expect(run.exitCode, `pack.sh must refuse ${label}`).not.toBe(0);
      expect(new TextDecoder().decode(run.stdout) + new TextDecoder().decode(run.stderr), `pack.sh refusal for ${label} must name the input`).toContain(named);
    };
    removeOne(joinPath(copyRoot, "LICENSE"));
    expectPackRefusal("a missing LICENSE", "LICENSE");
    restoreOne(joinPath(process.cwd(), "LICENSE"), joinPath(copyRoot, "LICENSE"));
    chmodPath(joinPath(copyRoot, "LICENSE"), 0o644);
    removeOne(joinPath(copyRoot, "client/graph.tsx"));
    linkOne(joinPath(copyRoot, "README.md"), joinPath(copyRoot, "client/graph.tsx"));
    expectPackRefusal("a symlinked shipped source", "client/graph.tsx");
    removeOne(joinPath(copyRoot, "client/graph.tsx"));
    restoreOne(joinPath(process.cwd(), "client/graph.tsx"), joinPath(copyRoot, "client/graph.tsx"));
    chmodPath(joinPath(copyRoot, "client/graph.tsx"), 0o644);
    restoreOne(joinPath(process.cwd(), "OVERVIEW.md"), joinPath(copyRoot, "OVERVIEW.fr.md"));
    chmodPath(joinPath(copyRoot, "OVERVIEW.fr.md"), 0o600);
    expectPackRefusal("a 0600 OVERVIEW glob file", "OVERVIEW.fr.md");
    chmodPath(joinPath(copyRoot, "OVERVIEW.fr.md"), 0o644);
    removeOne(joinPath(copyRoot, "OVERVIEW.fr.md"));
  } finally {
    removeTree(packRoot, { recursive: true, force: true });
  }
});

// Shipped raw PNGs must carry no volatile chunks: assets/icon.png ships verbatim
// (package.json "files" includes assets/, paseo-plugin.json names it as the icon),
// unlike assets/art/ sheets which embed-art.ts re-emits volatile-free. A tIME/tEXt
// date chunk (encoder wall-clock/host strings, as icon.png carried) makes the
// shipped artifact a function of when/where it was last re-encoded, not of its
// pixels \u2014 the same stamp slice-art.sh/embed-art.ts already exclude. Walk every
// shipped PNG (code-unit sorted, the embed-art contract) and refuse any volatile
// chunk by file and type.
test("shipped PNGs carry no volatile timestamps or text chunks", () => {
  const { readdirSync, readFileSync } = require("node:fs") as typeof import("node:fs");
  const { join } = require("node:path") as typeof import("node:path");
  const volatile = new Set(["tIME", "tEXt", "iTXt", "zTXt"]);
  const collect = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? collect(join(dir, e.name)) : [join(dir, e.name)]));
  const pngs = collect("assets").filter((f) => f.endsWith(".png")).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  // Exact on-disk set, not ">0": a dropped shipped PNG (or a stray new one
  // riding along unchecked for volatile chunks) previously passed on the
  // remaining files. The set is the manifest's icon+screenshots plus every
  // assets/art sheet the embeds halve from (sheets.json keys + beds) — a
  // genuinely new sheet widens this list deliberately, in the same change.
  const manifestPngs = JSON.parse(readFileSync("paseo-plugin.json", "utf8")) as { icon: string; media: string[] };
  const sheetNames = Object.keys(JSON.parse(readFileSync("assets/art/sheets.json", "utf8")) as Record<string, unknown>);
  const expectedPngs = [
    manifestPngs.icon,
    ...manifestPngs.media,
    ...sheetNames.map((n) => `assets/art/${n}.png`),
    ...Object.keys(BEDS).map((n) => `assets/art/${n}.png`),
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  // Deduped: a bed (camp/inn) is also a sheet source, so it appears once.
  expect(pngs, "shipped PNG set pinned: a dropped or stray PNG refuses here").toEqual([...new Set(expectedPngs)]);
  expect(pngs.length, "PNG walk is non-empty").toBeGreaterThan(0);
  for (const f of pngs) {
    const bytes = readFileSync(f) as Buffer;
    expect(bytes.subarray(0, 8).toString("hex"), f).toBe("89504e470d0a1a0a");
    for (let i = 8; i + 12 <= bytes.length; ) {
      const len = bytes.readUInt32BE(i);
      const type = bytes.toString("ascii", i + 4, i + 8);
      expect(volatile.has(type), `${f} carries volatile ${type} chunk`).toBe(false);
      i += 12 + len;
      if (type === "IEND") break;
    }
  }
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
// on (per-sheet data-URI chars: the always-sheet sum, the two backdrops, and
// the character-sheet range). Pin every unit by name, not a min/max or sum over
// the set: a min/max/sum verdict passed an interior sheet growing while the
// bounds and total held, so a resized sheet slipped a stale deferral figure
// silently; a new or resized sheet must fail here deliberately.
test("sheet sizes match the figures the deferral comments rest on", () => {
  const uri = (name: string) => ART[name]!.uri.length;
  const characterNames = [...CHARACTERS, "commander"].sort();
  expect(characterNames).toHaveLength(19);
  // Every character sheet listed: min 8,142 (monk) and max 13,494 (tamer)
  // are two of these units, not a substitute for listing the rest.
  expect(Object.fromEntries(characterNames.map((n) => [n, uri(n)]))).toEqual({
    alchemist: 10_646,
    automaton: 8_758,
    bard: 12_426,
    chef: 9_770,
    commander: 11_190,
    druid: 10_962,
    duelist: 10_142,
    engineer: 11_646,
    healer: 8_726,
    knight: 11_814,
    mage: 9_058,
    monk: 8_142,
    ninja: 9_810,
    pirate: 11_282,
    ranger: 9_646,
    rogue: 10_510,
    scholar: 11_050,
    slime: 9_818,
    tamer: 13_494,
  });
  // The always sheets listed separately (their sum, 4,472, is the figure the
  // screens.tsx comment restated; pinning the sum alone let either sheet grow
  // while the other shrank), and the two backdrops, by the same unit.
  expect(uri("bubbles")).toBe(2_270);
  expect(uri("campfire")).toBe(2_202);
  expect(BEDS.inn!.uri.length).toBe(56_518);
  expect(BEDS.camp!.uri.length).toBe(59_902);
  // Every ART/BEDS entry is accounted for: the 19 character sheets plus the
  // three non-character sheets, and nothing else ships.
  expect(Object.keys(ART).sort()).toEqual([...characterNames, "bubbles", "campfire", "chest"].sort());
  expect(Object.keys(BEDS).sort()).toEqual(["camp", "inn"]);
});

// The format cache bound is the figure client/bits.tsx FIFO eviction and
// this pin rest on. Every unit listed, not a whole-run ratio: reuse is proved
// per stamp by counting DateTimeFormat.format calls (a second fmtTime of the
// same stamp must not format again), and the bound by filling distinct stamps
// past the cap and showing the oldest era was evicted while the newest window
// stays resident. No timing verdict is taken here: a wall-time gate on this
// machine would pass/fail on load, not on the cache policy.
test("fmtTime cache reuses a stamp without reformatting and evicts oldest past the cap", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub)
  mock.module("@getpaseo/plugin/client", () => pluginClientStub)
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
  const { fmtTime } = await import("../client/bits");
  // Count format calls per stamp: wrap the prototype getter (Bun exposes
  // DateTimeFormat.prototype.format as an accessor, not a writable method).
  const probeFmt = new Intl.DateTimeFormat();
  const proto = Object.getPrototypeOf(probeFmt);
  const desc = Object.getOwnPropertyDescriptor(proto, "format")!;
  const origGet = desc.get!;
  let calls = 0;
  Object.defineProperty(proto, "format", {
    configurable: true,
    enumerable: false,
    get() {
      const f = origGet.call(this);
      return (...args: unknown[]) => { calls++; return (f as (...x: unknown[]) => string).apply(this, args); };
    },
  });
  try {
    const stamp = "2032-03-04 10:11:12";
    const first = fmtTime(stamp);
    const afterFirst = calls;
    expect(afterFirst).toBeGreaterThan(0);
    expect(fmtTime(stamp)).toBe(first);
    expect(calls).toBe(afterFirst);
    // Fill past the 4096 cap with distinct stamps, then show the newest window
    // is resident (no reformat) while the stamp that filled first was evicted
    // (reformats once). Counts, not wall time: the verdict cannot move with load.
    const filled: string[] = [];
    for (let i = 0; i < 4200; i++) {
      const s = `2032-03-04 11:${String(i % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.${i}`;
      filled.push(s);
      fmtTime(s);
    }
    const afterFill = calls;
    // Newest era resident: re-rendering the last stamps costs no format call.
    for (const s of filled.slice(-8)) expect(fmtTime(s)).toBe(fmtTime(s));
    expect(calls).toBe(afterFill);
    // Oldest era evicted: the first filled stamp reformats exactly once, then hits.
    const evicted = filled[0]!;
    const before = calls;
    fmtTime(evicted);
    expect(calls).toBe(before + 1);
    expect(fmtTime(evicted)).toBe(fmtTime(evicted));
    expect(calls).toBe(before + 1);
  } finally {
    Object.defineProperty(proto, "format", desc);
  }
});

// keep() must refuse a reply carrying a non-finite number (JSON.stringify
// writes it as null, so a nullable schema would recall a different value)
// while keeping a genuine null and an ordinary reply. The walk behind the
// Object.keys form in client/stash.ts is decided by this verdict, not by a
// speed figure: no interleaved base is kept in this repo.
test("stash keep refuses non-finite numbers, keeps genuine nulls", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub)
  mock.module("@getpaseo/plugin/client", () => pluginClientStub)
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
  const { keep, recall } = await import("../client/stash");
  const { z } = await import("zod");
  const data = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      get length() { return data.size; },
      key: (i: number) => [...data.keys()][i] ?? null,
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    },
  });
  try {
    const nullable = z.object({ n: z.number().nullable() });
    const counted = z.object({ n: z.number() });
    keep("bad-nan", { n: Number.NaN });
    expect(recall("bad-nan", nullable)).toBeUndefined();
    expect(data.has("paseo-swarm:last:bad-nan")).toBe(false);
    keep("bad-inf", { n: Number.POSITIVE_INFINITY });
    expect(recall("bad-inf", nullable)).toBeUndefined();
    keep("bad-neginf", { n: Number.NEGATIVE_INFINITY });
    expect(recall("bad-neginf", nullable)).toBeUndefined();
    // Nested non-finite: stringify mangles the inner slot to null too.
    keep("bad-nested", { n: 1, inner: { x: Number.NaN } });
    expect(data.has("paseo-swarm:last:bad-nested")).toBe(false);
    // A toJSON hook minting a non-finite number is seen by the walk, as
    // stringify's own traversal sees it.
    keep("bad-hook", { n: 1, toJSON: () => ({ n: Number.NaN }) });
    expect(data.has("paseo-swarm:last:bad-hook")).toBe(false);
    // Genuine nulls round-trip exactly and are kept.
    keep("good-null", { n: null });
    expect(recall("good-null", nullable)).toEqual({ n: null });
    keep("good", { n: 1 });
    expect(recall("good", counted)).toEqual({ n: 1 });
    // A string holding null-like bytes earns the walk but carries no mangled
    // slot: kept, byte for byte.
    keep("good-text", { n: 1, s: '":null,' });
    expect(data.get("paseo-swarm:last:good-text")).toContain('":null,');
  } finally {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

// waitFor sleepMs is a poll-rate bound, so an unvalidated sleep must refuse
// by name like timeoutMs: capped poll counts prove the busy-poll verdict
// (NaN/fractional sleep spun tens of thousands of polls per timeout before).
test("waitFor refuses an unvalidated sleepMs instead of busy-polling", async () => {
  const { waitFor } = await import("./scratch");
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 0.5, 1.5, 1e308, Number.MAX_SAFE_INTEGER]) {
    await expect(waitFor(() => false, 10, "sleep-bound", bad), String(bad)).rejects.toThrow("sleepMs must be finite");
  }
  await expect(waitFor(() => true, 0, "sleep-zero", 0)).resolves.toBeUndefined();
  await expect(waitFor(() => false, 20, "sleep-short", 2)).rejects.toThrow("timed out");
  // Exact poll counts, not wall-time bounds: drive the clock by hand
  // (performance.now stub + recorded Bun.sleep) so the poll count is a
  // deterministic work count on any load. waitFor reads performance.now()
  // once for the deadline and once per loop turn for the remaining bound,
  // and sleeps min(max(1,sleepMs), max(1,ceil(remaining))) per turn.
  // 25 ms timeout at 5 ms sleep: polls at 0 (first read), then 5,10,15,20,25
  // plus the capped final-sleep deadline poll at 25 = 7 polls, 5 sleeps of 5.
  // At 0 ms sleep the 1 ms floor gives polls at 0,1,...,25 plus that deadline
  // poll = 27 polls, 25 sleeps of 1. A dropped floor or cap spins
  // unbounded polls inside one timeout and fails here by count, never by
  // wall time on a loaded runner. No busy-poll rate figure is claimed;
  // the exact counts below are the verdict. The stubbed clock advances only by the recorded sleeps, so neither lane
  // can false-fail on load and neither can pass a busy-poll regression.
  const realPerformance = Object.getOwnPropertyDescriptor(globalThis, "performance");
  const realSleep = Bun.sleep;
  let fakeNow = 0;
  let sleeps: number[] = [];
  Object.defineProperty(globalThis, "performance", {
    value: { now: () => fakeNow },
    configurable: true,
  });
  Bun.sleep = (async (ms: number) => { sleeps.push(ms); fakeNow += ms; }) as typeof Bun.sleep;
  try {
    let polls = 0;
    fakeNow = 0; sleeps = [];
    await expect(waitFor(() => { polls++; return false; }, 25, "sleep-poll-rate", 5)).rejects.toThrow("timed out");
    expect(polls).toBe(7);
    expect(sleeps).toEqual([5, 5, 5, 5, 5]);
    let zeroPolls = 0;
    fakeNow = 0; sleeps = [];
    await expect(waitFor(() => { zeroPolls++; return false; }, 25, "sleep-zero-rate", 0)).rejects.toThrow("timed out");
    expect(zeroPolls).toBe(27);
    expect(sleeps).toEqual(Array.from({ length: 25 }, () => 1));
  } finally {
    Bun.sleep = realSleep;
    if (realPerformance) Object.defineProperty(globalThis, "performance", realPerformance);
    else delete (globalThis as { performance?: unknown }).performance;
  }
});
// Replay effect cycle: cleanup invalidates only the timer generation, leaving
// the deadline record published, so the next setup resumes the in-flight step
// on its original deadline and a dequeued callback is dropped. Publishing the
// record as both deadline and generation made every identity-only re-run
// (live-stream update) re-arm a full delay, starving playback forever.
test("ReplayBar cycle: cleanup drops the stale callback but keeps the deadline for resume", async () => {
  const { replayStepArm } = await import("../client/graph");
  // The prod cycle inline (ReplayBar effect): cleanup drops the stale callback
  // (generation identity), setup re-arms via replayStepArm on the kept record.
  const cycle = (
    state: { readonly record: ReturnType<typeof replayStepArm>["record"]; readonly generation: object | null },
    staleGeneration: object | null,
    at: number,
    now: number,
    stepDelayMs: number,
  ) => {
    const dropped = staleGeneration !== null && staleGeneration === state.generation;
    const armed = replayStepArm(state.record, at, now, stepDelayMs);
    return { record: armed.record, generation: {}, timeoutMs: armed.timeoutMs, dropped };
  };

  const generation: object = {};
  const before = { record: replayStepArm(null, 0, 1000, 800).record, generation };
  const cycled = cycle(before, generation, 0, 1300, 800);
  expect(cycled.dropped).toBe(true);
  expect(cycled.timeoutMs).toBe(500);
  expect(cycled.generation).not.toBe(generation);
  expect(cycle(before, {}, 0, 1300, 800).dropped).toBe(false);
  // Steady stream: updates every 100ms never move the 800ms deadline.
  let state = { record: replayStepArm(null, 0, 0, 800).record, generation: {} as object };
  for (let t = 100; t < 800; t += 100) {
    const next = cycle(state, state.generation, 0, t, 800);
    expect(next.dropped).toBe(true);
    expect(next.timeoutMs).toBe(800 - t);
    state = { record: next.record, generation: next.generation };
  }
});

// isWsCode must be exactly the JS \s set, not \s minus U+2028/U+2029: board
// text reaches stripChannelTag/endsWithQuestion carrying those separators
// (JSON \u2028 escapes in board.jsonl), and the \s forms those replaced
// stripped them. Excluding them left a "[channel] hi" tag unstripped
// and a "do it?" reply reading as no question (no Needs-you badge).
// Every whitespace code point is pinned through both consumers, plus the
// JSON gate above keeps its narrower verdict (only those four parse).
test("agy whitespace consumers strip U+2028/U+2029 like the \\s forms did", () => {
  const conv = "11111111-1111-4111-8111-111111111111";
  const members = JSON.stringify({
    members: { lead: { role: "Coordinator", conversation_id: conv }, w: { role: "worker" } },
  });
  const board = (text: unknown) =>
    JSON.stringify({ seq: 1, agent: "lead", text, control: { op: "post" } }) + "\n";
  const idleRun = () => ({ idle: true, alert: null, activity: "" }) as never;
  for (const sep of [" ", " ", " ", " ", "　", "﻿", "\t", "\n", " ", "\r"]) {
    // Control text after "[channel]" + separator: stripped for every \s char.
    const tagged = parseAgySwarm("agy:x", members, board(`[channel]${sep}hi`), idleRun);
    expect(tagged?.controls[0]?.text, `sep U+${sep.charCodeAt(0).toString(16)}`).toBe("hi");
    // Coordinator's last post ending "?<sep>" asks the user: Needs-you badge.
    // (A plain post, not a control line, so it lands in member.last.)
    const plain = JSON.stringify({ seq: 1, agent: "lead", text: `do it?${sep}` }) + "\n";
    const asked = parseAgySwarm("agy:x", members, plain, idleRun);
    expect(asked?.members.find((m) => m.name === "lead")?.needsYou, `sep U+${sep.charCodeAt(0).toString(16)}`).toBe(true);
  }
  // No question mark before the separator: still not a question.
  const plain2 = JSON.stringify({ seq: 1, agent: "lead", text: "do it " }) + "\n";
  expect(parseAgySwarm("agy:x", members, plain2, idleRun)?.members.find((m) => m.name === "lead")?.needsYou).toBe(false);
});

// mergeTail persists its result as the held history (paseo-watch fetchTimeline),
// so the returned array must be owned by the caller of the next splice, not
// aliased to the page buffer that produced it: a reused/mutated page array
// would rewrite held entries, shifting every later post number.
test("mergeTail result is a copy: mutating the page afterwards cannot rewrite held entries", () => {
  const e = (n: number) => ({ item: n, seqStart: n, seqEnd: n });
  const tailEntries = [e(1), e(2)];
  const whole = mergeTail(undefined, { epoch: "a", hasOlder: false, startCursor: null, entries: tailEntries });
  expect(whole).not.toBe(tailEntries);
  expect(whole?.map((x) => x.seqStart)).toEqual([1, 2]);
  tailEntries.push(e(3));
  expect(whole?.map((x) => x.seqStart)).toEqual([1, 2]);
  // Splice paths copy too: the held list must not alias the result.
  const heldEntries = [e(1)];
  const spliced = mergeTail(
    { epoch: "a", entries: heldEntries },
    { epoch: "a", hasOlder: true, startCursor: null, entries: [e(2)] },
  );
  expect(spliced).not.toBe(heldEntries);
  heldEntries.push(e(9));
  expect(spliced?.map((x) => x.seqStart)).toEqual([1, 2]);
  // The cut path (tail replaces held from its start) copies the kept prefix:
  // mutating the held list afterwards cannot rewrite the spliced result.
  const cutHeld = [e(1), e(2), e(3)];
  const cut = mergeTail(
    { epoch: "a", entries: cutHeld },
    { epoch: "a", hasOlder: true, startCursor: null, entries: [e(3)] },
  );
  expect(cut).not.toBe(cutHeld);
  cutHeld.push(e(9));
  expect(cut?.map((x) => x.seqStart)).toEqual([1, 2, 3]);
});

// Held entries must not alias producer page objects: a producer mutating
// an entry seq field after handing it over rewrites held identity under
// the next splice. Every persist path copies the objects it keeps.
test("mergeTail held entries are copies: producer mutation cannot rewrite held seq identity", () => {
  const e = (n: number) => ({ item: n, seqStart: n, seqEnd: n });
  const pageEntry = e(1);
  const page = [pageEntry, e(2)];
  const whole = mergeTail(undefined, { epoch: "a", hasOlder: false, startCursor: null, entries: page });
  expect(whole?.[0]).not.toBe(pageEntry);
  pageEntry.seqStart = 50;
  page[1]!.seqStart = 51;
  expect(whole?.map((x) => x.seqStart)).toEqual([1, 2]);
  const joined = mergeTail({ epoch: "a", entries: whole! }, { epoch: "a", hasOlder: true, startCursor: null, entries: [e(3)] });
  expect(joined?.map((x) => x.seqStart)).toEqual([1, 2, 3]);
  // Held-side objects copy on splice paths too (append and cut): mutating a
  // held entry's seq after the merge must not rewrite the persisted result,
  // or the next splice reads a board identity the producer rewrote.
  const heldAppend = [e(1), e(2)];
  const appended = mergeTail({ epoch: "a", entries: heldAppend }, { epoch: "a", hasOlder: true, startCursor: null, entries: [e(3)] });
  expect(appended?.[0]).not.toBe(heldAppend[0]);
  heldAppend[0]!.seqStart = 99;
  heldAppend[1]!.seqEnd = 99;
  expect(appended?.map((x) => [x.seqStart, x.seqEnd])).toEqual([[1, 1], [2, 2], [3, 3]]);
  const heldCut = [e(1), e(2), e(3)];
  const cut = mergeTail({ epoch: "a", entries: heldCut }, { epoch: "a", hasOlder: true, startCursor: null, entries: [{ item: "grown" as unknown, seqStart: 3, seqEnd: 5 }] });
  expect(cut?.[0]).not.toBe(heldCut[0]);
  heldCut[0]!.seqStart = 99;
  expect(cut?.map((x) => x.seqStart)).toEqual([1, 2, 3]);
  const tailEntry = e(2);
  const spliced = mergeTail({ epoch: "a", entries: [e(1)] }, { epoch: "a", hasOlder: true, startCursor: null, entries: [tailEntry] });
  expect(spliced?.[1]).not.toBe(tailEntry);
  tailEntry.seqStart = 99;
  expect(spliced?.map((x) => x.seqStart)).toEqual([1, 2]);
  const z0 = { item: 0, seqStart: 0, seqEnd: -0 };
  const neg = mergeTail(undefined, { epoch: "a", hasOlder: false, startCursor: null, entries: [z0, { item: 1, seqStart: -0 + 1, seqEnd: 1 }] });
  expect(neg?.[0]).not.toBe(z0);
  z0.seqStart = 77;
  expect(neg?.map((x) => x.seqStart)).toEqual([0, 1]);
});

test("scratch tracked roots survive a sibling sweepScratch", async () => {
  const { existsSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { clearRoots } = await import("./scratch");
  const roots: string[] = [];
  const live = trackedRoot(roots, "probe-live-");
  writeFileSync(join(live, "keep.txt"), "hi");
  sweepScratch();
  expect(existsSync(join(live, "keep.txt"))).toBe(true);
  expect(claimScratch(live)).toBe(false);
  const bare = scratchRoot("probe-bare-");
  expect(claimScratch(bare)).toBe(true);
  expect(claimScratch(bare)).toBe(false);
  expect(claimScratch("/definitely-not-a-scratch-dir")).toBe(false);
  sweepScratch();
  expect(existsSync(bare)).toBe(true);
  clearRoots(roots);
  expect(existsSync(live)).toBe(false);
  rmSync(bare, { recursive: true, force: true });
});

// lcg's named recurrence (seed * 1103515245 + 12345, low 32 bits exact via
// Math.imul) is the fixture contract every fuzz case above rests on: a plain
// double product rounds past 2^53 and drifts. Pin the first draws per seed
// against the exact integer recurrence computed with BigInt, and the seed
// folding (negative/fractional/unsafe seeds read as their uint32 fold).
test("lcg draws match the exact BigInt recurrence, seeds folded to uint32", () => {
  const ref = (start: number, n: number): number[] => {
    let s = BigInt(start >>> 0);
    const out: number[] = [];
    for (let i = 0; i < n; i++) {
      s = (s * 1103515245n + 12345n) & 0x7fffffffn;
      out.push(Number(s));
    }
    return out;
  };
  for (const seed of [0, 1, 42, 0x5eed, 0xffffffff, -1, 1.5, 2 ** 53]) {
    const next = lcg(seed);
    expect(Array.from({ length: 8 }, () => next()), `seed ${seed}`).toEqual(ref(seed, 8));
  }
  // Folding is exact: -1 and 1.5 draw the same stream as their uint32 folds.
  expect(lcg(-1)()).toBe(lcg(0xffffffff)());
  expect(lcg(1.5)()).toBe(lcg(1)());
});

// agy reads decode only buf[0..off): a file that shrinks under the read (concurrent
// writer) delivers fewer bytes than fstat promised, and the returned text is a torn
// prefix, not the file. readTailOf claimed `truncated` from the fstat size alone,
// so that torn prefix read as a whole file (a shrunk read returned truncated:false
// with partial/empty text) — a verdict the bytes never earned. Plant the short read
// (zero bytes after the first) through the fs module seam in a child process (so
// the mock cannot leak into sibling suites sharing this process) and pin the
// honest flag, plus the clean-read control beside it. (readHeadOfVerified carries
// the matching bytesRead check; its listing gate reads members+view first, so the
// same plant cannot reach its file read without also tearing the gate it reads
// through.)
test("agy short reads flag truncated instead of claiming the whole file", async () => {
  const { mkdirSync, writeFileSync, rmSync, existsSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { scratchRoot, sweepScratch } = await import("./scratch");
  const root = scratchRoot("shortread-");
  const conv = "1b4e28ba-2fa1-11d2-883f-0016d3cca427";
  const dir = join(root, "antigravity", "brain", conv, ".system_generated", "swarm");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "members.json"), '{"members":{}}');
  writeFileSync(join(dir, "board.jsonl"), '{"seq":1}\n');
  writeFileSync(join(dir, "view.json"), '{"attention":[]}');
  try {
    // Control: clean reads are whole files, untruncated.
    const clean = await import("../server/agy");
    expect(clean.agyRawFiles(`agy:antigravity:${conv}`, root).map((f) => [f.name, f.truncated])).toEqual([
      ["members.json", false],
      ["board.jsonl", false],
      ["view.json", false],
    ]);
    const repoRoot = join(import.meta.dir, "..");
    const child = [
      'const { mock } = await import("bun:test");',
      'const real = await import("node:fs");',
      "let reads = 0;",
      'mock.module("node:fs", () => ({',
      "  ...real,",
      "  readSync: (...args) => {",
      "    reads++;",
      "    if (reads > 1) return 0;",
      "    return real.readSync(...args);",
      "  },",
      "}));",
      `const planted = await import(${JSON.stringify(join(repoRoot, "server/agy.ts"))});`,
      `const raw = planted.agyRawFiles(${JSON.stringify(`agy:antigravity:${conv}`)}, ${JSON.stringify(root)});`,
      "console.log(JSON.stringify(raw.map((f) => [f.name, f.truncated])));",
    ].join("\n");
    const proc = Bun.spawn(["bun", "-e", child], { cwd: repoRoot, stdout: "pipe", stderr: "pipe" });
    const [code, stderr, stdout] = await Promise.all([
      proc.exited,
      new Response(proc.stderr).text(),
      new Response(proc.stdout).text(),
    ]);
    expect(code, stderr).toBe(0);
    expect(stdout.trim()).toBe(JSON.stringify([["members.json", true], ["board.jsonl", true], ["view.json", true]]));
    expect(existsSync(root)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
    sweepScratch();
  }
});

// A second stop signal during the gate's cleanup must not abandon its steps:
// the INT/TERM/HUP/QUIT traps run stop_steps; exit, and bash interrupts the
// poll loop for the trap. The nested stop returned at once via
// stop_group_active and the nested exit released the gate lock with every
// unreaped group — TERM-trapped steps included — still alive writing verdict
// artifacts the next gate races (reproduced: gate exited, three fake steps
// alive). The reap functions now mask those signals while stopping, so the
// second signal is discarded and the bounded KILL escalation ends each group.
test("gate stop masking: a second signal mid-cleanup cannot orphan TERM-trapped steps", async () => {
  const { readFileSync, writeFileSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { scratchRoot, sweepScratch } = await import("./scratch");
  const root = scratchRoot("stopmask-");
  try {
    const gate = [
      "stop_group() {",
      '  local p="$1" tries=0 reaper="" alive',
      '  [ -n "$p" ] || return 0',
      '  [ -n "${stop_group_active:-}" ] && return 0',
      "  trap '' INT TERM HUP QUIT",
      "  stop_group_active=1",
      '  kill -TERM -- "-$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null || true',
      '  (wait "$p" 2>/dev/null) &',
      "  reaper=$!",
      '  while [ "$tries" -lt 40 ]; do',
      "    alive=0",
      '    if kill -0 -- "-$p" 2>/dev/null; then alive=1; fi',
      '    [ "$alive" = 0 ] && break',
      "    tries=$((tries + 1))",
      '    if [ "$tries" = 20 ]; then',
      '      kill -KILL -- "-$p" 2>/dev/null || kill -KILL "$p" 2>/dev/null || true',
      "    fi",
      "    sleep 0.1 2>/dev/null || sleep 1",
      "  done",
      '  kill "$reaper" 2>/dev/null || true',
      '  wait "$reaper" 2>/dev/null || true',
      '  stop_group_active=""',
      "}",
      'stop_steps() { stop_group "$regen_pid"; stop_group "$tsc_pid"; stop_group "$test_pid"; stop_group "$shell_pid"; }',
      'regen_pid=""; tsc_pid=""; test_pid=""; shell_pid=""',
      "trap 'stop_steps; exit 143' TERM",
      "trap 'stop_steps; exit 130' INT",
      "set -m",
      "{ trap '' TERM; sleep 30; } &",
      "regen_pid=$!",
      "{ trap '' TERM; sleep 30; } &",
      "tsc_pid=$!",
      "{ trap '' TERM; sleep 30; } &",
      "test_pid=$!",
      "set +m",
      `printf 'gatepid=%s regen=%s tsc=%s test=%s\\n' "$$" "$regen_pid" "$tsc_pid" "$test_pid" > ${JSON.stringify(join(root, "pids.txt"))}`,
      'wait "$tsc_pid" 2>/dev/null',
      'wait "$test_pid" 2>/dev/null',
      "echo gate-normal-exit",
    ].join("\n");
    // Pin the real script's shape beside the harness: both reap paths mask.
    const script = readFileSync("scripts/check.sh", "utf8");
    expect(script.split("trap '' INT TERM HUP QUIT").length - 1).toBe(2);
    writeFileSync(join(root, "gate.sh"), gate);
    const proc = Bun.spawn(["bash", join(root, "gate.sh")], { stdout: "pipe", stderr: "pipe" });
    let pids = "";
    // Monotonic wall properly bounds the wait (scratch.ts waitFor form): a
    // fixed poll count of 50 sleeps shrinks its window under load as each
    // sleep overshoots, so a slow fake-gate start false-failed a reaping gate.
    const pidsDeadline = performance.now() + 5000;
    while (!pids && performance.now() < pidsDeadline) {
      await Bun.sleep(20);
      try { pids = readFileSync(join(root, "pids.txt"), "utf8").trim(); } catch { /* not yet */ }
    }
    expect(pids, "gate harness publishes its step pids").not.toBe("");
    const pidOf = (k: string) => Number(pids.match(new RegExp(`${k}=(\\d+)`))?.[1]);
    const gatePid = pidOf("gatepid"), regenPid = pidOf("regen"), tscPid = pidOf("tsc"), testPid = pidOf("test");
    // A missing field reads NaN, and kill(NaN, 0) throws into alive()=false: the reap
    // verdict below would pass vacuously without any pid ever being reaped.
    expect([gatePid, regenPid, tscPid, testPid].every((p) => Number.isSafeInteger(p) && p > 0), "every step pid published").toBe(true);
    const alive = (p: number) => { try { process.kill(p, 0); return true; } catch { return false; } };
    try {
      process.kill(gatePid, "SIGTERM");
      await Bun.sleep(300);
      process.kill(gatePid, "SIGTERM");
      // Monotonic deadline (performance.now), as in scratch.ts waitFor: a backwards
      // wall-clock step would recede a Date.now() deadline by the whole step and
      // poll ~forever instead of refusing, and a forward step would expire the
      // wait at once and false-fail a gate still reaping its steps.
      const deadline = performance.now() + 8000;
      while ((alive(gatePid) || alive(regenPid) || alive(tscPid) || alive(testPid)) && performance.now() < deadline) await Bun.sleep(50);
      expect([gatePid, regenPid, tscPid, testPid].every((p) => !alive(p))).toBe(true);
    } finally {
      for (const p of [regenPid, tscPid, testPid, gatePid]) { try { process.kill(p, "SIGKILL"); } catch { /* gone */ } }
      await proc.exited.catch(() => {});
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    sweepScratch();
  }
}, 30_000);

// agy isWsCode is a hand-enumerated JS \s set feeding stripChannelTag and
// endsWithQuestion; the named-separator test above pins a hand list that
// omits U+2000..U+2009/U+202F (and edges), so dropping one constant or
// widening 0x2000..0x200a by one passed every test while a "[channel]<sep>hi"
// tag or trailing "?<sep>" silently flipped. Pin every \s code point positive
// on both consumers (LF excluded: it is a board-line break, not tag text)
// and the code point just outside each range/singleton negative, against /\s/
// itself. Non-\s after "[channel]" must stay: tag stripped if present only
// when a \s follows it.
test("agy isWsCode consumers match JS \\s on every code point and its edges", () => {
  const whitespace: number[] = [];
  for (let cp = 0; cp < 0x10000; cp++) if (/\s/.test(String.fromCharCode(cp))) whitespace.push(cp);
  expect(whitespace.length).toBe(25);
  const conv = "11111111-1111-4111-8111-111111111111";
  const members = JSON.stringify({
    members: { lead: { role: "Coordinator", conversation_id: conv }, w: { role: "worker" } },
  });
  const board = (text: unknown) =>
    JSON.stringify({ seq: 1, agent: "lead", text, control: { op: "post" } }) + "\n";
  const idleRun = () => ({ idle: true, alert: null, activity: "" }) as never;
  let checked = 0;
  for (const cp of whitespace) {
    const sep = String.fromCharCode(cp);
    // LF (0x0a) splits board lines, so it is graded by the JSON gate above, not a tag.
    if (cp !== 0x0a) {
      const tagged = parseAgySwarm("agy:x", members, board(`[channel]${sep}hi`), idleRun);
      expect(tagged?.controls[0]?.text, `tag U+${cp.toString(16)}`).toBe("hi");
      checked++;
    }
    const plain = JSON.stringify({ seq: 1, agent: "lead", text: `do it?${sep}` }) + "\n";
    const asked = parseAgySwarm("agy:x", members, plain, idleRun);
    expect(asked?.members.find((m) => m.name === "lead")?.needsYou, `question U+${cp.toString(16)}`).toBe(true);
    checked++;
  }
  // One past each edge plus usual impostors. After "[channel]" the tag is
  // still stripped (stripChannelTag drops the literal prefix, then only \s),
  // so a non-\s separator survives at the head of the text; a trailing
  // non-\s after "?" is not whitespace, so "do it?<sep>" is not a question.
  const edges = [0x08, 0x0e, 0x85, 0xa1, 0x167f, 0x1681, 0x200b, 0x2027, 0x2030, 0x205e, 0x2060, 0x2fff, 0x3001, 0xfefe];
  for (const cp of edges) {
    expect(/\s/.test(String.fromCharCode(cp))).toBe(false);
    const sep = String.fromCharCode(cp);
    const tagged = parseAgySwarm("agy:x", members, board(`[channel]${sep}hi`), idleRun);
    expect(tagged?.controls[0]?.text, `tag-neg U+${cp.toString(16)}`).toBe(`${sep}hi`);
    const plain = JSON.stringify({ seq: 1, agent: "lead", text: `do it?${sep}` }) + "\n";
    const asked = parseAgySwarm("agy:x", members, plain, idleRun);
    expect(asked?.members.find((m) => m.name === "lead")?.needsYou, `question-neg U+${cp.toString(16)}`).toBe(false);
    checked += 2;
  }
  expect(checked).toBe(24 + 25 + 2 * edges.length);
});

// mentionsOf's fast path tokenises the original text and falls back to a
// whole-text lowercase only when a non-ASCII neighbour folds to a name char
// (Kelvin U+212A -> "k") or U+0130 -> "i"+U+0307 changes length. The fixed
// per-needle cases in server.test.ts use ASCII/dotted/accented names only, so
// those two fallback lanes were never compared against the naive lowered
// reference: dropping the Kelvin bailout would read "@k" from Kelvin-adjacent
// text or miss a Kelvin-spelt mention while every ASCII case still passed.
// Pin both lanes against that reference, with exact reach counts.
test("mentionsOf Kelvin and dotted-I fallback lanes match the lowered reference", () => {
  const NAME_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
  const isNameChar = (ch: string | undefined): boolean => ch !== undefined && ch.length === 1 && NAME_CHARS.includes(ch);
  const refMentions = (text: string, names: readonly string[], from: string): { to: string[]; all: boolean } => {
    if (!text.includes("@")) return { to: [], all: false };
    const lower = text.toLowerCase();
    const named = (needle: string): boolean => {
      for (let i = lower.indexOf(needle); i >= 0; i = lower.indexOf(needle, i + 1)) {
        if (!isNameChar(lower[i - 1]) && !isNameChar(lower[i + needle.length])) return true;
      }
      return false;
    };
    const to: string[] = [];
    for (const n of names) {
      if (n === from) continue;
      const needle = `@${n.toLowerCase()}`;
      const pre = /^(.+)-\d+$/.test(n) ? `@${n.replace(/-\d+$/, "").toLowerCase()}` : null;
      if (named(needle) || (pre !== null && pre !== needle && named(pre))) to.push(n);
    }
    return { to, all: named("@all") };
  };
  const names = ["k", "parser", "parser-2", "i", "caf\u00e9", "a.b"];
  const K = "\u212a"; // KELVIN SIGN: lowercases to ASCII "k", a name char.
  const I = "\u0130"; // LATIN CAPITAL LETTER I WITH DOT ABOVE: lowercases to "i"+U+0307.
  const texts = [
    "@k", `@${K}`, `${K}@parser`, `${I}@parser`, `x${K}@parser`,
    `@parser${K}`, `@parser${I}`, `@${I}`, `@parser-2${K}`,
    `${K}@k`, `@K${K}`, `@${K}ab`, `a${K}@parser`, `@parser${K}-2`,
    "@caf\u00e9", "@CAF\u00c9", "@a.b", "@A.B",
  ];
  let compared = 0;
  let kelvinReached = 0;
  let dottedIReached = 0;
  let hits = 0;
  for (const text of texts) {
    const got = mentionsOf(text, names, "x");
    expect(got, `text ${text}`).toEqual(refMentions(text, names, "x"));
    compared++;
    if (text.includes(K)) kelvinReached++;
    if (text.includes(I)) dottedIReached++;
    if (got.to.length > 0) hits++;
  }
  expect(compared).toBe(texts.length);
  expect(kelvinReached).toBe(10);
  expect(dottedIReached).toBe(3);
  // Exact hit count, not >0: a >0 verdict passes a regression that drops seven
  // of the eight hitting texts (only "@k" left hitting), so the non-vacuity
  // count owes the same exactness as compared/kelvinReached/dottedIReached.
  expect(hits).toBe(8);
  // Sentinels the reference itself must earn, so a reference drift fails here too.
  expect(refMentions(`@${K}`, names, "x")).toEqual({ to: ["k"], all: false });
  expect(refMentions(`${K}@parser`, names, "x").to).toEqual([]);
  expect(refMentions(`@${I}`, names, "x")).toEqual({ to: ["i"], all: false });
});

// codeBody's CRLF branch is a hand fast path over the old
// replace(/\r\n/g,"\n")+split reference. tests/markdown.test.ts pins six
// CRLF fence shapes, but the trailing-CR lanes it decides (a CR as the last
// body char before a closing fence vs at EOF unclosed, a lone CR line) turn
// on `closed` and the seg.charCodeAt(last) test: flipping either strips a
// literal trailing CR or keeps a CRLF one, and no named case separated them.
// Pin the boundary lanes explicitly against that reference.
test("parseMarkdown codeBody trailing-CR lanes match the CRLF reference", async () => {
  const { parseMarkdown } = await import("../client/markdown");
  const reference = (text: string): string => {
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    const body: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      if ((lines[i] ?? "").trimStart().startsWith("```")) {
        for (i++; i < lines.length && !(lines[i] ?? "").trimStart().startsWith("```"); i++) body.push(lines[i] ?? "");
        break;
      }
    }
    return body.join("\n");
  };
  const inputs = [
    "```\na\r\n```",
    "```\na\r",
    "```\n\r\n```",
    "```\n\r",
    "```\na\nb\r\n```",
    "```\na\nb\r",
    "```\na\r\n\r\n```",
    "```\n\rx\n```",
    // Earlier CRLF forces the slow branch; the trailing lone CR is literal
    // at EOF (unclosed) but stripped before a closing fence (closed).
    "```\na\r\nb\r",
    "```\na\r\nb\r\n```",
  ];
  for (const input of inputs) {
    const got = parseMarkdown(input).find((b) => b.kind === "code");
    expect(got?.kind === "code" ? got.text : undefined, `input ${input}`).toBe(reference(input));
  }
  // Sentinels: closed strips the CRLF CR, unclosed at EOF keeps a lone CR.
  expect(reference("```\na\r\n```")).toBe("a");
  expect(reference("```\na\r")).toBe("a\r");
});

// mergeTail's binary-search cut reads tailEntries[0].seqStart and held
// seqStarts after checkedEntries normalises -0 to 0. tests/timeline.test.ts
// pins the cut against a filter reference on generated histories, but those
// histories carry no -0 seqs (its -0 cases live in server.test.ts, which
// never reaches a mid binary-search cut: whole-replace and pure-append
// only), and its reference compares seqStarts only, so a cut landing one
// entry late (keeping the stale held row) or an unnormalised -0 seqEnd
// rides through. Pin the mid cut by item identity and -0 normalisation on
// both seq fields here, in the scoped file.
test("mergeTail binary-search cut keeps the right items and normalises -0 seq ends", () => {
  const e = (seqStart: number, item: unknown, seqEnd: number = seqStart) => ({ item, seqStart, seqEnd });
  const cut = mergeTail(
    { epoch: "a", entries: [e(0, "h0"), e(1, "h1"), e(2, "h2old")] },
    { epoch: "a", hasOlder: true, startCursor: null, entries: [e(2, "t2new"), e(3, "t3")] },
  );
  expect(cut?.map((x) => x.item)).toEqual(["h0", "h1", "t2new", "t3"]);
  const negZero = mergeTail(undefined, {
    epoch: "a", hasOlder: false, startCursor: null,
    entries: [e(0, 1, -0), e(1, 2)],
  });
  expect(negZero?.map((x) => Object.is(x.seqEnd, -0))).toEqual([false, false]);
  expect(negZero?.map((x) => x.seqEnd)).toEqual([0, 1]);
  // A -0 held start joining a 0 tail: normalised 0 replaces 0 (filter
  // reference keeps no held row at seqStart 0), never a duplicate 0 row.
  const joined = mergeTail(
    { epoch: "a", entries: [e(-0, "held0")] },
    { epoch: "a", hasOlder: true, startCursor: null, entries: [e(0, "tail0")] },
  );
  expect(joined?.map((x) => x.item)).toEqual(["tail0"]);
  expect(joined?.map((x) => Object.is(x.seqStart, -0))).toEqual([false]);
});

// alertFromTranscript's age guard rejected non-finite ages (Infinity settled a failed
// step instantly) but a finite absurd age (1e308, 2^53) settled it the same way: both
// are a corrupt clock diff, not an elapsed time. Ages past MAX_SAFE_INTEGER read as 0
// (unsettled); fractional ages stay valid because inspect derives age from fractional
// fs mtimeMs, and a safe-range age still settles.
// publish_shell_verdict renamed the private shellcheck trio onto the fixed
// verdict names with `mv ... || true`: a failed rename fell through to the
// fixed shellcheck.rc, which still held the previous run's rc, so a failing
// shellcheck read as the old 0 and the gate passed shell unchecked. The
// publish must refuse instead, and the caller must exit on that refusal
// rather than read either path as this run's verdict.
test("gate shellcheck publish refuses a failed rename instead of reading a stale rc", async () => {
  const { readFileSync } = await import("node:fs");
  const script = readFileSync("scripts/check.sh", "utf8");
  const start = script.indexOf("publish_shell_verdict() {");
  expect(start).toBeGreaterThanOrEqual(0);
  const body = script.slice(start, script.indexOf("\n}\n", start));
  expect(body).not.toContain("|| true\n");
  expect(body.match(/mv -f[^\n]*\|\| true/g)).toBeNull();
  expect(body).toContain("return 1");
  expect(script).toContain("if ! publish_shell_verdict; then");
});

test("alertFromTranscript: absurd finite ages do not settle a failed step", async () => {
  const { alertFromTranscript } = await import("../server/agy");
  const tail = JSON.stringify({ status: "ERROR", error: "boom" });
  expect(alertFromTranscript(tail, 59_999)).toBeNull();
  expect(alertFromTranscript(tail, 60_000)).toBe("error");
  expect(alertFromTranscript(tail, 60_000.5)).toBe("error");
  for (const bad of [1e308, 2 ** 53, Number.MAX_SAFE_INTEGER + 2]) {
    expect(alertFromTranscript(tail, bad), String(bad)).toBeNull();
  }
});

// The fused inspect path derived age as max(0, now - mtimeMs) with no safe-range guard:
// a safe-integer `now` near 2^53 (saneNow accepts it) minus a pre-1970 mtimeMs rounds the
// diff past MAX_SAFE_INTEGER, which stepAlertOf read as settled (error alert at once, no
// deadline armed) and the stuck check read as stuck — the exact corrupt-clock verdict
// alertFromTranscript refuses above. Pin the fused path reading the same age as 0: no
// alert, and a settle deadline armed from the (pre-1970) mtime instead of none. A genuinely
// ancient-but-safe age (mtime 0 at a real now) still settles both lanes beside it.
test("inspectAgySwarm: an age past MAX_SAFE_INTEGER reads as unsettled, not settled-and-stuck", async () => {
  const { mkdirSync, writeFileSync, rmSync, utimesSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { scratchRoot, sweepScratch } = await import("./scratch");
  const { inspectAgySwarm } = await import("../server/agy");
  const root = scratchRoot("absurdage-");
  const conv = "1b4e28ba-2fa1-11d2-883f-0016d3cca427";
  const dir = join(root, "antigravity", "swarm");
  const logs = join(root, "antigravity", "brain", conv, ".system_generated", "logs");
  mkdirSync(dir, { recursive: true });
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(dir, "members.json"), JSON.stringify({ members: { worker: { conversation_id: conv, role: "worker" } } }));
  writeFileSync(join(dir, "board.jsonl"), `${JSON.stringify({ seq: 1, agent: "worker", text: "hi" })}\n`);
  const transcript = join(logs, "transcript.jsonl");
  writeFileSync(transcript, `${JSON.stringify({ type: "PLANNER_RESPONSE", status: "ERROR", error: "boom", tool_calls: [{ name: "read_file", args: { Path: "/x" } }] })}\n`);
  try {
    // Pre-1970 mtime at a near-2^53 now: raw age rounds past MAX_SAFE_INTEGER.
    const preEpoch = new Date(-1000);
    utimesSync(transcript, preEpoch, preEpoch);
    const absurd = inspectAgySwarm({ id: "agy:antigravity:test", dir, brain: join(root, "antigravity", "brain") }, Number.MAX_SAFE_INTEGER);
    expect(absurd.swarm?.members[0]?.alert).toBeNull();
    expect(absurd.nextDeadlineMs).not.toBeNull();
    // Control: the same pre-1970 mtime at a real now has a safe-range age and settles.
    const settled = inspectAgySwarm({ id: "agy:antigravity:test", dir, brain: join(root, "antigravity", "brain") }, Date.now());
    expect(settled.swarm?.members[0]?.alert).toBe("error");
    // Working lane beside the error lane: an mtime far enough pre-1970 that
    // mtime+stuck+pad is itself negative must still arm (capped at the epoch,
    // where the watcher re-reads at once) instead of dropping the deadline and
    // leaving the member neither stuck nor ever re-decided.
    writeFileSync(transcript, `${JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file", args: { Path: "/x" } }] })}\n`);
    const deepPreEpoch = new Date(-100_000_000);
    utimesSync(transcript, deepPreEpoch, deepPreEpoch);
    const workingAbsurd = inspectAgySwarm({ id: "agy:antigravity:test", dir, brain: join(root, "antigravity", "brain") }, Number.MAX_SAFE_INTEGER);
    expect(workingAbsurd.swarm?.members[0]?.alert).toBeNull();
    expect(workingAbsurd.nextDeadlineMs).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
    sweepScratch();
  }
});

// A negative safe-integer `now` is honored by saneNow everywhere else, but
// the deadline cap cannot price from it (`now + MAX_TIMER_MS` lands near the
// epoch), so that one cap substitutes the wall clock. Silent, the capped
// deadline read as priced from the caller's `now` and decided a stuck/settle
// arrival never measured on that clock; the substitution must name itself
// once per process (the timers.ts/narrator.tsx warn-once contract), with
// the cap arithmetic unchanged beside it.
test("inspectAgySwarm: a negative now names its wall-clock deadline cap once, cap unchanged", async () => {
  const { mkdirSync, writeFileSync, rmSync, utimesSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { scratchRoot, captureErrors } = await import("./scratch");
  const { inspectAgySwarm } = await import("../server/agy");
  const root = scratchRoot("negcap-");
  const conv = "1b4e28ba-2fa1-11d2-883f-0016d3cca427";
  const dir = join(root, "antigravity", "swarm");
  const logs = join(root, "antigravity", "brain", conv, ".system_generated", "logs");
  mkdirSync(dir, { recursive: true });
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(dir, "members.json"), JSON.stringify({ members: { worker: { conversation_id: conv, role: "worker" } } }));
  writeFileSync(join(dir, "board.jsonl"), `${JSON.stringify({ seq: 1, agent: "worker", text: "hi" })}\n`);
  const transcript = join(logs, "transcript.jsonl");
  writeFileSync(transcript, `${JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file", args: { Path: "/x" } }] })}\n`);
  const { errors, restore } = captureErrors();
  try {
    const farMtime = new Date(Date.now() + 2147483647 + 600_000);
    utimesSync(transcript, farMtime, farMtime);
    const before = Date.now();
    const capped = inspectAgySwarm({ id: "agy:antigravity:test", dir, brain: join(root, "antigravity", "brain") }, -1000, { stuckMs: 600_000 });
    const after = Date.now();
    expect(capped.nextDeadlineMs).not.toBeNull();
    expect(capped.nextDeadlineMs!, "cap priced from the wall clock, bracketed").toBeGreaterThanOrEqual(before + 2147483647);
    expect(capped.nextDeadlineMs!).toBeLessThanOrEqual(after + 2147483647);
    expect(errors.filter((m) => m.includes("negative now") && m.includes("decides nothing")).length, errors.join(" | ")).toBeLessThanOrEqual(1);
    errors.length = 0;
    inspectAgySwarm({ id: "agy:antigravity:test", dir, brain: join(root, "antigravity", "brain") }, -1000, { stuckMs: 600_000 });
    inspectAgySwarm({ id: "agy:antigravity:test", dir, brain: join(root, "antigravity", "brain") }, Date.now(), { stuckMs: 600_000 });
    expect(errors.filter((m) => m.includes("negative now"))).toEqual([]);
  } finally {
    restore();
    rmSync(root, { recursive: true, force: true });
  }
});

// The deadline cap saturates at MAX_SAFE_INTEGER instead of minting an unsafe
// deadline: `capFrom + MAX_TIMER_MS` past the safe range (a safe-integer `now`
// near 2^53, which saneNow admits) rounds to an unsafe double the watcher
// refuses as unarmable, and an unsafe `whole` (a corrupt far-future mtime past
// 2^53) reaching the pass-through branch is likewise not an exact deadline —
// either would silently disarm the stuck/settle deadline the cap exists to arm.
// The filesystem cannot plant the input (fstat mtimes stay inside the JS Date /
// filesystem year ranges, and the age gate beside it never notes a deadline
// from a near-2^53 now), so pin the saturation spelling in source, as
// tests/seen.test.ts pins the pctOf guard spelling: a revert to the bare
// `capFrom + MAX_TIMER_MS` sum fails here instead of passing silently.
test("inspectAgySwarm deadline cap saturates at MAX_SAFE_INTEGER in source", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const src = readFileSync(join(import.meta.dir, "..", "server", "agy.ts"), "utf8");
  expect(src).toContain("Math.min(capFrom + MAX_TIMER_MS, Number.MAX_SAFE_INTEGER)");
  expect(src).not.toContain("? capFrom + MAX_TIMER_MS : whole");
});

// Concurrent embed-art runs: grids must be read under the lock, publish must revalidate.
test("embed-art: grids read and publish revalidation stay under the lock", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync("scripts/embed-art.ts", "utf8");
  const lockTry = src.indexOf("try {\n// Read grids under the lock too");
  const gridsRead = src.indexOf('grids = await Bun.file(join(artDir, "sheets.json")).json();', lockTry);
  const publishCheck = src.indexOf("rival reclaim while publishing");
  const rename = src.indexOf("renameSync(tmp, target);", publishCheck);
  expect(lockTry).toBeGreaterThan(-1);
  expect(gridsRead).toBeGreaterThan(lockTry);
  expect(gridsRead).toBeLessThan(src.indexOf("await snapshotSheets();", lockTry));
  expect(publishCheck).toBeGreaterThan(-1);
  expect(rename).toBeGreaterThan(publishCheck);
  expect(src).toContain("if (stillHoldsClaim())");
});

// embed-art release must bind to the inode this run published
// (claimIdentity via stillHoldsClaim) AND claim it by atomic rename-aside:
// a stat-then-unlink-by-name release has a gap where a rival reclaim
// (rename-aside ours, link theirs) publishes its own lock and our name
// unlink then deletes the successor's live lock, letting a third run claim
// concurrently. Pin rename-aside + dev/ino verify on the renamed file +
// link() restore, and no unlinkSync(lockPath) in the release tail.
test("embed-art: release unlinks only the published claim inode", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync("scripts/embed-art.ts", "utf8");
  const rel = src.indexOf("Release only our own claim");
  expect(rel).toBeGreaterThan(-1);
  const tail = src.slice(rel, src.indexOf("for (const name of BED_NAMES)", rel));
  expect(tail).toContain("stillHoldsClaim()");
  expect(tail).toContain("claimIdentity");
  expect(tail).toContain("renameSync(lockPath, trash)");
  expect(tail).toContain("st.dev === mine.dev && st.ino === mine.ino");
  expect(tail).toContain("linkSync(trash, lockPath)");
  expect(tail).not.toContain("unlinkSync(lockPath)");
  expect(tail).not.toContain("fstatSync(fd)");
  expect(tail).not.toContain("openSync(lockPath");
});

// lastHeading scans `**` closers backward instead of minting a /g regex per
// call and collecting every match. Pin the backward verdict by behaviour
// against the regex it replaced (generated cases, each way), and that no
// shared pattern or forward collection survives.
test("agy lastHeading scans backward, never through a shared /g regex", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync("server/agy.ts", "utf8");
  expect(src).not.toContain("HEADING.exec");
  expect(src).not.toContain("HEADING.lastIndex");
  expect(src).not.toContain("const HEADING");
  expect(src).not.toContain("heading.exec");
  const { activityFromTranscript } = await import("../server/agy");
  const step = (thinking: string) => JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [], thinking }) + "\n";
  expect(activityFromTranscript(step("**Alpha head**\nbody\n**Beta head**\nmore")))
    .toBe("Beta head");
  expect(activityFromTranscript(step("prelude\n**Solo head**\nafter")))
    .toBe("Solo head");
  expect(activityFromTranscript(step("no heading here")))
    .toBe("");
  // Generated equivalence against the replaced regex: pieces exercise the
  // anchor, capture-length bounds, trailing-whitespace run and opener cases.
  const oracle = /(?:^|\n)\s*\*\*([^*\n]{3,96})\*\*\s*(?=\n|$)/g;
  const oracleLast = (text: string): string | undefined => {
    oracle.lastIndex = 0;
    let last: string | undefined;
    for (let m = oracle.exec(text); m !== null; m = oracle.exec(text)) last = m[1];
    oracle.lastIndex = 0;
    return last;
  };
  const pieces = ["**", "a", "ab", "abc", " ", "  ", "\n", "\n\n", "*", "x y", " heading ", "\t", "**Head**", "**a**", "**ab**", "**abc**", "word", "\r\n", "**longer heading here**", "** **", "***", "****", "pre **mid** post", "**trailing**   ", "   **leadws**", "\n\t**tabbed**", " **nbsp**", "**a*b**"];
  let seed = 12345;
  const rnd = (): number => {
    // Math.imul: the plain double product rounds past 2^53 from the second draw (the exact
    // BigInt recurrence pinned by the lcg test above diverges), silently fuzzing a drifted
    // stream. Divide by 2^31, not 0x7fffffff: seed = 0x7fffffff read rnd() = 1, so
    // `Math.floor(rnd() * pieces.length)` indexed one past the end ("undefined" in the text).
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return seed / 0x80000000;
  };
  let hits = 0;
  let misses = 0;
  for (let trial = 0; trial < 20_000; trial++) {
    const count = 1 + Math.floor(rnd() * 8);
    let text = "";
    for (let i = 0; i < count; i++) text += pieces[Math.floor(rnd() * pieces.length)];
    const want = oracleLast(text);
    if (want === undefined) misses++;
    else hits++;
    // activityFromTranscript returns oneLine(heading): a capture ending in a
    // whitespace run (the regex backtracks \s* into the capture) reads trimmed.
    // No eager message: expect's second arg evaluates every pass, so JSON.stringify
    // per trial (20k) decided nothing; a failure still prints got/want.
    expect(activityFromTranscript(step(text))).toBe(want === undefined ? "" : oneLine(want));
  }
  expect(hits).toBeGreaterThan(100);
  expect(misses).toBeGreaterThan(100);
});

// SIMD-review lane equivalence (auto-fix, test-only): readTranscript is the
// fused one-pass lane over stepsBackward, while idleFromTranscript,
// alertFromTranscript and activityFromTranscript are its scalar references
// (own backward walks over the same generator). The fused walk interleaves
// idle and activity exits (a USER_INPUT or swarm_wait planner newer than the
// idle planner decides activity without deciding idle; an unlabelled planner
// keeps both scans walking), so a verdict can drift between the lanes without
// either scalar export changing. Pin every exit combination over generated
// tails against the scalar exports, lane-for-lane, with a minimum count each
// way so no arm passes by never running. The fused lane is reached only via
// inspectAgySwarm's member readings, so compare those members' idle, alert
// and activity against the scalar readings of the same tail bytes.
test("fused transcript lane matches scalar idle, alert and activity readings", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { inspectAgySwarm } = await import("../server/agy");
  const step = (o: unknown) => JSON.stringify(o);
  const planner = (tool_calls: unknown, extra: Record<string, unknown> = {}) => step({ type: "PLANNER_RESPONSE", tool_calls, ...extra });
  const wait = { name: "swarm_wait" };
  const done = step({ type: "TOOL_RESULT", status: "DONE" });
  const user = step({ type: "USER_INPUT", text: "hi" });
  const readCall = { name: "read_file", args: { Path: "/a/b.txt" } };
  // Newest-first tails exercising each fused exit: idle decided before the
  // activity scan ends, activity ended by USER_INPUT above an unlabelled
  // planner, an older swarm_wait ending activity after a newer unlabelled
  // planner decided idle false, and a heading reached only by walking past
  // an unlabelled planner.
  const tails: readonly { tail: string; age: number }[] = [
    { tail: [planner([])].join("\n"), age: 0 },
    { tail: [planner([wait]), done].join("\n"), age: 0 },
    { tail: [planner([wait])].join("\n"), age: 0 },
    { tail: [planner([readCall]), user].join("\n"), age: 0 },
    { tail: [user, planner([])].join("\n"), age: 0 },
    { tail: [planner([wait]), user, planner([readCall])].join("\n"), age: 0 },
    { tail: [planner([readCall]), planner([], { thinking: "**Older head**\nbody" })].join("\n"), age: 0 },
    { tail: [planner([{ name: "custom_tool", args: {} }]), planner([wait])].join("\n"), age: 0 },
    { tail: [step({ status: "ERROR", error: "boom" })].join("\n"), age: 60_000 },
    { tail: [step({ status: "ERROR", error: "boom" })].join("\n"), age: 59_999 },
    { tail: [step({ type: "ERROR_MESSAGE", error: "quota blown" })].join("\n"), age: 0 },
    { tail: [step({ type: "ERROR_MESSAGE", error: "plain fail" }), planner([])].join("\n"), age: 0 },
  ];
  const counts = { idleTrue: 0, idleFalse: 0, idleNull: 0, alerts: 0, activity: 0, quiet: 0 };
  for (const [i, { tail, age }] of tails.entries()) {
    const root = mkdtempSync(join(tmpdir(), "agy-fused-"));
    try {
      const brain = join(root, "brain");
      const dir = join(root, "swarm");
      const convId = "11111111-1111-4111-8111-111111111111";
      const logs = join(brain, convId, ".system_generated", "logs");
      mkdirSync(dir, { recursive: true });
      mkdirSync(logs, { recursive: true });
      const transcript = join(logs, "transcript.jsonl");
      writeFileSync(transcript, tail + "\n");
      writeFileSync(
        join(dir, "members.json"),
        JSON.stringify({ members: { lead: { role: "Coordinator", conversation_id: convId } } }),
      );
      writeFileSync(join(dir, "board.jsonl"), `${JSON.stringify({ seq: 1, agent: "lead", text: "hi" })}\n`);
      // inspectAgySwarm derives age from the transcript mtime; pin it to
      // `age` ms before a fixed now so the settle boundary is exact.
      const now = 1_700_000_100_000;
      const at = new Date(now - age);
      utimesSync(transcript, at, at);
      const { swarm } = inspectAgySwarm({ id: "agy:antigravity:x", dir, brain }, now);
      const member = swarm?.members.find((m) => m.name === "lead");
      expect(member, `tail ${i} yields the lead member`).toBeDefined();
      const wantIdle = idleFromTranscript(tail);
      if (wantIdle === true) counts.idleTrue++;
      else if (wantIdle === false) counts.idleFalse++;
      else counts.idleNull++;
      // The fused idle reading surfaces as the member state (waiting/working),
      // and activity only while working; idle null falls back to wake_mode,
      // which this roster leaves unset, so it reads working with no activity.
      const wantState = wantIdle === true ? "waiting" : "working";
      expect(member!.state, `tail ${i} idle state`).toBe(wantState);
      expect(member!.alert, `tail ${i} alert`).toBe(alertFromTranscript(tail, age));
      expect(member!.activity, `tail ${i} activity`).toBe(wantState === "working" ? activityFromTranscript(tail) : "");
      if (member!.alert !== null) counts.alerts++;
      if (member!.activity !== "") counts.activity++;
      else counts.quiet++;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  expect(counts.idleTrue, "idle-true lane ran").toBeGreaterThan(0);
  expect(counts.idleFalse, "idle-false lane ran").toBeGreaterThan(0);
  expect(counts.idleNull, "idle-null lane ran").toBeGreaterThan(0);
  expect(counts.alerts, "alert lane ran").toBeGreaterThan(0);
  expect(counts.activity, "activity lane ran").toBeGreaterThan(0);
  expect(counts.quiet, "quiet lane ran").toBeGreaterThan(0);
});

// The lock claim temp must be unique per publish attempt, not pid-only: a
// pid-only name is predictable, collides with a crashed run's leftover temp
// under pid reuse, and shares a path space with a stale-reclaim restore
// racing a fresh publish. Pin the randomUUID suffix (as `tmp`/`trash` carry).
test("embed-art: lock claim temp is unique per attempt, not pid-only", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync("scripts/embed-art.ts", "utf8");
  expect(src).toContain("const tmpClaim = `${lockPath}.tmp.${process.pid}.${randomUUID()}`;");
});

// Concurrent embed-art sheet reads: the indexed Promise.all over the sorted
// file list must publish entries in that sorted order (one entry per sheet,
// none dropped or duplicated), exactly as a sequential read in sorted order
// would. A completion-ordered (push-on-settle) collection or a band that
// skipped a file would permute or drop entries here; the sorted ART/BEDS key
// order pins the published order, and the file set pins every sheet once.
test("embed-art: generated ART and BEDS keys stay in code-unit sorted sheet order, every sheet once", async () => {
  const { readdirSync } = await import("node:fs");
  const files = readdirSync("assets/art")
    .filter((f) => f.endsWith(".png") && !f.startsWith("."))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const names = files.map((f) => f.slice(0, -4));
  expect(names.length).toBeGreaterThan(1);
  expect(new Set(names).size).toBe(names.length);
  const artExpected = names.filter((n) => n !== "camp" && n !== "inn");
  const bedExpected = names.filter((n) => n === "camp" || n === "inn");
  expect(Object.keys(ART)).toEqual(artExpected);
  expect(Object.keys(BEDS)).toEqual(bedExpected);
  // The concurrent read kept sorted order: neither record is merely a
  // permutation of the expected keys (completion order would pass a set
  // compare and fail this), and every sheet appears exactly once.
  expect(Object.keys(ART)).not.toEqual([...artExpected].reverse());
  expect(Object.keys(ART)).toEqual([...artExpected].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  expect(Object.keys(BEDS)).toEqual([...bedExpected].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
});

// Remote v1 segment gate (server/agy.ts isSafeSegment via conversationDirs):
// the char-code form replaced a regex with no recorded figure, so the proof
// it owes is the admitted set per lane, not a timing verdict. Every segment
// spelling is listed: admitted segments reach listAgySwarmDirs, each refused
// spelling (banned char, non-ASCII) drops its whole subtree. A table typo
// admitting a space or refusing an underscore would pass the sources.test.ts
// happy lane (realm1/actor1/conv1 all plain) and must fail here.
test("listAgySwarmDirs admits exactly the safe v1 segments, per lane", async () => {
  const { listAgySwarmDirs } = await import("../server/agy");
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(scratchRoot("agy-v1seg-"), "root-"));
  try {
    const leaf = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const seg = (realm: string, actor: string, leafName: string) => {
      const dir = join(root, "antigravity", "brain", "v1", realm, actor, leafName, ".system_generated", "swarm");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "members.json"), JSON.stringify({ members: {} }));
      return join("v1", realm, actor, leafName);
    };
    // Admitted: word chars, dot and hyphen at every level.
    const okRel = seg("realm_1.x-y", "actor-2_Z.9", leaf);
    seg("bad realm", "actor1", leaf);
    seg("café", "actor1", leaf);
    seg("realm2", "bad actor", leaf);
    seg("realm3", "actor3", "bad leaf");
    seg("realm4", "actor4", "café");
    const ids = listAgySwarmDirs(root).map((d) => d.id).sort();
    expect(ids).toEqual([`agy:antigravity:${okRel}`]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A killed member's transcript reading is discarded wholesale by
// parseAgySwarm (state killed, alert null, activity empty), yet the watcher
// path read its 64 KiB tail and backward-scanned it on every refresh. Skip
// the read: an error-shaped transcript under a killed member must decide
// nothing, and the live member beside it still reads. The skip verdict is
// memberConvs (a killed conv never enters it), not output equality alone:
// parseAgySwarm forces killed output either way, so memberConvs is the only
// lane that fails if the skip is removed.
test("inspectAgySwarm skips the transcript read for a killed member", async () => {
  const { inspectAgySwarm } = await import("../server/agy");
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const brain = mkdtempSync(join(scratchRoot("agy-killed-"), "brain-"));
  try {
    const killedConv = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const liveConv = "1f8fad5b-d9cb-469f-a165-70867728950e";
    const swarmDir = (conv: string) => join(brain, conv, ".system_generated", "swarm");
    for (const conv of [killedConv, liveConv]) {
      mkdirSync(join(brain, conv, ".system_generated", "logs"), { recursive: true });
      mkdirSync(swarmDir(conv), { recursive: true });
    }
    writeFileSync(
      join(brain, killedConv, ".system_generated", "logs", "transcript.jsonl"),
      JSON.stringify({ type: "ERROR_MESSAGE", error: "quota exceeded" }) + "\n",
    );
    writeFileSync(
      join(brain, liveConv, ".system_generated", "logs", "transcript.jsonl"),
      JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [] }) + "\n",
    );
    writeFileSync(
      join(swarmDir(killedConv), "members.json"),
      JSON.stringify({
        members: {
          verifier: { conversation_id: killedConv, killed: true, role: "worker" },
          lead: { conversation_id: liveConv, role: "Coordinator" },
        },
      }),
    );
    writeFileSync(join(swarmDir(killedConv), "board.jsonl"), JSON.stringify({ seq: 1, agent: "verifier", text: "hi", time: "t" }) + "\n");
    const out = inspectAgySwarm({ id: `agy:antigravity:${killedConv}`, dir: swarmDir(killedConv), brain }, Date.now());
    expect(out.swarm?.members.find((m) => m.name === "verifier")).toMatchObject({ state: "killed", alert: null, activity: "" });
    expect(out.swarm?.members.find((m) => m.name === "lead")?.state).toBe("waiting");
    expect(out.memberConvs).toEqual([liveConv]);
  } finally {
    rmSync(brain, { recursive: true, force: true });
  }
});

// One-shot readAgySwarms drops a torn members.json swarm for that read
// only: the omission must name itself (decides nothing) so a vanished
// swarm never reads as deleted, and a second read over the whole file
// returns it — a silent drop passed a deleted-swarm verdict on a torn
// read. The lane decides nothing until the next read proves otherwise.
test("readAgySwarms names a torn members.json omission that decides nothing", async () => {
  const { readAgySwarms } = await import("../server/agy");
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { captureErrors } = await import("./scratch");
  const root = mkdtempSync(join(scratchRoot("agy-torn-read-"), "root-"));
  const { errors, restore } = captureErrors();
  try {
    const conv = "3f8fad5b-d9cb-469f-a165-70867728950e";
    const dir = join(root, "antigravity-cli", "brain", conv, ".system_generated", "swarm");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "members.json"), '{"members":');
    writeFileSync(join(dir, "board.jsonl"), "");
    expect(readAgySwarms(root)).toEqual([]);
    const hits = errors.filter((m) => m.includes("agy: swarm agy:antigravity-cli:" + conv) && m.includes("did not parse on this read") && m.includes("decides nothing"));
    expect(hits.length, errors.join(" | ")).toBe(1);
    // Whole file on the next read: the swarm returns, no new omission line.
    errors.length = 0;
    writeFileSync(join(dir, "members.json"), JSON.stringify({ members: { coordinator: { role: "coordinator" } } }));
    expect(readAgySwarms(root).map((s) => s.id)).toEqual([`agy:antigravity-cli:${conv}`]);
    expect(errors.filter((m) => m.includes("did not parse on this read"))).toEqual([]);
  } finally {
    restore();
    rmSync(root, { recursive: true, force: true });
  }
});

// SIMD-review lane equivalence (auto-fix, test-only): parseAgySwarm's fused
// supportOf map + inline via filter (server/agy.ts) — the wide lane builds a
// Set(named.to) and skips every candidate that is the agent, is named, or
// is support. No scoped test pinned the support arm beside a subscribed
// @#channel post: sources.test.ts pins via without any support member in
// its channel, so dropping `supportOf.get(n)` (narrators/monitors counted
// as reached) or mis-keying the Set lane passed here. Pin every lane
// against the scalar filter reference below (source order, one verdict
// per candidate) on targeted boards plus a generated sweep, with
// non-vacuity counts so an empty lane cannot pass silently.
test("parseAgySwarm via filter matches the scalar reference on generated channel boards", () => {
  const COORD_RE = /coord/i;
  const SUPPORT_NAME_RE = /^(narrator|monitor)(-\d+)?$/;
  const isSupportRef = (name: string, role: string): boolean =>
    (role !== "" && role !== "worker" && !COORD_RE.test(role)) || SUPPORT_NAME_RE.test(name);
  type MemberSpec = { name: string; role: string };
  const rosterJson = (members: readonly MemberSpec[]): string =>
    JSON.stringify({ members: Object.fromEntries(members.map((m) => [m.name, { role: m.role }])) });
  const ctrl = (seq: number, control: object): string => JSON.stringify({ seq, agent: "coordinator", text: "ctl", control });
  const post = (seq: number, agent: string, text: string, channel = "docs"): string => JSON.stringify({ seq, agent, text, channel });
  // Subscribe controls in the shape channelBoard reads: each member's next
  // holds the channel, prev does not. Roster order is the candidate order
  // (recipientsOf walks the roster); `subs` is the subscribed subset.
  const subCtrl = (seq: number, subs: readonly string[]) => {
    const prev: Record<string, readonly string[] | null> = {};
    const next: Record<string, readonly string[] | null> = {};
    for (const n of subs) { prev[n] = null; next[n] = ["docs"]; }
    return ctrl(seq, { op: "subscribe", channel: "docs", members: [...subs], prev, next });
  };
  // Effective via source in roster order (channels.ts effectiveChannels +
  // prev/next sweep): sees-all roles (coordinator/narrator/monitor) default
  // to "*", a narrator/monitor-named worker does too, everyone else only
  // what a subscribe control granted. Note sees-all != support: the
  // coordinator sees all yet is no support member, so it can land in via.
  const SEES_ALL_REF = new Set(["coordinator", "narrator", "monitor"]);
  const seesAllRef = (m: MemberSpec): boolean =>
    SEES_ALL_REF.has(m.role) || ((!m.role || m.role === "worker") && SUPPORT_NAME_RE.test(m.name));
  const viaSource = (members: readonly MemberSpec[], subs: readonly string[]): string[] => {
    const subbed = new Set(subs);
    return members.filter((m) => subbed.has(m.name) || seesAllRef(m)).map((m) => m.name);
  };
  // Independent reference: mentions via mentionsOf (itself pinned), then the
  // scalar filter over the effective channel members in roster order.
  const refVia = (
    members: readonly MemberSpec[],
    subscribed: readonly string[],
    agent: string,
    text: string,
    names: readonly string[],
  ): { to: string[]; via: string[] } => {
    const named = mentionsOf(text, names, agent);
    const support = new Map(members.map((m) => [m.name, isSupportRef(m.name, m.role)]));
    // No live @#docs mention on the line: recipients are null, viaSrc empty.
    const via = text.includes("@#docs")
      ? viaSource(members, subscribed).filter((n) => n !== agent && !named.to.includes(n) && !support.get(n))
      : [];
    return { to: named.to, via };
  };
  const dues = (swarm: ReturnType<typeof parseAgySwarm>, seq: number) => swarm?.posts.find((p) => p.seq === seq);

  const members: MemberSpec[] = [
    { name: "coordinator", role: "coordinator" },
    { name: "writer", role: "worker" },
    { name: "checker", role: "worker" },
    { name: "narrator", role: "narrator" },
    { name: "monitor-2", role: "lead" },
    { name: "scribe", role: "monitor" },
  ];
  const names = members.map((m) => m.name);
  const subscribed = ["writer", "narrator", "checker", "monitor-2", "scribe", "coordinator"];

  // Wide lane: named.to non-empty, so the Set membership lane runs. The
  // post names checker (named, excluded), is sent by coordinator (agent,
  // excluded), and narrator/monitor-2/scribe are support (role- and
  // name-lane, excluded). Only writer survives, in source order.
  const wide = parseAgySwarm(
    "x",
    rosterJson(members),
    [
      ctrl(1, { op: "create", channel: "docs", members: [], prev: {}, next: {} }),
      subCtrl(2, subscribed),
      post(3, "coordinator", "@#docs status @checker"),
      post(4, "writer", "@#docs plain"),
    ].join("\n"),
  );
  expect([...(wide?.members ?? [])].map((m) => [m.name, m.support])).toEqual(
    members.map((m) => [m.name, isSupportRef(m.name, m.role)]),
  );
  expect([dues(wide, 3)?.to, dues(wide, 3)?.via]).toEqual([
    refVia(members, subscribed, "coordinator", "@#docs status @checker", names).to,
    ["writer"],
  ]);
  expect([dues(wide, 4)?.to, dues(wide, 4)?.via]).toEqual([[], refVia(members, subscribed, "writer", "@#docs plain", names).via]);
  expect(dues(wide, 4)?.via).toEqual(["coordinator", "checker"]);

  // Short batch: no channel subscription at all — via stays empty.
  const bare = parseAgySwarm("x", rosterJson(members), post(1, "coordinator", "@writer hi", ""));
  expect(bare?.posts[0]?.via).toEqual([]);
  expect(bare?.posts[0]?.to).toEqual(["writer"]);

  // Generated sweep: subsets of subscribers x agents x texts (empty and
  // named), every post judged lane-for-lane against the reference so a
  // dropped support arm, an agent keep, or a Set-vs-includes slip flips a
  // case. Seed fixed; non-vacuity counts pin each distinguished lane.
  let seed = 7;
  const rnd = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const texts = ["@#docs hi", "@#docs @checker please", "@#docs @writer @narrator note", "plain no call"];
  const lanes = { supportDropped: 0, agentDropped: 0, namedDropped: 0, kept: 0 };
  let swept = 0;
  for (let iter = 0; iter < 120; iter++) {
    const subs = subscribed.filter(() => rnd() < 0.6);
    const agent = names[Math.floor(rnd() * names.length)]!;
    const text = texts[Math.floor(rnd() * texts.length)]!;
    const board = [
      ctrl(1, { op: "create", channel: "docs", members: [], prev: {}, next: {} }),
      subCtrl(2, subs),
      post(3, agent, text),
    ].join("\n");
    const swarm = parseAgySwarm("x", rosterJson(members), board);
    const want = refVia(members, subs, agent, text, names);
    const got = dues(swarm, 3);
    expect([got?.to, got?.via], `iter ${iter}`).toEqual([want.to, want.via]);
    for (const n of viaSource(members, subs)) {
      if (n === agent) lanes.agentDropped++;
      else if (want.to.includes(n)) lanes.namedDropped++;
      else if (isSupportRef(n, members.find((m) => m.name === n)!.role)) lanes.supportDropped++;
      else lanes.kept++;
    }
    swept++;
  }
  expect(swept).toBe(120);
  expect(lanes.supportDropped).toBeGreaterThan(0);
  expect(lanes.agentDropped).toBeGreaterThan(0);
  expect(lanes.namedDropped).toBeGreaterThan(0);
  expect(lanes.kept).toBeGreaterThan(0);
});

// parseAgySwarm's one backward lastPostOf pass stops once every roster
// member has a last post — but ghost (non-roster) posters are not members,
// so they must never consume a slot of that stop. Counting them stopped
// the walk after names.length distinct authors, so a roster member whose
// only post sat behind that many ghosts reported last "" (and needsYou
// read that empty text): scrubbed/renamed board authors displaced the
// real last row. Reference: per-member findLast over the same posts.
// lineTexts backfill lane (server/agy.ts): the per-line texts array is built
// only from the first control line onward (control-free boards never read it),
// backfilling the already-minted prefix verbatim at that mint. Late controls
// are the lane a naive gate would miss: a @#channel post minted before the
// first control must still surface in `via` exactly as the always-built array
// gave, and a control-free board keeps `via` empty. Pin both lanes.
test("parseAgySwarm via: late control backfills earlier @#channel posts verbatim", () => {
  const members = JSON.stringify({
    members: { coordinator: { role: "coordinator" }, writer: { role: "worker" }, checker: { role: "worker" } },
  });
  const post = (seq: number, agent: string, text: string, channel = "docs") => JSON.stringify({ seq, agent, text, channel });
  const ctrl = (seq: number, control: object) => JSON.stringify({ seq, agent: "coordinator", text: "ctl", control });
  const sub = { op: "subscribe", channel: "docs", members: ["writer"], prev: { writer: null }, next: { writer: ["docs"] } };
  // A pre-control @#channel post with a later create+subscribe: channels.ts
  // liveness decides via from the segments, and the board's existing sweep
  // pins that lane (a pre-create mention is dead by segment); assert the
  // verdict here so the backfill gate lands on the same bytes as always-built.
  const late = parseAgySwarm("x", members, [post(1, "coordinator", "@#docs status"), ctrl(2, { op: "create", channel: "docs", members: [], prev: {}, next: {} }), ctrl(3, sub)].join("\n"));
  expect(late?.posts.find((p) => p.seq === 1)?.via).toEqual([]);
  // Post-control @#channel post: via surfaces through the live lineTexts lane.
  const live = parseAgySwarm("x", members, [ctrl(1, { op: "create", channel: "docs", members: [], prev: {}, next: {} }), ctrl(2, sub), post(3, "coordinator", "@#docs status")].join("\n"));
  expect(live?.posts.find((p) => p.seq === 3)?.via).toEqual(["writer"]);
  // Control-free board: via stays empty (recipients never built).
  const bare = parseAgySwarm("x", members, post(1, "coordinator", "@#docs status"));
  expect(bare?.posts[0]?.via).toEqual([]);
});

test("parseAgySwarm member last matches findLast reference past ghost posters", () => {
  const members = JSON.stringify({
    members: { lead: { role: "Coordinator" }, w: { role: "worker" } },
  });
  const post = (seq: number, agent: string, text: string) => JSON.stringify({ seq, agent, text });
  const board = [
    post(1, "lead", "lead text?"),
    post(2, "ghost1", "g1"),
    post(3, "ghost2", "g2"),
  ].join("\n");
  const swarm = parseAgySwarm("x", members, board);
  const posts = swarm?.posts ?? [];
  const reference = (name: string): string => posts.findLast((p) => p.from === name)?.text ?? "";
  // The ghost lane really ran: two non-roster authors, more than the stop.
  expect(posts.filter((p) => p.from.startsWith("ghost")).length).toBe(2);
  for (const m of swarm?.members ?? []) {
    expect(m.last, m.name).toBe(reference(m.name));
  }
  // Sentinels beside the reference: the lead row and its question verdict.
  expect(swarm?.members.find((m) => m.name === "lead")?.last).toBe("lead text?");
});

// SIMD-review lane equivalence (auto-fix, test-only): parseAgySwarm's
// coordinator pick is one pass over the roster (server/agy.ts): first
// role match wins, else first conversation-id match, else names[0], with
// an early break once both are found. No scoped test pinned the
// precedence lanes: every fixture puts the same member first by role and
// by conversation_id, so swapping the precedence (conv over role), taking
// the last match, or breaking after the role match before the conv lane
// was decided passed here while the swarm named the wrong coordinator
// (needsYou, canSend surfaces). Pin every lane against the scalar
// reference below (two independent finds, role first), with counts so no
// lane passes by never running. The narrator lane rides along: the same
// roster pass's other one-pass scan (narratorConversation: newest live
// narrator, else newest stopped) decides which viewSource conversation
// is read; capture it from the viewSource argument.
test("parseAgySwarm coordinator pick matches the role-first scalar reference on every lane", () => {
  type Spec = { name: string; role?: string | undefined; conversation_id?: string | undefined; killed?: boolean | undefined };
  const COORD_REF = /coord/i;
  const NARRATOR_ROLE_REF = /narrator/i;
  const NARRATOR_NAME_REF = /^narrator(-\d+)?$/;
  const refCoordinator = (id: string, specs: readonly Spec[]): string => {
    const convTail = id.split(":").pop();
    const byRole = specs.find((s) => COORD_REF.test(s.role ?? ""));
    const byConv = specs.find((s) => s.conversation_id !== undefined && s.conversation_id === convTail);
    return (byRole ?? byConv)?.name ?? specs[0]?.name ?? "coordinator";
  };
  const refNarratorConv = (specs: readonly Spec[]): string | undefined => {
    let last: Spec | undefined;
    let lastLive: Spec | undefined;
    for (const s of specs) {
      if (!(NARRATOR_ROLE_REF.test(s.role ?? "") || NARRATOR_NAME_REF.test(s.name))) continue;
      last = s;
      if (!s.killed) lastLive = s;
    }
    return (lastLive ?? last)?.conversation_id;
  };
  const lanes = { role: 0, conv: 0, first: 0, narratorLive: 0, narratorStopped: 0, narratorNone: 0 };
  const check = (id: string, specs: readonly Spec[]) => {
    const members = Object.fromEntries(specs.map((s) => [s.name, { role: s.role ?? "worker", conversation_id: s.conversation_id, killed: s.killed }]));
    let seenNarratorConv: string | undefined;
    let viewCalled = false;
    const swarm = parseAgySwarm(id, JSON.stringify({ members }), "", undefined, (conv) => {
      viewCalled = true;
      seenNarratorConv = conv;
      return { path: "mem:x", text: null, html: null, fileOk: () => false };
    });
    expect(swarm, id).not.toBeNull();
    const want = refCoordinator(id, specs);
    expect(swarm!.coordinator, `coordinator id=${id} specs=${JSON.stringify(specs)}`).toBe(want);
    expect(viewCalled).toBe(true);
    expect(seenNarratorConv, `narrator conv id=${id}`).toBe(refNarratorConv(specs));
    const convTail = id.split(":").pop();
    if (specs.some((s) => COORD_REF.test(s.role ?? ""))) lanes.role++;
    else if (specs.some((s) => s.conversation_id !== undefined && s.conversation_id === convTail)) lanes.conv++;
    else lanes.first++;
    if (refNarratorConv(specs) !== undefined) {
      const narrators = specs.filter((s) => NARRATOR_ROLE_REF.test(s.role ?? "") || NARRATOR_NAME_REF.test(s.name));
      if (narrators.some((s) => !s.killed)) lanes.narratorLive++;
      else lanes.narratorStopped++;
    } else lanes.narratorNone++;
  };
  // Role lane, both in one member: role and conv agree (the shipped shape).
  check("x:conv1", [
    { name: "alpha", conversation_id: "conv1", role: "Coordinator" },
    { name: "beta", conversation_id: "conv2" },
  ]);
  // Role lane, first role match wins over a later role match and over an
  // earlier conv match: precedence is role-first, not roster-first.
  check("x:convB", [
    { name: "beta", conversation_id: "convB" },
    { name: "alpha", role: "coordinator", conversation_id: "convA" },
    { name: "gamma", role: "Co-Ordinator", conversation_id: "convG" },
  ]);
  // Role lane after a conv match on an earlier row with no role anywhere
  // earlier: the walk must not settle for the conv row first.
  check("x:convEarly", [
    { name: "early", conversation_id: "convEarly" },
    { name: "late", role: "sub-coordinator", conversation_id: "convLate" },
  ]);
  // Conv lane: no role match anywhere, first id match wins (earlier
  // non-matching rows and a later duplicate id never displace it).
  check("x:convX", [
    { name: "w1", conversation_id: "convW" },
    { name: "lead", conversation_id: "convX" },
    { name: "lead2", conversation_id: "convX" },
  ]);
  // Conv lane where the id itself carries colons: only the tail segment
  // is compared (`agy:antigravity:<conv>` ids), so a full-id match on an
  // earlier row must not win over the tail match.
  check("agy:antigravity:convTail", [
    { name: "full", conversation_id: "agy:antigravity:convTail" },
    { name: "tail", conversation_id: "convTail" },
  ]);
  // Fallback lane: neither role nor conv matches; names[0] decides.
  check("x:nope", [
    { name: "first", conversation_id: "convF" },
    { name: "second", conversation_id: "convS" },
  ]);
  // Narrator lane: newest live narrator wins over a newer stopped one and
  // an older live one; a worker literally named narrator counts by name.
  check("x:conv1", [
    { name: "narrator", conversation_id: "n-old", killed: false },
    { name: "scribe", role: "Narrator", conversation_id: "n-live", killed: false },
    { name: "narrator-2", role: "worker", conversation_id: "n-stopped", killed: true },
  ]);
  // Narrator lane: every narrator stopped; the newest stopped one wins.
  check("x:conv1", [
    { name: "scribe", role: "narrator", conversation_id: "n1", killed: true },
    { name: "narrator", conversation_id: "n2", killed: true },
  ]);
  // Generated sweep over role/conv layouts against the reference.
  let seed = 11;
  const rnd = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const namePool = ["m0", "m1", "m2", "m3", "narrator"];
  for (let iter = 0; iter < 120; iter++) {
    const n = 1 + Math.floor(rnd() * 4);
    const specs: Spec[] = [];
    for (let i = 0; i < n; i++) {
      specs.push({
        name: namePool[Math.floor(rnd() * namePool.length)]! + (specs.some((s) => s.name.startsWith(namePool[0]!)) ? "" : ""),
        role: ["worker", "Coordinator", "narrator", undefined][Math.floor(rnd() * 4)],
        conversation_id: ["c0", "c1", "target"][Math.floor(rnd() * 3)],
        killed: rnd() < 0.3,
      });
    }
    // Roster keys must be unique (Object.fromEntries last-wins would
    // desync specs from the parsed roster); suffix duplicates by index.
    specs.forEach((s, i) => { s.name = `${s.name}#${i}`; });
    check(`swarm:target`, specs);
  }
  expect(lanes.role).toBeGreaterThan(0);
  expect(lanes.conv).toBeGreaterThan(0);
  expect(lanes.first).toBeGreaterThan(0);
  expect(lanes.narratorLive).toBeGreaterThan(0);
  expect(lanes.narratorStopped).toBeGreaterThan(0);
  expect(lanes.narratorNone).toBeGreaterThan(0);
});
