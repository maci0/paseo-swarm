// Writes server/art.ts: every PNG in assets/art/ as a data: URI with its frame grid, keyed by
// file name. Grids come from assets/art/sheets.json ({"name": [rows, cols]}); missing = 1x1.
// Every sheet is embedded at half size: characters render at most 64 CSS px tall
// (frameH 96 -> 48 still meets 1x there, and pixel art scales nearest-neighbour), the inn
// renders at most 640 CSS px wide and the camp is a faint background under the Hive cards,
// so full-resolution source pixels only cost bytes on the wire. The backdrops (camp, inn)
// are also split into BEDS (see shared/swarm.ts): the Graph tab and the empty list fetch
// them alone, after the character sheets.
// Run after changing art: bun scripts/embed-art.ts
// Pin locale/timezone/SDE in-process like scripts/preflight.ts and
// scripts/lint-tree.ts: the gate
// exports LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=0, but the standalone
// `bun scripts/embed-art.ts` / `bun run regen:art` loop inherits the ambient
// env, so a tool that honors SDE/locale could embed differently locally
// than the gate/CI verdict. Setting process.env here, before any read,
// makes this entry point share the gate's environment.
process.env.LC_ALL = "C";
process.env.TZ = "UTC";
process.env.NODE_ENV = "test";
// Honor a caller's SOURCE_DATE_EPOCH (reproducible-builds.org: the caller
// owns the epoch); default 0 when unset or not a plain integer, so local
// and CI share one epoch either way. A digit string past the safe-integer
// range (e.g. 99999999999999999999) also defaults: exported verbatim, it would
// be parsed by downstream tools into int64/double with clamp/wrap/rounding
// divergence, while BigInt keeps the comparison exact and the honored
// string itself untouched.
if (!process.env.SOURCE_DATE_EPOCH || !/^[0-9]+$/.test(process.env.SOURCE_DATE_EPOCH) || BigInt(process.env.SOURCE_DATE_EPOCH) > BigInt(Number.MAX_SAFE_INTEGER)) {
  process.env.SOURCE_DATE_EPOCH = "0";
}
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, fsyncSync, fstatSync, linkSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { crc32 as zlibCrc32, deflateSync, inflateSync } from "node:zlib";

/**
 * Every sheet embeds at 1/2 linear size (1/4 the pixels): backdrops render <=640 CSS px
 * wide, characters <=64 CSS px tall against a halved 48px frame, both nearest-neighbour.
 * BED_NAMES below is the subset split into BEDS; it is not the halved set.
 */
const BED_NAMES = new Set(["camp", "inn"]);

/** Writes every byte of `s` to `fd`: one writeSync can return short (RLIMIT_FSIZE/quota), leaving a truncated pid stamp in the published claim. Throws on zero progress so the existing fall-through lanes decide. */
function writeAll(fd: number, s: string): void {
  const buf = Buffer.from(s, "utf8");
  let off = 0;
  while (off < buf.length) {
    const n = writeSync(fd, buf, off, buf.length - off, null);
    if (n <= 0) throw new Error("short write");
    off += n;
  }
}

// node:zlib crc32 is the same CRC-32/ISO-HDLC in C. No speed-up over a
// hand-rolled table loop is claimed from it here: no interleaved
// base-vs-candidate run with host, harness and noise floor recorded decides
// this. The output is proof-checked against an independent reference over
// the shipped chunks in tests/agysend.test.ts, which is what makes the
// generated server/art.ts byte-identical, not a recorded figure.
function crc32(buf: Buffer): number {
  return zlibCrc32(buf) >>> 0;
}

/** Ancillary chunks that carry encoder/host state, not pixels: dropped so identical pixels embed identically on any host/time. */
const VOLATILE_PNG_CHUNKS = new Set(["tIME", "tEXt", "iTXt", "zTXt"]);

