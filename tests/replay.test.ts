import { expect, test } from "bun:test";
import { appearanceOrder, edgesOf, phaseAt } from "../shared/replay";

const post = (seq: number, from: string, to: string[], text = "") => ({ seq, from, to, text, time: "", brief: false, channel: "" });
const posts = [
  post(1, "coord", ["a", "b"], "go"),
  post(2, "a", ["coord"], "[done] shipped"),
  post(3, "b", ["coord"], "question?"),
  post(4, "coord", ["b"], "answer"),
];

test("phase follows the replay prefix", () => {
  expect(phaseAt("a", posts.slice(0, 1))).toBe("working");
  expect(phaseAt("a", posts)).toBe("done");
  expect(phaseAt("b", posts.slice(0, 3))).toBe("waiting");
  expect(phaseAt("b", posts)).toBe("working");
  expect(phaseAt("zed", posts)).toBeNull();
  expect(phaseAt("a", [])).toBeNull();
});

test("edges count posts per direction and flag the newest", () => {
  expect(edgesOf(posts)).toEqual([
    { from: "coord", to: "a", count: 1, fresh: false },
    { from: "coord", to: "b", count: 2, fresh: true },
    { from: "a", to: "coord", count: 1, fresh: false },
    { from: "b", to: "coord", count: 1, fresh: false },
  ]);
  expect(edgesOf([])).toEqual([]);
});

test("appearance order starts at the coordinator", () => {
  expect(appearanceOrder("coord", posts)).toEqual(["coord", "a", "b"]);
  expect(appearanceOrder("coord", [])).toEqual(["coord"]);
});

test("real-time gaps scale by speed and clamp", async () => {
  const { stepDelay } = await import("../shared/replay");
  expect(stepDelay("2026-12-10 10:00:00", "2026-12-10 10:00:04", 2)).toBe(2000);
  expect(stepDelay("2026-12-10T10:00:00Z", "2026-12-11T10:00:00Z", 1)).toBe(10_000);
  expect(stepDelay("2026-12-10 10:00:00", "2026-12-10 10:00:00", 1)).toBe(50);
  expect(stepDelay(undefined, "garbage", 1)).toBe(50);
});

test("cast: coordinator commands, roles pick classes, the rest hash stably", async () => {
  const { CHARACTERS, characterFor } = await import("../shared/cast");
  expect(characterFor("lead", "lead")).toBe("commander");
  expect(characterFor("v35b-verifier", "lead")).toBe("knight");
  expect(characterFor("sr-synth-explore", "lead")).toBe("ranger");
  expect(characterFor("d-lint", "lead")).toBe("knight");
  expect(characterFor("web-fetch-jJSB", "lead")).toBe("ranger");
  const a = characterFor("general-purpose-8ZEr", "lead");
  expect(characterFor("general-purpose-8ZEr", "lead")).toBe(a);
  expect(CHARACTERS).toContain(a as (typeof CHARACTERS)[number]);
  expect(characterFor("", "lead")).toBeDefined();
});

test("art: every cast class and scene the UI draws ships an embedded sheet", async () => {
  const { CHARACTERS } = await import("../shared/cast");
  const { ART } = await import("../server/art");
  for (const name of [...CHARACTERS, "commander", "bubbles", "campfire", "chest", "camp", "inn"]) {
    const sheet = ART[name];
    expect(sheet, name).toBeDefined();
    expect(sheet?.uri.startsWith("data:image/png;base64,"), name).toBe(true);
  }
  for (const name of [...CHARACTERS, "commander"]) expect([ART[name]?.rows, ART[name]?.cols], name).toEqual([3, 4]);
});
