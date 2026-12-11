import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agyRawFiles, agySwarmDir, listAgySwarmDirs, parseAgySwarmId } from "../server/agy";
import { clearRoots, trackedRoot } from "./scratch";

// Goal: parseAgySwarmId is the trust boundary for every agy id a client sends
// (raw, file, watch, send). A permissive parse ("../" in product or a v1
// segment, a "." product, trailing ":extra") would join() outside
// <root>/<product>/brain and read/write files outside the swarm tree — the
// exact escape brainFile guards on the file side. Pin the valid flat/remote
// shapes with exact joined paths and each rejected spelling with null, so
// relaxing SAFE_SEGMENT/CONV_ID fails here instead of passing silently.

const scratchRoots: string[] = [];
const makeScratchRoot = () => trackedRoot(scratchRoots, "gemini-");
afterEach(() => clearRoots(scratchRoots));

test("parseAgySwarmId accepts flat and v1-remote ids and rejects traversal spellings", () => {
  const root = join(makeScratchRoot(), "gemini");
  const conv = "1b4e28ba-2fa1-11d2-883f-0016d3cca427";
  const brain = join(root, "antigravity", "brain");
  expect(parseAgySwarmId(`agy:antigravity:${conv}`, root)).toEqual({
    id: `agy:antigravity:${conv}`,
    dir: join(brain, conv, ".system_generated", "swarm"),
    brain,
  });
  expect(parseAgySwarmId("agy:antigravity:v1/realm/actor/leaf1", root)).toEqual({
    id: "agy:antigravity:v1/realm/actor/leaf1",
    dir: join(brain, "v1", "realm", "actor", "leaf1", ".system_generated", "swarm"),
    brain,
  });
  // CONV_ID is case-insensitive: an uppercase UUID is the same flat shape.
  expect(parseAgySwarmId(`agy:antigravity:${conv.toUpperCase()}`, root)?.dir).toBe(join(brain, conv.toUpperCase(), ".system_generated", "swarm"));
  const rejected = [
    `paseo:antigravity:${conv}`,
    `agy:../evil:${conv}`,
    `agy:.hidden:${conv}`,
    "agy:antigravity:../etc",
    `agy:antigravity:${conv}:extra`,
    `agy::${conv}`,
    "agy:antigravity:",
    "agy:antigravity:v1/../a/id",
    "agy:antigravity:v1/./a/id",
    "agy:antigravity:v2/r/a/id",
    "agy:antigravity:not-a-uuid",
    `agy:a b:${conv}`,
    `agy:..:${conv}`,
    "agy:antigravity:v1//a/b",
    "agy:antigravity:v1/a/b/c/",
    "agy:antigravity:v1/a/b/.",
    "agy:antigravity:v1/a/b/..",
    "agy:antigravity:v1/a\\b/c/d",
    `agy:antigravity:${conv} `,
    ` agy:antigravity:${conv}`,
    `agy:antigravity:${conv}:`,
    "agy:antigravity:v1/a/b/c:d",
    `AGY:antigravity:${conv}`,
    "",
    "agy",
  ];
  for (const id of rejected) expect(parseAgySwarmId(id, root), id).toBeNull();
});

test("listAgySwarmDirs finds members.json swarms under flat and v1 brains, skips the rest", () => {
  const root = makeScratchRoot();
  const flat = "1b4e28ba-2fa1-11d2-883f-0016d3cca427";
  const remote = join("v1", "realm", "actor", "leaf1");
  const mk = (rel: string, withMembers: boolean) => {
    const dir = join(root, "antigravity", "brain", rel, ".system_generated", "swarm");
    mkdirSync(dir, { recursive: true });
    if (withMembers) writeFileSync(join(dir, "members.json"), "{}");
    return dir;
  };
  const flatDir = mk(flat, true);
  const remoteDir = mk(remote, true);
  mk("2b4e28ba-2fa1-11d2-883f-0016d3cca428", false);
  mkdirSync(join(root, "nobrain"), { recursive: true });
  const brain = join(root, "antigravity", "brain");
  expect(listAgySwarmDirs(root).sort((a, b) => a.id.localeCompare(b.id))).toEqual([
    { id: `agy:antigravity:${flat}`, dir: flatDir, brain },
    { id: `agy:antigravity:${remote}`, dir: remoteDir, brain },
  ]);
  expect(listAgySwarmDirs(join(root, "missing"))).toEqual([]);
});

test("agyRawFiles returns only existing swarm files and [] for a bad id", () => {
  const root = makeScratchRoot();
  const conv = "1b4e28ba-2fa1-11d2-883f-0016d3cca427";
  const dir = join(root, "antigravity", "brain", conv, ".system_generated", "swarm");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "members.json"), '{"members":{}}');
  writeFileSync(join(dir, "board.jsonl"), '{"seq":1}\n');
  expect(agyRawFiles(`agy:antigravity:${conv}`, root)).toEqual([
    { name: "members.json", text: '{"members":{}}', truncated: false },
    { name: "board.jsonl", text: '{"seq":1}\n', truncated: false },
  ]);
  expect(agyRawFiles("agy:antigravity:../etc", root)).toEqual([]);
  expect(agyRawFiles(`agy:antigravity:${conv}`, join(root, "missing"))).toEqual([]);
});

// agySwarmDir is the existence gate behind agyViewFile/agyRawFiles/readAgySwarms:
// parse alone would accept a well-formed id whose folder was never created (or
// was deleted), and the callers would then read a phantom swarm. Pin both
// sides: a members.json-bearing dir resolves, a missing one is null.
test("agySwarmDir resolves only ids whose swarm folder holds members.json", () => {
  const root = makeScratchRoot();
  const conv = "1b4e28ba-2fa1-11d2-883f-0016d3cca427";
  const id = `agy:antigravity:${conv}`;
  const brain = join(root, "antigravity", "brain");
  const dir = join(brain, conv, ".system_generated", "swarm");
  // Well-formed but never created: parse accepts, the existence gate refuses.
  expect(agySwarmDir(id, root)).toBeNull();
  mkdirSync(dir, { recursive: true });
  // Folder without members.json (e.g. mid-creation) is still refused.
  expect(agySwarmDir(id, root)).toBeNull();
  writeFileSync(join(dir, "members.json"), "{}");
  expect(agySwarmDir(id, root)).toEqual({ id, dir, brain });
  expect(agySwarmDir("agy:antigravity:../etc", root)).toBeNull();
});
