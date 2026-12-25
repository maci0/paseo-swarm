import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

// Size budget for the client sources: the gzip length of index.client.tsx, client/ and
// shared/, concatenated in sorted order. The host bundles and minifies the real download, so
// this tracks growth without needing a host build. One stream, so moving code between files
// does not change it much. A missing directory, entry or file fails instead of counting as 0.
//
// Raise the budget only as a deliberate choice, and record the measured size whenever the
// sources change.
const CLIENT_BUNDLE_GZIP_BUDGET = 100_000;
const CLIENT_BUNDLE_PINNED_MEASURED = 98_864;

/** One shipped source. Opened nonblocking, so a path swapped to a fifo fails instead of hanging. */
function readShipped(root: string, rel: string): Buffer {
  const path = join(root, rel);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (e) {
    throw new Error(`${rel}: cannot open shipped source (${(e as { code?: unknown }).code ?? "open failed"})`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`${rel}: not a plain file`);
    const size = st.size;
    const out = Buffer.alloc(size);
    let off = 0;
    while (off < size) {
      const n = readSync(fd, out, off, size - off, off);
      if (n <= 0) break;
      off += n;
    }
    // A short read means the file is being rewritten. The stat below catches growth.
    if (off !== size) throw new Error(`${rel}: short read (${off} of ${size} bytes)`);
    const after = fstatSync(fd);
    if (!after.isFile() || after.size !== size || after.mtimeMs !== st.mtimeMs || after.ctimeMs !== st.ctimeMs || after.ino !== st.ino || after.dev !== st.dev) {
      throw new Error(`${rel}: changed during the read`);
    }
    return out;
  } finally {
    closeSync(fd);
  }
}

function shippedSources(root: string): string[] {
  // The entry must exist under this name.
  const entry = "index.client.tsx";
  const entryPath = join(root, entry);
  if (!statSync(entryPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`${entry}: shipped client entry missing`);
  }
  const files = [entry];
  for (const dir of ["client", "shared"]) {
    const dirPath = join(root, dir);
    if (!statSync(dirPath, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`${dir}/: shipped source directory missing`);
    }
    const names = readdirSync(dirPath).sort();
    if (names.length === 0) {
      throw new Error(`${dir}/: no shipped sources found`);
    }
    for (const name of names) {
      const rel = join(dir, name);
      if (!statSync(join(root, rel)).isFile()) {
        throw new Error(`${rel}: not a plain file`);
      }
      files.push(rel);
    }
  }
  return files.sort();
}

/** Size, times and inode of every listed file, to notice a change between listing and reading. */
function shippedFingerprint(root: string, files: string[]): string {
  return files.map((f) => {
    const st = statSync(join(root, f));
    if (!st.isFile()) throw new Error(`${f}: not a plain file`);
    return `${f}:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}:${st.dev}`;
  }).join("\n");
}

test("shipped client sources stay within the wire budget", () => {
  const root = join(import.meta.dir, "..");
  const files = shippedSources(root);
  expect(files.length).toBeGreaterThan(1);
  const fpBefore = shippedFingerprint(root, files);
  const body = Buffer.concat(files.map((f) => readShipped(root, f)));
  // Compared with a second read below.
  const bodyHash = createHash("sha256").update(body).digest("hex");
  // Level, memLevel and strategy are fixed, so the length depends only on the bytes.
  const packed = gzipSync(body, { level: 9, memLevel: 8, strategy: 0 });
  const total = packed.length;
  const again = gzipSync(body, { level: 9, memLevel: 8, strategy: 0 }).length;
  expect(again, "bundle measurement repeats A/A on unchanged bytes").toBe(total);
  // The gzip header: no flags, no time, no file name. A different header would shift the length.
  expect(packed[0]).toBe(0x1f);
  expect(packed[1]).toBe(0x8b);
  expect(packed[2]).toBe(8);
  expect(packed[3]).toBe(0);
  expect(packed.subarray(4, 8)).toEqual(Buffer.from([0, 0, 0, 0]));
  expect(packed[8]).toBe(2);
  expect(packed[9]).toBe(3);
  expect(total).toBeLessThanOrEqual(CLIENT_BUNDLE_GZIP_BUDGET);
  // Exact, so growth under the budget is noticed too.
  expect(total, "re-record CLIENT_BUNDLE_PINNED_MEASURED when shipped bytes move").toBe(CLIENT_BUNDLE_PINNED_MEASURED);
  // A source edited meanwhile makes the figure meaningless.
  const filesAfter = shippedSources(root);
  expect(filesAfter, "shipped source list changed during the bundle check").toEqual(files);
  expect(shippedFingerprint(root, filesAfter), "shipped source changed during the bundle check").toBe(fpBefore);
  // A same-size rewrite within one timestamp tick is only visible in the content.
  const hashAfter = createHash("sha256");
  for (const f of filesAfter) hashAfter.update(readShipped(root, f));
  expect(hashAfter.digest("hex"), "shipped source content changed during the bundle check").toBe(bodyHash);
});

/** The check itself, on synthetic bytes: doubled input exceeds the budget, and small edits move the length. */
test("bundle verdict: a planted slowdown (doubled bytes) fails, a content swap moves the pin", () => {
  const opts = { level: 9, memLevel: 8, strategy: 0 } as const;
  // Lines that differ, so the doubled stream does not compress to one back-reference. BigInt,
  // because the product passes 2^53.
  const base = Buffer.from(Array.from({ length: 14000 }, (_, i) => `export const x${i} = ${Number((BigInt(i) * 2654435761n) % 100000n)};\n`).join(""));
  const baseLen = gzipSync(base, opts).length;
  expect(baseLen).toBeLessThan(CLIENT_BUNDLE_GZIP_BUDGET);
  const doubledLen = gzipSync(Buffer.concat([base, base]), opts).length;
  expect(doubledLen, "doubled shipped bytes must exceed the single-stream verdict").toBeGreaterThan(baseLen);
  expect(doubledLen).toBeGreaterThan(CLIENT_BUNDLE_GZIP_BUDGET);
  const againBase = gzipSync(base, opts).length;
  expect(againBase, "bundle tool repeats A/A interleaved with a candidate").toBe(baseLen);
  const swapped = Buffer.from(base.toString("utf8").replace("x1 = 35761;", "x1 = 35762;"));
  expect(swapped.length).toBe(base.length);
  expect(gzipSync(swapped, opts).length).not.toBe(baseLen);
  // One added line stays under the budget and still moves the length.
  const creepLen = gzipSync(Buffer.concat([base, Buffer.from("export const creep=1;\n")]), opts).length;
  expect(creepLen, "small shipped creep moves the pinned measurement").not.toBe(baseLen);
  expect(creepLen, "small creep stays under the absolute budget (pin-only verdict)").toBeLessThan(CLIENT_BUNDLE_GZIP_BUDGET);
});
