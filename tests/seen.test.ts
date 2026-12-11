import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { seenStore, stateDir } from "../server/seen";
import { scratchRoot } from "./scratch";

const scratch = () => scratchRoot("seen-");

test("the read cursor only moves forward and survives a new store on the same file", () => {
  const path = join(scratch(), "state", "seen.json");
  const a = seenStore(path);
  expect(a.mark("agy:x", 12)).toBeNull();
  expect(a.mark("agy:x", 9)).toBe(12);
  expect(a.mark("agy:x", 14)).toBe(12);
  expect(seenStore(path).mark("agy:x", 18)).toBe(14);
});

test("a junk seq or empty id never enters the cursor", () => {
  const path = join(scratch(), "seen.json");
  const s = seenStore(path);
  // NaN would poison Math.max for that id forever (and serialize as null); a negative
  // would persist a phantom 0 cursor. Both must read as a first view, not store.
  expect([s.mark("agy:y", Number.NaN), s.mark("agy:y", 5), s.mark("agy:x", -3), s.mark("agy:x", 1), s.mark("", 9), s.mark("agy:z", 2.5)]).toEqual([null, null, null, null, null, null]);
  expect(seenStore(path).mark("agy:y", 7)).toBe(5);
});

test("a corrupt or hostile file starts over instead of failing", () => {
  const dir = scratch();
  const torn = join(dir, "torn.json");
  writeFileSync(torn, '{"agy:x": 4');
  expect(seenStore(torn).mark("agy:x", 1)).toBeNull();
  const odd = join(dir, "odd.json");
  writeFileSync(odd, JSON.stringify({ "agy:x": -3, "agy:y": "7", "agy:z": 2.5, "agy:ok": 5 }));
  const s = seenStore(odd);
  expect([s.mark("agy:x", 1), s.mark("agy:y", 1), s.mark("agy:z", 1), s.mark("agy:ok", 1)]).toEqual([null, null, null, 5]);
});

test("two stores on one path merge instead of a stale instance erasing the other's cursor", () => {
  const path = join(scratch(), "state", "seen.json");
  const a = seenStore(path);
  const b = seenStore(path);
  a.mark("agy:x", 10);
  // b loaded before a advanced: without the on-disk merge in mark(), b's write would
  // drop agy:x entirely and the next view would show the whole board as new.
  b.mark("agy:y", 3);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ "agy:x": 10, "agy:y": 3 });
  expect(a.mark("agy:x", 5)).toBe(10);
  // A directory where the file belongs: mark still moves in memory and throws nothing.
  const dirPath = join(scratch(), "dirpath");
  mkdirSync(dirPath, { recursive: true });
  const d = seenStore(dirPath);
  expect(d.mark("agy:x", 7)).toBeNull();
  expect(d.mark("agy:x", 3)).toBe(7);
});

test("stateDir honours XDG_STATE_HOME and falls back under ~/.local/state", () => {
  const prev = process.env.XDG_STATE_HOME;
  try {
    process.env.XDG_STATE_HOME = "/tmp/xdg-test";
    expect(stateDir()).toBe("/tmp/xdg-test/paseo-swarm");
    Reflect.deleteProperty(process.env, "XDG_STATE_HOME");
    expect(stateDir().endsWith("/.local/state/paseo-swarm")).toBe(true);
  } finally {
    if (prev === undefined) Reflect.deleteProperty(process.env, "XDG_STATE_HOME");
    else process.env.XDG_STATE_HOME = prev;
  }
});

test("a zero or non-finite seq is a first view that stores nothing", () => {
  const path = join(scratch(), "seen.json");
  const s = seenStore(path);
  // seq 0 is the empty-board head: it must not create a cursor (a later mark(1) is
  // still a first view), and Infinity must not poison Math.max into a stored cursor.
  expect([s.mark("agy:z", 0), s.mark("agy:z", Number.POSITIVE_INFINITY), s.mark("agy:z", 1)]).toEqual([null, null, null]);
  expect(seenStore(path).mark("agy:z", 2)).toBe(1);
});

test("an unsafe seq never enters the cursor and a junk empty id is dropped", () => {
  const path = join(scratch(), "seen.json");
  const s = seenStore(path);
  expect([s.mark("agy:x", 2 ** 53), s.mark("agy:x", 5)]).toEqual([null, null]);
  expect(seenStore(path).mark("agy:x", 7)).toBe(5);
  const odd = join(scratch(), "odd.json");
  writeFileSync(odd, JSON.stringify({ "": 9, "agy:ok": 3 }));
  const s2 = seenStore(odd);
  expect(s2.mark("agy:ok", 1)).toBe(3);
  expect(s2.mark("agy:ok", 4)).toBe(3);
  expect(JSON.parse(readFileSync(odd, "utf8"))).toEqual({ "agy:ok": 4 });
});
