import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

// Wire budget for the browser bundle (review §9/§10): every visitor downloads
// the client entry plus client/ and shared/ (all five shared modules are
// imported by the client screens). The host minifies and transports the
// bundle, so this pins the gzip-9 sum of the shipped sources — a
// host-independent regression signal that needs no host build — rather than
// a guessed host byte count. Measured 150,341 bytes when pinned; the budget
// leaves ~10% headroom for a feature, and past that the bump is a conscious
// choice recorded here, not silent accretion. Server-side files (server/,
// index.server.ts) never reach the browser and stay out of the sum.
const CLIENT_BUNDLE_GZIP_BUDGET = 165_000;

test("shipped client sources stay within the wire budget", () => {
  const root = join(import.meta.dir, "..");
  const files = [
    "index.client.tsx",
    ...readdirSync(join(root, "client")).map((f) => join("client", f)),
    ...readdirSync(join(root, "shared")).map((f) => join("shared", f)),
  ].sort();
  let total = 0;
  for (const f of files) total += gzipSync(readFileSync(join(root, f)), { level: 9 }).length;
  expect(total).toBeLessThanOrEqual(CLIENT_BUNDLE_GZIP_BUDGET);
});
