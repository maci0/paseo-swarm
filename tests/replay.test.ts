import { expect, test } from "bun:test";
import { appearanceOrder, edgesOf, phaseAt } from "../client/replay";

const post = (seq: number, from: string, to: string[], text = "") => ({ seq, from, to, text, time: "" });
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