/**
 * Strip volatile ancillary chunks (tIME, tEXt/iTXt/zTXt) from a PNG buffer.
 * tIME carries the encoder's wall-clock and the text chunks routinely carry
 * Creation Time / host / tool strings (slice-art.sh already excludes tIME
 * for sheets it cuts), so the same pixels otherwise embed to different
 * bytes depending on when/where a sheet was last re-cut — the generated
 * server/art.ts must be a pure function of pixel content. Remaining chunks
 * are copied verbatim (length/CRC included, so a malformed chunk still
 * refuses rather than passing through truncated).
 *
 * The only caller is the snapshot walk, on halvePalettedPng output. That
 * output never struck a second walk: halve already drops exactly these
 * VOLATILE_PNG_CHUNKS types in its own chunk walk (see the volatile lane
 * there), and its output ends at its IEND chunk, so a strip of it could
 * only ever return its input untouched (no spans — the common case the
 * old walk was already optimized for) after re-decoding every chunk type
 * a second time. The strip therefore happens entirely inside halve's
 * walk, and this function's former whole-file validating walk is gone:
 * what it still refuses — too-short/truncated/exceeding/missing-IEND —
 * halve's walk already refuses on the source bytes before any halving
 * (too-short reads are bounds-checked there as a truncated header), and
 * the volatile-span equivalence (kept chunks verbatim incl. length/CRC,
 * volatile dropped) is pinned end-to-end by tests/native.test.ts.
 */
