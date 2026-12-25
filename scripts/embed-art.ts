// Writes server/art.ts from assets/art/ (`bun run regen:art`): every PNG as a data: URI with
// its frame grid, keyed by file name. Grids come from assets/art/sheets.json
// ({"name": [rows, cols]}; missing = 1x1). Every sheet is embedded at half size: characters
// render at most 64 CSS px tall and backdrops at most 640 wide, so the full pixels would only
// cost bytes. The backdrops go into BEDS (see shared/swarm.ts), which is fetched separately.

// The gate's environment, for runs outside the gate.
process.env.LC_ALL = "C";
process.env.TZ = "UTC";
process.env.NODE_ENV = "test";
// Same rule as check.sh: 0 when unset, not digits, or past 2^53-1.
if (!process.env.SOURCE_DATE_EPOCH || !/^[0-9]+$/.test(process.env.SOURCE_DATE_EPOCH) || BigInt(process.env.SOURCE_DATE_EPOCH) > BigInt(Number.MAX_SAFE_INTEGER)) {
  process.env.SOURCE_DATE_EPOCH = "0";
}
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, fsyncSync, fstatSync, linkSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { uptime } from "node:os";
import { dirname, join } from "node:path";
import { crc32 as zlibCrc32, deflateSync, inflateSync } from "node:zlib";

/** The sheets that go into BEDS instead of ART. */
const BED_NAMES = new Set(["camp", "inn"]);

/** Writes all of `s`: one writeSync can write less, which would leave a cut-off pid. */
function writeAll(fd: number, s: string): void {
  const buf = Buffer.from(s, "utf8");
  let off = 0;
  while (off < buf.length) {
    const n = writeSync(fd, buf, off, buf.length - off, null);
    if (n <= 0) throw new Error("short write");
    off += n;
  }
}

function crc32(buf: Buffer): number {
  return zlibCrc32(buf) >>> 0;
}

/** Chunks with encoder or host state, dropped so the same pixels embed the same everywhere. */
const VOLATILE_PNG_CHUNKS = new Set(["tIME", "tEXt", "iTXt", "zTXt"]);

function pngChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/**
 * Nearest-neighbour halving of an 8-bit paletted, non-interlaced PNG whose rows all use
 * filter None; anything else throws. `cols` is the frame count across. An odd frame width
 * cannot halve, so each frame first loses its last column, which must be all palette index 0
 * (transparent in these sheets); an opaque column throws. That moves a frame's centre by at
 * most 1 source px.
 */
