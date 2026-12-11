import { expect, test } from "bun:test";
import { ART } from "../server/art";
import { assetsRpc, pickSheets } from "../shared/swarm";

test("pickSheets sends only the named sheets, and all of them when none are named", () => {
  const all = pickSheets(ART, undefined);
  expect(Object.keys(all).sort()).toEqual(Object.keys(ART).sort());
  expect(Object.keys(pickSheets(ART, []))).toHaveLength(Object.keys(ART).length);

  const one = pickSheets(ART, ["commander", "bubbles", "nope"]);
  expect(Object.keys(one).sort()).toEqual(["bubbles", "commander"]);
  // The split client's whole point: a one-coordinator screen must not pay for every sheet.
  expect(JSON.stringify(one).length).toBeLessThan(JSON.stringify(all).length / 5);
  // Backdrops a screen never draws stay out of its payload entirely.
  expect(pickSheets(ART, ["commander"])).not.toHaveProperty("camp");
  expect(pickSheets(ART, ["commander"])).not.toHaveProperty("inn");
});

test("assetsRpc accepts a sheet filter and rejects an unbounded one", () => {
  expect(assetsRpc.input.parse({})).toEqual({});
  expect(assetsRpc.input.parse({ sheets: ["mage"] })).toEqual({ sheets: ["mage"] });
  expect(() => assetsRpc.input.parse({ sheets: Array.from({ length: 65 }, () => "x") })).toThrow();
});