function stripPngVolatile(bytes: Buffer): Buffer {
  return bytes;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/**
 * Nearest-neighbour halving of an 8-bit paletted PNG (the palette passes through; only the
 * sample grid changes). Every row must use filter None, as the sheets are written; anything
 * filtered throws instead of being silently scrambled. `cols` is the frame count across:
 * an odd frame width (91px frames) cannot halve into equal frames, so the frame's trailing
 * column is dropped first — only when every pixel there is palette index 0 (the sheets'
 * transparent index, tRNS [0]): an opaque trailing column refuses instead of being cut.
 * Halved frames are then (frameW-1)/2 wide, shifting a frame's centre <=1 source px.
 */
function halvePalettedPng(bytes: Buffer, cols = 1): Buffer {
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (bytes[24] !== 8 || bytes[25] !== 3) throw new Error("halve: expected an 8-bit paletted PNG");
  // Compression/filter bytes must be 0 and interlace 0: an interlaced (Adam7) raster is not
  // rows of pixels, so the stride walk below would scramble it instead of refusing it. The
  // halved-sheets proof in tests/art.test.ts pins the current sheets non-interlaced; refuse here too,
  // so a future interlaced sheet fails at embed time, not as a garbled ship.
  if (bytes[26] !== 0 || bytes[27] !== 0 || bytes[28] !== 0) throw new Error("halve: expected a non-interlaced PNG with standard compression/filter bytes");
  if (width % 2 || height % 2) throw new Error(`halve: ${width}x${height} does not halve evenly`);
  // A crafted header can claim 4e9x4e9: the full raster below would overflow
  // Buffer.alloc's cap and throw a bare RangeError. Cap the full raster size first
  // (real backdrops are ~1e6 px; 2^31 bytes is far above any sheet this tool embeds).
  // The cap is height*(width+1), the largest allocation this function makes: the
  // inflate cap and the trimmed raster are exactly that size, and the halved raster
  // is a quarter of it. Bounding only the halved product let a 65536x65536 header
  // through ((32769*32768 < 2^31) while height*(width+1) = 4295032832 > 2^32-1),
  // which then threw that bare RangeError from inflateSync's maxOutputLength
  // instead of this refusal. A dimension >= 2^53 cannot be halved exactly in a
  // double (width/1e21 rounds), so require safe integers before any width/2 math,
  // as the main walk does.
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
  // Kept-chunk indices recorded in the walk itself: IHDR/PLTE positions are
  // knowable where each chunk is classified, so neither the odd-frame IHDR
  // rewrite nor the PLTE splice below re-walks `kept` decoding chunk types.
  // Same first-index verdicts as those walks (IHDR/PLTE each recorded once,
  // at their first kept position).
  let ihdrAt = -1;
  let plteAt = -1;
  for (let i = 8; i < bytes.length; ) {
    // A chunk header claiming more bytes than the file holds would truncate `data`
    // via subarray and be re-emitted shorter (with a fresh length/CRC) as if whole.
    if (i + 12 > bytes.length) throw new Error("halve: truncated chunk header");
    const len = bytes.readUInt32BE(i);
    if (len > bytes.length - i - 12) throw new Error("halve: chunk length exceeds file size");
    // "latin1", never "ascii": Node/Bun's ascii decode masks the high bit
    // (0xC9 reads back "I"), so a chunk typed [0xC9,"DAT"] decoded as "IDAT"
    // and a text chunk typed [0xD0,0xCC,0xC4,0xC5] as "PLTE" — the alias
    // dropped its bytes into the pixel stream (or spliced the halved IDAT
    // after it) instead of keeping the chunk verbatim. PNG type bytes are
    // ASCII letters by spec; latin1 keeps every byte distinct, so only a
    // genuinely letter-typed chunk classifies as IHDR/PLTE/IDAT/IEND.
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
      // Volatile chunks are dropped here, in the only walk (see
      // stripPngVolatile: its whole effect on a halve result would be
      // removing exactly these types, so the caller's strip call is now a
      // no-copy identity instead of a second chunk walk per sheet).
      if (!VOLATILE_PNG_CHUNKS.has(type)) {
        if (type === "PLTE" && plteAt < 0) plteAt = kept.length;
        kept.push(pngChunk(type, data));
      }
    } else sawIend = true;
    i += 12 + len;
    if (sawIend) break;
  }
  if (!sawIend) throw new Error("halve: missing IEND chunk");
  const stride = width + 1;
  // Cap the inflate at the one exact raster size this header can legitimately hold:
  // a crafted IDAT inflating far past it (a 51KB file decompressing to 50MB under a
  // 2x2 header) would otherwise allocate the whole bomb before the length check
  // below can refuse it. The cap product height*stride is the 2^31 guard above,
  // so the cap itself stays exact and inside Buffer's limits.
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idat), { maxOutputLength: height * stride });
  } catch {
    throw new Error(`halve: decompressed raster exceeds ${height * stride} bytes for ${width}x${height}`);
  }
  // Exact length, not a last-kept-byte probe: a raster short by its final rows passed the
  // probe and emitted zeroed pixels for the missing tail instead of refusing the file.
  if (raw.length !== height * stride) throw new Error(`halve: decompressed raster is ${raw.length} bytes, expected ${height * stride}`);
  // Odd frame width: the kept IHDR above already wrote width/2, which no longer splits
  // into `cols` equal frames. Drop each frame's last column (see doc) and rewrite IHDR
  // width to (width - cols) / 2; the sampling walk below strides the trimmed raster.
  // Even frames skip this entirely and keep the width/2 IHDR.
  let srcStride = stride;
  if (cols > 0 && width % cols === 0 && (width / cols) % 2 === 1 && width / cols > 1) {
    const frameW = width / cols;
    const trimmedWidth = width - cols;
    // Frame-constant sums hoisted verbatim (same integer sums, same indices):
    // `trimmedWidth + 1` was recomputed per row in `y * (trimmedWidth + 1)`
    // and in the allocation, and `frameW - 1` per frame in both the trailing
    // check and the copy destination span. The emitted bytes are unchanged —
    // pinned by the regen-freshness gate.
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
    // ihdrAt was recorded in the chunk walk above (first IHDR position, -1 if none).
    if (ihdrAt < 0) throw new Error("halve: missing IHDR chunk");
    // kept[ihdrAt] is length(4)+type(4)+data(13)+crc(4); rewrite its width field in place.
    const ihdr = Buffer.from(kept[ihdrAt]!);
    ihdr.writeUInt32BE(trimmedWidth / 2, 8);
    kept[ihdrAt] = pngChunk("IHDR", ihdr.subarray(8, 21));
    srcStride = trimmedWidth + 1;
    raw = trimmed;
  }
  // Hoisted halved dimensions: the (possibly trimmed) source width is even, so these
  // are the same values the per-row/per-pixel bounds recomputed each iteration.
  const halfW = (srcStride - 1) / 2;
  const halfH = height / 2;
  const small = Buffer.alloc((halfW + 1) * halfH);
  // Walking offsets: src advances by 2 per kept pixel and srcStride per row.
  // No speed-up is claimed for the walking form over per-pixel multiplies (none
  // was recorded beside an interleaved base); byte-identical output is what is
  // pinned by the regen-freshness gate and the CRC test in tests/agysend.test.ts.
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
    // src sits one srcStride past this row's filter byte; one more stride is next row's.
    src += srcStride;
  }
  // Without PLTE, slice(0, 0) would drop IHDR too, emitting a signature + IDAT
  // with no header at all. A paletted PNG must carry its palette. plteAt was
  // recorded in the chunk walk above (first kept PLTE position, -1 if none).
  if (plteAt < 0) throw new Error("halve: paletted PNG has no PLTE chunk");
  // Keep every non-IDAT chunk (tRNS/gAMA/...), inserting the halved IDAT right after PLTE
  // as PNG requires; slicing to PLTE silently dropped a future sheet's transparency.
  return Buffer.concat([
    bytes.subarray(0, 8),
    ...kept.slice(0, plteAt + 1),
    // Pin every zlib knob that can move IDAT bytes: level alone leaves
    // memLevel/strategy to the host default (8/Z_DEFAULT_STRATEGY today,
    // but a future Bun/zlib default change would re-emit every halved
    // sheet differently on the same pixels). strategy 0 is
    // Z_DEFAULT_STRATEGY spelled out; memLevel 8 matches the current
    // default, so shipped bytes are unchanged today.
    pngChunk("IDAT", deflateSync(small, { level: 9, memLevel: 8, strategy: 0 })),
    ...kept.slice(plteAt + 1),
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
// Pin-checked like the gate/typecheck/preflight: this writes the shipped
// server/art.ts, so an ambient Bun must not produce it either. Read the pin
// from .tool-versions (the asdf/mise source) and fail closed when unreadable
// instead of duplicating the literal here to drift from it.
// Same reading as scripts/preflight.ts (`/^[ \t]*bun\b[ \t]+(\S+)/m`, the
// awk `$1 == "bun"` shape): leading blanks and trailing tokens (a
// comment) on the bun line are ignored, and the word boundary keeps a
// longer tool name (`bunx 9.9.9`) from being read as the pin. The
// line-anchored `$` form refused pin files the gate accepted.
const pinMatch = /^[ \t]*bun\b[ \t]+(\S+)/m.exec(
  await Bun.file(join(root, ".tool-versions")).text().catch((e: unknown) => {
    // Name the refusal here, not only in the throw below: an unreadable pin
    // file decides nothing about generation (no pin, no output), and the
    // empty-string lane must not read as "pin file present but empty".
    console.error(`embed-art: could not read .tool-versions (${e instanceof Error ? e.message : String(e)}); refusing generation (decides nothing)`);
    return "";
  }),
);
const expectedBun = pinMatch?.[1];
if (!expectedBun || !/^[0-9.]+$/.test(expectedBun)) {
  throw new Error(
    `embed-art: could not read bun pin from .tool-versions ('${expectedBun ?? ""}') — refusing to generate server/art.ts without a named pin`,
  );
}
if (Bun.version !== expectedBun) {
  throw new Error(
    `embed-art: bun ${Bun.version} running, generation is pinned to bun ${expectedBun} (.tool-versions, packageManager, CI) — refusing to generate server/art.ts on the ambient toolchain; install bun ${expectedBun} first`,
  );
}
const artDir = join(root, "assets", "art");
let grids: Record<string, [number, number]> = {};
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// The sheet snapshot, content build and publish all run under the lock below:
// reading before the claim let a run that waited out a rival rename a stale
// snapshot over the rival's newer output (proven: a stopped run overwrote a
// finished run's patched sheet with its pre-lock bytes).
const entries: string[] = [];
const bedEntries: string[] = [];
const seen = new Set<string>();
const target = join(root, "server", "art.ts");
let content = "";
async function snapshotSheets(): Promise<void> {
// Read every sheet concurrently (indexed Promise.all keeps sorted order). No
// speed-up over sequential reads is claimed (none was recorded beside an
// interleaved base); the sorted entry order is what the regen gate pins.
// Drop dotfiles (slice-art.sh's `.slice-out.*.png` publish temp, editor backups):
// a killed slice-art leaves one beside its target and it must never embed as a
// shipped sheet — the artifact is a pure function of the named sheets, not of
// whatever scratch a previous interrupted run left in the directory.
// `.sort()` here is JS code-unit order (never locale-aware), so entry order
// cannot drift with LC_ALL; the explicit comparator pins that contract.
const pngFiles = readdirSync(artDir)
  .filter((f) => f.endsWith(".png") && !f.startsWith("."))
  .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
const pngSources = await Promise.all(pngFiles.map((f) => Bun.file(join(artDir, f)).arrayBuffer()));
for (let fi = 0; fi < pngFiles.length; fi++) {
  const file = pngFiles[fi]!;
  const name = file.slice(0, -4);
  seen.add(name);
  const source = Buffer.from(pngSources[fi]!);
  // Refuse a non-PNG or truncated file instead of reading garbage or throwing a bare RangeError.
  // Require the full IHDR chunk (length + "IHDR" + 13 data bytes + CRC = bytes 8..33), so the
  // width/height reads below are in bounds and come from an actual IHDR, not any 24-byte file.
  // The type probe is latin1 (not ascii, whose decode masks the high bit — see the
  // chunk walk in halvePalettedPng), so a high-bit alias of "IHDR" never passes here.
  if (source.length < 33 || !source.subarray(0, 8).equals(PNG_MAGIC) || source.readUInt32BE(8) !== 13 || source.toString("latin1", 12, 16) !== "IHDR") {
    throw new Error(`${file}: not a PNG`);
  }
  // Refuse a corrupt grid before it reaches halvePalettedPng: a string/fractional
  // cols ("4", 2.5 from a hand-edited sheets.json) would otherwise be coerced by
  // `%`/`/`/`<` inside the halve (364 % "4" === 0, frameW 91 odd) and drive the
  // trim lane before the refusal below could name the grid as the fault.
  const [rows, cols] = grids[name] ?? [1, 1];
  if (!Number.isSafeInteger(rows) || !Number.isSafeInteger(cols) || rows < 1 || cols < 1) {
    throw new Error(`${file}: sheets.json grid must be positive integers, got [${rows}, ${cols}]`);
  }
  // halvePalettedPng already drops volatile chunks in its only walk (see
  // stripPngVolatile); this call is that lane's named step on the
  // published bytes, now a no-copy identity over the halved buffer.
  const bytes = stripPngVolatile(halvePalettedPng(source, cols));
  // PNG IHDR: width and height are big-endian u32 at bytes 16 and 20.
  const w = bytes.readUInt32BE(16);
  const h = bytes.readUInt32BE(20);
  // A 0 dimension passes `0 % n == 0` and would emit frameW/frameH 0, which the Sheet schema
  // (positive int) rejects; a dimension above 2^53 cannot be split exactly in a double.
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
content = `// Generated by scripts/embed-art.ts from assets/art/. Do not edit.\nimport type { Sheet } from "../shared/swarm";\n\nexport const ART: Record<string, Sheet> = {\n${entries.join("\n")}\n};\n\n/** Backdrops (camp, inn), fetched only by the Graph tab and the empty list. */\nexport const BEDS: Record<string, Sheet> = {\n${bedEntries.join("\n")}\n};\n`;
}
// Write to a temp file in the same directory, fsync, then rename: a crash or a concurrent
// reader mid-write sees the old file or the new one, never a half-written server/art.ts.
// (Bun.write to the target truncates in place, so an interrupted run corrupts the module.)
// The pid + random suffix keeps concurrent runs from sharing a temp path.
const tmp = `${target}.tmp-${process.pid}-${randomUUID()}`;
// Acquire the sibling lock before the unchanged check: two concurrent runs must not
// both read "changed", then rename over each other (last rename wins, either content
// is whole, but the loser's mtime churn defeats the no-op skip). Publish-by-link
// (the server/agysend.ts claimLock pattern): the pid is written into a private temp
// and link()ed onto the claim path, so no rival can observe an empty claim (the
// old create-then-write window read as stale) or unlink a successor's lock after a
// stale check. A crashed holder's left-over is reclaimed by rename-aside verified
// against the stamp read earlier, and release unlinks only while the directory
// still names the inode this run published.
const lockPath = `${target}.lock`;
/** Identity (dev, ino) of this run's published claim inode: the inode link()/create published, never whatever the claim path names later. Null only until a successful claim captures it, so the post-await re-validation fails closed (mirrors ClaimId in server/agysend.ts). */
let claimIdentity: { dev: bigint; ino: bigint } | null = null;
function captureClaimIdentity(fromFd: number): void {
  try {
    // Bigint stats: ino/dev are 64-bit on real filesystems and collapse
    // onto neighbouring values as doubles past 2^53, so two distinct
    // inodes could read as this run's claim and a rival lock release.
    const st = fstatSync(fromFd, { bigint: true });
    claimIdentity = { dev: st.dev, ino: st.ino };
  } catch { claimIdentity = null; }
}
/** Whether the claim path still names the inode this run published; a claim with no captured identity (capture stat failed) proves nothing, so the publish refuses rather than writing under a possible rival. */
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
 * Grace for an empty claim stamp before it reads as a crashed publisher's
 * stale entry (mirrors settledStamp in server/agysend.ts). The link publish
 * never shows an empty stamp, but the EPERM fallback below creates the claim
 * empty and writes the pid next: a rival reading in that gap must not reclaim
 * a live holder (rename-aside orphans the holder's pid write, and both
 * processes then hold the lock). A holder stalled in the gap fills its pid
 * within the grace; a crashed publisher's empty lock stays empty and is
 * reclaimed as before. `await` is available here, so this sleeps on
 * Bun.sleep rather than spinning. Both deadlines below run on the monotonic
 * clock, not Date.now(): a wall-clock step backward would stretch a
 * Date.now() deadline by the whole step (pinning the grace or the 30 s
 * wait for an hour past a 1 h step), and a step forward would expire a
 * live holder's wait at once — the mirror in server/agysend.ts
 * (settledStamp/claimLock) uses performance.now() for the same reason.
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
  // Both bounds decide: the 1 s wall grace (a holder stalled in the publish
  // gap fills its pid well inside it) and a 100-attempt count beside it, so
  // a backward monotonic step or a Bun.sleep that returns early cannot
  // stretch the grace into thousands of reads — the attempt count is the
  // load-independent bound, the wall figure only labels it.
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
  // Still empty past the grace: a crashed publisher. Return the settled
  // empty stamp so reclaimStaleLock's expected value matches the renamed entry.
  return stamp;
}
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
    try { unlinkSync(trash); } catch { /* leftover trash is harmless */ }
  } else {
    // Renamed a successor's live lock: put it back only if the name is still
    // free. link(), never rename(): rename would overwrite a third holder.
    try { linkSync(trash, path); unlinkSync(trash); }
    catch { try { unlinkSync(trash); } catch { /* absent */ } }
  }
}
let claimed = false;
// Bounded wait on a live holder, by monotonic elapsed time rather than attempt count: a
// holder's runtime here is 24 PNG reads + halving + a 754 KB fsync, which on a
// cold or loaded host exceeds the old 20 x 25 ms (~0.5 s), so a second run
// failed "could not acquire" while the first was still legitimately working
// (reproduced with a 2 s live holder: exit 1 at 0.58 s). Wait up to 30 s for
// the holder to finish or die (the stale reclaim below still reclaims a dead
// pid at any attempt); past that, fail rather than spin forever.
const lockDeadline = performance.now() + 30_000;
for (let attempt = 0; attempt < 10_000 && !claimed; attempt++) {
  // Publish-by-link: write the pid into a private temp, then linkSync it onto
  // the claim path. link() is atomic test-and-set and exposes only the
  // completed file, so no rival can observe (and reclaim) this claim mid-publish.
  // The temp name carries a random suffix (like `tmp`/`trash` above), not pid
  // alone: a pid-only name is predictable and shared with any recycled-pid
  // successor's leftover, where unique-per-attempt names keep publish inodes private.
  const tmpClaim = `${lockPath}.tmp.${process.pid}.${randomUUID()}`;
  try {
    const tfd = openSync(tmpClaim, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o644);
    try { writeAll(tfd, `${process.pid}\n`); } finally { closeSync(tfd); }
    try {
      linkSync(tmpClaim, lockPath);
      claimed = true;
      // Identity of the inode we linked, not whatever the path names now:
      // captureClaimIdentity(lockPath) adopting a rival's inode (a claim
      // reclaimed between the link and the stat) makes stillHoldsClaim read
      // true for a lock this run no longer holds. The temp names that same
      // inode after link(), so stat it before the finally unlinks its name
      // (mirrors claimId(tmp) in server/agysend.ts).
      const cfd = openSync(tmpClaim, "r");
      try { captureClaimIdentity(cfd); } finally { closeSync(cfd); }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") {
        // This filesystem will not hard-link (EPERM/EXDEV/...): legacy
        // create-then-write, best effort where link() cannot serve.
        try {
          const fd = openSync(lockPath, "wx");
          try { writeAll(fd, `${process.pid}\n`); captureClaimIdentity(fd); } finally { closeSync(fd); }
          // Adoption hazard (mirrors claimLock in server/agysend.ts): a
          // publisher stalled past the grace in the empty window has its
          // entry renamed aside by a rival, so the pid above may have landed
          // in an orphan while lockPath names the rival's inode. Only a
          // claim still naming our inode with our pid is ours; otherwise
          // fall through to the held/stale read instead of publishing.
          if (stillHoldsClaim()) {
            claimed = true;
            break;
          }
          // Not ours: lockPath names a rival's inode (or is gone); never unlink it.
          claimIdentity = null;
        } catch { /* raced a publish: the stale check below decides */ }
      }
    } finally {
      try { unlinkSync(tmpClaim); } catch { /* leftover temp is harmless */ }
    }
  } catch { /* temp write failed: fall through to the held/stale read below */ }
  if (claimed) break;
  // Held by someone: a dead holder's stale lock is reclaimed, a live one's is not.
  // settledLockStamp out-waits the fallback publisher's empty window (see
  // there): an empty stamp here is a crashed publisher, never a live claim
  // mid-write.
  const stamp = await settledLockStamp(lockPath);
  if (stamp === null) continue;
  let holderAlive = false;
  // Plain decimal only, as written below (process.pid): Number() alone reads
  // "1e3"/"0x10" as a live pid. Bounded by the pid_t range process.kill
  // accepts: a safe-integer stamp past it (e.g. "4294967296" from a
  // foreign/corrupt lock) throws TypeError there, which read as a dead
  // holder and reclaimed a lock this process cannot even address — treat
  // it as garbage (no live holder can be named by it), falling through to
  // the reclaim below. Mirrors claimLock in server/agysend.ts.
  if (/^[0-9]+$/.test(stamp)) {
    const holderPid = Number(stamp);
    if (Number.isSafeInteger(holderPid) && holderPid > 0 && holderPid <= 2_147_483_647) {
      try { process.kill(holderPid, 0); holderAlive = true; }
      catch (ke) { holderAlive = (ke as NodeJS.ErrnoException).code === "EPERM"; }
    }
  }
  if (holderAlive) {
    if (performance.now() >= lockDeadline) break;
    await Bun.sleep(25);
    continue;
  }
  // Past the wait, fail rather than spin: the live-holder branch above checks
  // lockDeadline, but an empty stamp costs a 1 s settled grace per attempt, so
  // a lock repeatedly recreated empty (a stalled EPERM-fallback publisher, a
  // foreign loop) would otherwise reclaim-and-retry toward the 10,000-attempt
  // cap (~2.8 h of grace sleeps) instead of the documented 30 s refusal.
  if (performance.now() >= lockDeadline) break;
  // Dead pid, garbage, or empty (a crashed pre-publish run): never
  // read-check-then-unlink — a successor recreated between the check and the
  // unlink would be destroyed. Rename-aside verified by stamp instead.
  reclaimStaleLock(lockPath, stamp);
}
if (!claimed) {
  // Yielding the lock to a live holder past the wait decides nothing about
  // this run's output: say so on stderr before the refusal, so a gate log
  // shows a contended run beside the failure instead of a bare exit 1.
  console.error(`embed-art: another run holds ${lockPath} past the wait; nothing generated (decides nothing; refusing)`);
  throw new Error(`embed-art: could not acquire ${lockPath} (another run holds it)`);
}
try {
// Read grids under the lock too (like the sheets below): a run that waited out
// a rival then embeds a pre-lock grid, renaming over the rival's newer grid
// with stale frame splits (same interleaving the sheets were moved under).
grids = await Bun.file(join(artDir, "sheets.json")).json();
await snapshotSheets();
// Unchanged output leaves the file (and its mtime) alone: the gate runs this on
// every check, and rewriting 324 KB each time invalidated every downstream
// cache/dependents on a clean tree for a no-op.
const existing = Bun.file(target).size > 0 ? await Bun.file(target).text() : null;
// Re-validate the claim after the await: a rival that falsely reclaimed this
// claim while the read was in flight (rename-aside + republish) now holds the
// lock, and renaming over target here would defeat the no-op skip and churn
// mtime under a second holder. Refuse before touching target (mirrors
// stillHoldsClaim in server/agysend.ts). The release check in finally still
// guards the unlink by pid + dev/ino either way.
if (!stillHoldsClaim()) {
  throw new Error(`embed-art: lost ${lockPath} to a rival reclaim while reading (another run holds it)`);
}
if (existing === content) {
  console.log(`embedded ${entries.length + bedEntries.length} images (${bedEntries.length} beds, unchanged)`);
} else {
  try {
    writeFileSync(tmp, content);
    // Pin the published mode: writeFileSync creates 0666 & ~umask (0600 under
    // umask 077), and `bun pm pack` copies on-disk modes verbatim into the
    // tarball, so the shipped artifact would differ by the publisher's umask.
    chmodSync(tmp, 0o644);
    const fd = openSync(tmp, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // Re-validate immediately before the rename, not only after the read: a
    // rival that reclaimed this claim during the fsync above (stalled past
    // the empty-grace, or a dead-pid verdict across a stop) already
    // published newer output; this rename would silently overwrite it.
    if (!stillHoldsClaim()) throw new Error(`embed-art: lost ${lockPath} to a rival reclaim while publishing (another run holds it)`);
    renameSync(tmp, target);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  console.log(`embedded ${entries.length + bedEntries.length} images (${bedEntries.length} beds)`);
}
} finally {
  // Release only our own claim by atomic rename-aside, never stat-then-unlink
  // by name: statSync then unlinking the claim path has a gap where a rival
  // (rename-aside ours, link theirs) publishes its own lock, and the name
  // unlink then deletes the successor's live lock while it still publishes —
  // a third run can then claim concurrently. Rename claims exactly one inode
  // in one step; verify dev+ino on the renamed file, delete only if ours,
  // else put the successor's lock back with link() when the name is free
  // (mirrors releaseLock/reclaimStaleLock in seen.ts; rename, never by the
  // name, so a third holder published into the gap is never overwritten).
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
        try { unlinkSync(trash); } catch { /* leftover trash is harmless */ }
      } else {
        try { linkSync(trash, lockPath); } catch { /* name taken: successor kept its place */ }
        try { unlinkSync(trash); } catch { /* absent */ }
      }
    } catch { /* released or reclaimed concurrently */ }
  }
}
for (const name of BED_NAMES) {
  if (!seen.has(name)) throw new Error(`BED_NAMES names missing ${name}.png`);
}