function halvePalettedPng(bytes: Buffer, cols = 1): Buffer {
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (bytes[24] !== 8 || bytes[25] !== 3) throw new Error("halve: expected an 8-bit paletted PNG");
  // Interlaced rows are not rows of pixels.
  if (bytes[26] !== 0 || bytes[27] !== 0 || bytes[28] !== 0) throw new Error("halve: expected a non-interlaced PNG with standard compression/filter bytes");
  // height * (width + 1) is the largest buffer allocated below; a crafted header could ask
  // for more than Buffer can hold.
  if (width % 2 || height % 2) throw new Error(`halve: ${width}x${height} does not halve evenly`);
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 2 ||
    height < 2 ||
    height * (width + 1) >= 2 ** 31
  ) {
    throw new Error(`halve: ${width}x${height} is not a plausible sheet size`);
  }
  const kept: Buffer[] = [];
  const idat: Buffer[] = [];
  let sawIend = false;
  // Position in `kept` of the first IHDR.
  let ihdrAt = -1;
  let hasPalette = false;
  for (let i = 8; i < bytes.length; ) {
    if (i + 12 > bytes.length) throw new Error("halve: truncated chunk header");
    const len = bytes.readUInt32BE(i);
    // subarray would silently cut the chunk short.
    if (len > bytes.length - i - 12) throw new Error("halve: chunk length exceeds file size");
    // latin1, because "ascii" masks the high bit and would read 0xC9 as "I".
    const type = bytes.toString("latin1", i + 4, i + 8);
    const data = bytes.subarray(i + 8, i + 8 + len);
    if (type === "IHDR") {
      if (data.length !== 13) throw new Error("halve: bad IHDR length");
      const ihdr = Buffer.from(data);
      ihdr.writeUInt32BE(width / 2, 0);
      ihdr.writeUInt32BE(height / 2, 4);
      if (ihdrAt < 0) ihdrAt = kept.length;
      kept.push(pngChunk(type, ihdr));
    } else if (type === "IDAT") idat.push(data);
    else if (type !== "IEND") {
      if (!VOLATILE_PNG_CHUNKS.has(type)) {
        if (type === "PLTE") hasPalette = true;
        kept.push(pngChunk(type, data));
      }
    } else sawIend = true;
    i += 12 + len;
    if (sawIend) break;
  }
  if (!sawIend) throw new Error("halve: missing IEND chunk");
  // One filter byte, then one byte per pixel.
  const stride = width + 1;
  let raw: Buffer;
  try {
    // The cap stops a small file from inflating to far more than its header claims.
    raw = inflateSync(Buffer.concat(idat), { maxOutputLength: height * stride });
  } catch (e) {
    if ((e as { code?: unknown }).code !== "ERR_BUFFER_TOO_LARGE") throw new Error(`halve: could not decompress the pixels: ${(e as Error).message}`);
    throw new Error(`halve: decompressed raster exceeds ${height * stride} bytes for ${width}x${height}`);
  }
  if (raw.length !== height * stride) throw new Error(`halve: decompressed raster is ${raw.length} bytes, expected ${height * stride}`);
  // Odd frame width: drop each frame's last column and correct the width in IHDR.
  let srcStride = stride;
  if (cols > 0 && width % cols === 0 && (width / cols) % 2 === 1 && width / cols > 1) {
    const frameW = width / cols;
    const trimmedWidth = width - cols;
    const trimmedStride = trimmedWidth + 1;
    const frameTail = frameW - 1;
    const trimmed = Buffer.alloc(trimmedStride * height);
    for (let y = 0; y < height; y++) {
      const row = y * stride;
      if (raw[row] !== 0) throw new Error("halve: row filter is not None; rewrite the sheet filter-0 first");
      const out = y * trimmedStride;
      trimmed[out] = 0;
      for (let f = 0; f < cols; f++) {
        const srcFrame = row + 1 + f * frameW;
        if (raw[srcFrame + frameTail] !== 0) {
          throw new Error(`halve: odd frame width ${frameW} with an opaque trailing column; re-slice the sheet even first`);
        }
        raw.copy(trimmed, out + 1 + f * frameTail, srcFrame, srcFrame + frameTail);
      }
    }
    if (ihdrAt < 0) throw new Error("halve: missing IHDR chunk");
    // A chunk is length(4) type(4) data crc(4), so the width is at 8.
    const ihdr = Buffer.from(kept[ihdrAt]!);
    ihdr.writeUInt32BE(trimmedWidth / 2, 8);
    kept[ihdrAt] = pngChunk("IHDR", ihdr.subarray(8, 21));
    srcStride = trimmedWidth + 1;
    raw = trimmed;
  }
  const halfW = (srcStride - 1) / 2;
  const halfH = height / 2;
  const small = Buffer.alloc((halfW + 1) * halfH);
  let src = 0;
  let dst = 0;
  for (let y = 0; y < halfH; y++) {
    if (raw[src] !== 0) throw new Error("halve: row filter is not None; rewrite the sheet filter-0 first");
    small[dst] = 0;
    src++;
    dst++;
    for (let x = 0; x < halfW; x++) {
      small[dst] = raw[src]!;
      src += 2;
      dst++;
    }
    src += srcStride;
  }
  if (!hasPalette) throw new Error("halve: paletted PNG has no PLTE chunk");
  // PNG requires PLTE and tRNS before IDAT: browsers ignore a later tRNS and draw the sheet opaque.
  return Buffer.concat([
    bytes.subarray(0, 8),
    ...kept,
    // Every option that changes the bytes is set, so a new zlib default cannot.
    pngChunk("IDAT", deflateSync(small, { level: 9, memLevel: 8, strategy: 0 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function projectRoot(from: string): string {
  for (let dir = from; ; dir = dirname(dir)) {
    if (Bun.file(join(dir, "paseo-plugin.json")).size > 0) return dir;
    if (dirname(dir) === dir) throw new Error("paseo-plugin.json not found above " + from);
  }
}

const root = projectRoot(import.meta.dir);
// The version on the "bun" line, read as awk's `$1 == "bun"` does in check.sh.
const pinMatch = /^[ \t]*bun\b[ \t]+(\S+)/m.exec(
  await Bun.file(join(root, ".tool-versions")).text().catch(() => ""),
);
const expectedBun = pinMatch?.[1];
if (!expectedBun || !/^[0-9.]+$/.test(expectedBun)) {
  throw new Error(
    `embed-art: no bun version in .tool-versions (read '${expectedBun ?? ""}')`,
  );
}
if (Bun.version !== expectedBun) {
  throw new Error(
    `embed-art: running on bun ${Bun.version}, need ${expectedBun} (.tool-versions)`,
  );
}
const artDir = join(root, "assets", "art");
let grids: Record<string, [number, number]> = {};
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// The sheets are read, built and published under the lock below: reading earlier could
// publish old sheets over a newer run's output.
const entries: string[] = [];
const bedEntries: string[] = [];
const seen = new Set<string>();
const target = join(root, "server", "art.ts");
let content = "";
async function snapshotSheets(): Promise<void> {
// Dotfiles are leftovers of an interrupted slice-art.sh. Code-unit order, so the output
// does not depend on the locale.
const pngFiles = readdirSync(artDir)
  .filter((f) => f.endsWith(".png") && !f.startsWith("."))
  .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
const pngSources = await Promise.all(pngFiles.map((f) => Bun.file(join(artDir, f)).arrayBuffer()));
for (let fi = 0; fi < pngFiles.length; fi++) {
  const file = pngFiles[fi]!;
  const name = file.slice(0, -4);
  seen.add(name);
  const source = Buffer.from(pngSources[fi]!);
  // 33 bytes: the signature and a whole IHDR chunk.
  if (source.length < 33 || !source.subarray(0, 8).equals(PNG_MAGIC) || source.readUInt32BE(8) !== 13 || source.toString("latin1", 12, 16) !== "IHDR") {
    throw new Error(`${file}: not a PNG`);
  }
  // Checked before the halving uses it: sheets.json is edited by hand.
  const [rows, cols] = grids[name] ?? [1, 1];
  if (!Number.isSafeInteger(rows) || !Number.isSafeInteger(cols) || rows < 1 || cols < 1) {
    throw new Error(`${file}: sheets.json grid must be positive integers, got [${rows}, ${cols}]`);
  }
  let bytes: Buffer;
  try {
    bytes = halvePalettedPng(source, cols);
  } catch (e) {
    throw new Error(`${file}: ${(e as Error).message}`);
  }
  // IHDR width and height.
  const w = bytes.readUInt32BE(16);
  const h = bytes.readUInt32BE(20);
  if (!Number.isSafeInteger(w) || !Number.isSafeInteger(h) || w < 1 || h < 1) {
    throw new Error(`${file}: PNG dimensions must be positive safe integers, got ${w}x${h}`);
  }
  if (w % cols || h % rows) throw new Error(`${file}: ${w}x${h} does not split into ${rows}x${cols} frames`);
  const meta = { rows, cols, frameW: w / cols, frameH: h / rows };
  (BED_NAMES.has(name) ? bedEntries : entries).push(
    `  ${JSON.stringify(name)}: { uri: "data:image/png;base64,${bytes.toString("base64")}", ...${JSON.stringify(meta)} },`,
  );
}
for (const name of Object.keys(grids)) {
  if (!seen.has(name)) throw new Error(`sheets.json names missing ${name}.png`);
}
for (const name of BED_NAMES) {
  if (!seen.has(name)) throw new Error(`BED_NAMES names missing ${name}.png`);
}
content = `// Generated by scripts/embed-art.ts from assets/art/. Do not edit.\nimport type { Sheet } from "../shared/swarm";\n\nexport const ART: Record<string, Sheet> = {\n${entries.join("\n")}\n};\n\n/** Backdrops (camp, inn), fetched only by the Graph tab and the empty list. */\nexport const BEDS: Record<string, Sheet> = {\n${bedEntries.join("\n")}\n};\n`;
}
// Written beside the target, synced and renamed, so a reader sees the old file or the new
// one, never a part.
const tmp = `${target}.tmp-${process.pid}-${randomUUID()}`;
// One run at a time. The pid is written to a private file that is then link()ed onto the
// lock path, so nobody sees an empty lock. Same scheme as claimLock in server/agysend.ts.
const lockPath = `${target}.lock`;
/** The inode this run published as its lock; null until claimed. */
let claimIdentity: { dev: bigint; ino: bigint } | null = null;
function captureClaimIdentity(fromFd: number): void {
  try {
    // bigint: 64-bit inode numbers do not fit a double.
    const st = fstatSync(fromFd, { bigint: true });
    claimIdentity = { dev: st.dev, ino: st.ino };
  } catch { claimIdentity = null; }
}
/** Whether the lock path still names this run's inode. False when it was never recorded. */
function stillHoldsClaim(): boolean {
  if (claimIdentity === null) return false;
  const cur = statSync(lockPath, { throwIfNoEntry: false, bigint: true });
  return !!cur && cur.dev === claimIdentity.dev && cur.ino === claimIdentity.ino;
}
function lockStamp(path: string): string | null {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(64);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, Math.max(0, n)).toString("utf8");
  } finally {
    closeSync(fd);
  }
}
/**
 * How long an empty lock is given to fill in before it counts as left by a crash. Only the
 * fallback for filesystems without hard links creates the lock before writing the pid.
 * Deadlines here use the monotonic clock, so a clock change cannot stretch them.
 */
const CLAIM_GRACE_MS = 1000;
async function settledLockStamp(path: string): Promise<string | null> {
  let stamp: string | null = null;
  try {
    stamp = lockStamp(path)?.trim() ?? null;
  } catch {
    return null; // holder vanished mid-read: retry the publish
  }
  if (stamp !== "") return stamp;
  // The attempt count bounds the wait even if sleeps return early.
  const deadline = performance.now() + CLAIM_GRACE_MS;
  for (let attempt = 0; attempt < 100 && performance.now() < deadline; attempt++) {
    await Bun.sleep(10);
    try {
      const again = lockStamp(path)?.trim() ?? null;
      if (again !== "") return again;
    } catch {
      return null; // holder vanished mid-read: retry the publish
    }
  }
  return stamp;
}
/** Slack for coarse file timestamps when the lock's mtime is compared with a start time. */
const START_SLACK_MS = 100;
/**
 * Whether the lock at `path`, stamped `stamp`, belongs to a running process. A live pid is not
 * enough: a lock left by a crash outlives its pid, which another process (or, in a restarted
 * container, this one) can get. So a lock older than the host's boot, or one with our pid older
 * than this process, is stale. Same rule as heldByLiveProcess in server/agysend.ts.
 */
function heldByLiveProcess(path: string, stamp: string): boolean {
  // Digits only, since Number() also accepts "1e3".
  const pid = /^[0-9]+$/.test(stamp) ? Number(stamp) : 0;
  // process.kill throws past the pid range, and signals a process group for 0.
  if (pid < 1 || pid > 2_147_483_647) return false;
  const since = pid === process.pid ? performance.timeOrigin : Date.now() - uptime() * 1000;
  const st = statSync(path, { throwIfNoEntry: false });
  if (st && st.mtimeMs < since - START_SLACK_MS) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
/** Removes a stale lock by renaming it aside; `expected` is the stamp judged stale. */
function reclaimStaleLock(path: string, expected: string): void {
  const trash = `${path}.stale.${process.pid}.${randomUUID()}`;
  try {
    renameSync(path, trash);
  } catch {
    return; // rival reclaimed or released first: the next publish decides
  }
  let stamp: string | null = null;
  try {
    stamp = readFileSync(trash, "utf8");
  } catch { /* unreadable claim is still the stale entry we renamed */ }
  if (stamp?.trim() === expected) {
    try { unlinkSync(trash); } catch { /* harmless */ }
  } else {
    // A successor's live lock was renamed: put it back if the name is free. link, because
    // rename would overwrite a third run's lock.
    try { linkSync(trash, path); unlinkSync(trash); }
    catch { try { unlinkSync(trash); } catch { /* absent */ } }
  }
}
let claimed = false;
// Wait up to 30 s for a live holder.
const lockDeadline = performance.now() + 30_000;
for (let attempt = 0; attempt < 10_000 && !claimed; attempt++) {
  const tmpClaim = `${lockPath}.tmp.${process.pid}.${randomUUID()}`;
  try {
    // A failure here is no rival's lock (unwritable folder, full disk), so it ends the run.
    const tfd = openSync(tmpClaim, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o644);
    try { writeAll(tfd, `${process.pid}\n`); } finally { closeSync(tfd); }
    try {
      linkSync(tmpClaim, lockPath);
      claimed = true;
      // From the private file: the lock path may already name another run's inode.
      const cfd = openSync(tmpClaim, "r");
      try { captureClaimIdentity(cfd); } finally { closeSync(cfd); }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") {
        // No hard links on this filesystem: create, then write.
        try {
          const fd = openSync(lockPath, "wx");
          try { writeAll(fd, `${process.pid}\n`); captureClaimIdentity(fd); } finally { closeSync(fd); }
          // A rival may have taken the lock while it was still empty.
          if (stillHoldsClaim()) {
            claimed = true;
            break;
          }
          claimIdentity = null;
        } catch { /* raced a publish: the stale check below decides */ }
      }
    }
  } finally {
    try { unlinkSync(tmpClaim); } catch { /* never created, or a harmless leftover */ }
  }
  if (claimed) break;
  const stamp = await settledLockStamp(lockPath);
  if (stamp === null) continue;
  if (heldByLiveProcess(lockPath, stamp)) {
    // An empty lock that keeps reappearing costs a grace period each time.
    if (performance.now() >= lockDeadline) break;
    await Bun.sleep(25);
    continue;
  }
  if (performance.now() >= lockDeadline) break;
  reclaimStaleLock(lockPath, stamp);
}
if (!claimed) {
  throw new Error(`embed-art: another run still holds ${lockPath} after 30 s`);
}
try {
// Read grids under the lock too, for the same reason as the sheets.
grids = await Bun.file(join(artDir, "sheets.json")).json();
await snapshotSheets();
// Leave an unchanged file and its mtime alone.
const existing = Bun.file(target).size > 0 ? await Bun.file(target).text() : null;
// The lock may have been taken over during the reads above.
if (!stillHoldsClaim()) {
  throw new Error(`embed-art: another run took ${lockPath} while the sheets were read`);
}
if (existing === content) {
  console.log(`embedded ${entries.length + bedEntries.length} images (${bedEntries.length} beds, unchanged)`);
} else {
  try {
    writeFileSync(tmp, content);
    // pack.sh ships only 0644, and writeFileSync applies the umask.
    chmodSync(tmp, 0o644);
    const fd = openSync(tmp, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // Again right before the rename: the sync can take long.
    if (!stillHoldsClaim()) throw new Error(`embed-art: another run took ${lockPath} before the write`);
    renameSync(tmp, target);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  console.log(`embedded ${entries.length + bedEntries.length} images (${bedEntries.length} beds)`);
}
} finally {
  // Release only our own claim: rename it aside, check the inode, and put it back if it is
  // another run's. Checking and then unlinking by name could remove a successor's lock.
  const mine = claimIdentity as { dev: bigint; ino: bigint } | null;
  if (mine !== null && stillHoldsClaim()) {
    const trash = `${lockPath}.stale.${process.pid}.${randomUUID()}`;
    try {
      renameSync(lockPath, trash);
      let ours = false;
      try {
        const st = statSync(trash, { bigint: true });
        ours = st.dev === mine.dev && st.ino === mine.ino;
      } catch { /* renamed claim vanished: nothing to release or restore */ }
      if (ours) {
        try { unlinkSync(trash); } catch { /* harmless */ }
      } else {
        try { linkSync(trash, lockPath); } catch { /* name taken: successor kept its place */ }
        try { unlinkSync(trash); } catch { /* absent */ }
      }
    } catch { /* released or reclaimed concurrently */ }
  }
}
