import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { seenStore } from "../server/seen";

// .scratch is gitignored, so a fresh checkout has no parent dir for mkdtemp to create under.
const scratch = () => {
  const parent = join(import.meta.dir, "../.scratch");
  mkdirSync(parent, { recursive: true });
  return mkdtempSync(join(parent, "seen-"));
};

test("the read cursor only moves forward and survives a new store on the same file", () => {
  const path = join(scratch(), "state", "seen.json");
  const a = seenStore(path);
  expect(a.mark("agy:x", 12)).toBeNull();
  expect(a.mark("agy:x", 9)).toBe(12);
  expect(a.mark("agy:x", 14)).toBe(12);
  expect(seenStore(path).mark("agy:x", 18)).toBe(14);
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
