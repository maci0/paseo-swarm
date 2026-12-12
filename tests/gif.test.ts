import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterAll, expect, test } from "bun:test";
import { readFileSync, rmSync, unlinkSync } from "node:fs";
import { registerSwarmServer } from "../index.server";
import { encodeGif, lzw, renderSwarmGif } from "../server/gif";
import { exportGifRpc } from "../shared/swarm";
import { scratchRoot, sweepScratch } from "./scratch";

// The concurrent-export test removes its exportDir itself; sweep covers any
// scratch dir a failed run leaves behind so .scratch/ stays bounded.
afterAll(() => sweepScratch());

/** Standard GIF LZW decoder, written independently of the encoder.
 * Returns a typed array, not number[]: callers compared round-trips with
 * `[...data]`, spreading up to 50k symbols into a fresh array per assertion.
 * No speed-up figure is claimed for the typed-array compare: none was
 * recorded beside an interleaved base, and the round-trip verdict below
 * (exact bytes, not wall time) is the deciding check. */
function unlzw(bytes: Uint8Array, minSize: number): Uint8Array {
  const clear = 1 << minSize;
  const eoi = clear + 1;
  let size = minSize + 1;
  // Flat prefix/link table instead of number[][] entry arrays: the decoder is
  // test-only, but it walks every LZW fixture (40k-72k symbols, table resets
  // included), and entry-array spread/push per code was its hot loop. Per code:
  // prefixSym links to the entry it extends, sym holds the symbol that entry
  // appended, first holds its first symbol. entry(code) walks links pushing
  // sym per node and emits in reverse. Output accumulates in a growable typed
  // buffer, not number[].
  const prefixSym = new Int32Array(4096);
  const sym = new Uint8Array(4096);
  const first = new Uint8Array(4096);
  let tableLen = clear + 2;
  const reset = () => {
    for (let i = 0; i < clear + 2; i++) { prefixSym[i] = -1; sym[i] = i; first[i] = i; }
    tableLen = clear + 2;
    size = minSize + 1;
  };
  reset();
  let outBuf = new Uint8Array(4096);
  let outLen = 0;
  const pushOut = (v: number) => {
    if (outLen === outBuf.length) { const b = new Uint8Array(outBuf.length * 2); b.set(outBuf); outBuf = b; }
    outBuf[outLen++] = v;
  };
  let pos = 0;
  let prevCode = -1;
  // Hoisted verbatim: bytes.length is fixed for this call (a genuine
  // Uint8Array here), so bytes.length * 8 — recomputed on every code read
  // (once per symbol over the 40k-symbol fixtures) — is one multiply.
  const totalBits = bytes.length * 8;
  const read = () => {
    // Truncated input reads past the end as 0 bits forever, so the loop below would
    // never see EOI and would grow `out` without bound; fail loudly instead.
    if (pos + size > totalBits) throw new Error("truncated LZW stream");
    // Byte-wise read (size <= 12, bit offset < 8 spans at most 3 bytes): same LSB
    // code and same truncation verdict as the bit-at-a-time loop, without the
    // per-bit loop over every code in the 40k-symbol fixtures.
    const byteIdx = pos >> 3;
    const bitOff = pos & 7;
    let v = bytes[byteIdx]! >> bitOff;
    if (bitOff + size > 8) {
      v |= bytes[byteIdx + 1]! << (8 - bitOff);
      if (bitOff + size > 16) v |= bytes[byteIdx + 2]! << (16 - bitOff);
    }
    pos += size;
    return v & ((1 << size) - 1);
  };
  // Entry expansion without per-code arrays: walk prefix links collecting
  // symbols into a small stack buffer (max entry length bounded by table
  // growth, <= 4096), emit in reverse; the KwKwK arm (code === tableLen)
  // emits prev's entry plus prev's first symbol appended.
  const stack = new Uint8Array(4096);
  for (;;) {
    const code = read();
    if (code === clear) { reset(); prevCode = -1; continue; }
    if (code === eoi) break;
    // A code past the next entry is corrupt, not KwKwK: only code === tableLen
    // (the entry this code itself creates) may take the else arm below. Without
    // this guard a too-large code silently decodes as that KwKwK entry. The
    // KwKwK arm also needs a previous entry to extend: right after a clear
    // (prevCode === -1) code === tableLen minted byte 0 via first[-1] reads
    // (undefined stored into the Uint8Array stack/output as 0) instead of
    // refusing the corrupt stream.
    if (code > tableLen || (code === tableLen && prevCode < 0)) throw new Error(`LZW code ${code} exceeds table length ${tableLen}`);
    let entryFirst: number;
    let nStack = 0;
    if (code < tableLen) {
      let c = code;
      while (c >= 0) { stack[nStack++] = sym[c]!; c = prefixSym[c]!; }
      entryFirst = first[code]!;
    } else {
      // KwKwK: entry = prev-entry + prev-entry[0]. The appended symbol goes
      // deepest on the stack (pushed first) so reversed emit appends it last;
      // prevCode is set here (a past-table code only arrives after a prior code).
      entryFirst = first[prevCode]!;
      stack[nStack++] = entryFirst;
      let c = prevCode;
      while (c >= 0) { stack[nStack++] = sym[c]!; c = prefixSym[c]!; }
    }
    for (let s = nStack - 1; s >= 0; s--) pushOut(stack[s]!);
    if (prevCode >= 0) {
      // Past 4096 entries a conforming encoder emits a clear code instead of a
      // new entry; typed-array writes at tableLen >= 4096 are silently dropped
      // (and reads return undefined, stored as 0), so an overfull stream would
      // decode corrupt bytes as if valid. Refuse it like the truncated guard.
      if (tableLen >= 4096) throw new Error("overfull LZW stream: table grew past 4096 entries without a clear code");
      prefixSym[tableLen] = prevCode;
      sym[tableLen] = entryFirst;
      first[tableLen] = first[prevCode]!;
      tableLen++;
    }
    prevCode = code;
    if (tableLen === 1 << size && size < 12) size++;
  }
  return outBuf.slice(0, outLen);
}

test("lzw round-trips, including past a full 4096-entry table", () => {
  const noisy = Uint8Array.from({ length: 40_000 }, (_, i) => (i * 7919 + (i >> 5)) % 8);
  // Deterministic pseudo-random bytes over the 8-symbol alphabet: the arithmetic
  // pattern above only reaches a 1507-entry table (probe: one clear code), so it
  // never exercises the 4096 cap, the mid-stream clear, or code-size growth to
  // 12 bits despite the title. Random data fills the table several times over.
  let seed = 12345;
  const rnd = () => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    // Divide by the modulus 2^31, not the max 2^31-1: seed == 0x7fffffff would give
    // exactly 1.0, and Math.floor(1.0 * 8) = 8 falls outside the 8-symbol alphabet.
    return seed / 0x80000000;
  };
  const random = Uint8Array.from({ length: 40_000 }, () => Math.floor(rnd() * 8));
  // One encode of the 40k random input serves both the round-trip and the clear
  // count below; re-encoding it twice cost a second full LZW pass per run.
  const randomPacked = lzw(random);
  expect(unlzw(randomPacked, 3)).toEqual(random);
  // One encode of the 500-byte solid input serves the round-trip and both
  // truncated-stream refusals below; re-encoding it per assertion paid the
  // same LZW pass up to three times for identical bytes.
  const solid500 = new Uint8Array(500).fill(2);
  const solid500Packed = lzw(solid500);
  expect(unlzw(solid500Packed, 3)).toEqual(solid500);
  for (const data of [new Uint8Array([3]), noisy]) {
    expect(unlzw(lzw(data), 3)).toEqual(data);
  }
  const truncatedSolid = solid500Packed.subarray(0, 3);
  // A truncated stream has no EOI past its end; the decoder must throw, not spin.
  expect(() => unlzw(truncatedSolid, 3)).toThrow("truncated");
  // Non-vacuity: the random input really does force full-table clears (more
  // than the initial clear code), so a broken clear/reset path fails here
  // instead of passing on inputs that never reach it. Pin the exact count
  // (4 clears for this seed): a encoder that clears one code early/late
  // still clears >1 and round-trips, but emits a different stream.
  expect(countClears(randomPacked, 3)).toBe(4);
  // The counter refuses a truncated stream loudly, like unlzw, instead of spinning past its end.
  expect(() => countClears(truncatedSolid, 3)).toThrow("truncated");
  // Hand-packed corrupt streams (minSize 3: clear=8, eoi=9, codes start at 4 bits
  // and widen as the decoder table grows): a code past the next entry must refuse,
  // not decode as the KwKwK entry, and a table growing past 4096 entries with no
  // clear (where a conforming encoder clears) must refuse, not silently drop the
  // typed-array writes past entry 4095 and decode literals as if valid.
  const packCodes = (codes: readonly (readonly [number, number])[]): Uint8Array => {
    let acc = 0;
    let bits = 0;
    const out: number[] = [];
    for (const [code, size] of codes) {
      acc |= code << bits;
      bits += size;
      while (bits >= 8) { out.push(acc & 0xff); acc >>>= 8; bits -= 8; }
    }
    if (bits > 0) out.push(acc & 0xff);
    return Uint8Array.from(out);
  };
  // clear, literal 0, then code 11 while the next entry is 10: past-table, corrupt.
  expect(() => unlzw(packCodes([[8, 4], [0, 4], [11, 4], [9, 4]]), 3)).toThrow("exceeds table length");
  // clear, then code 10 while the next entry is 10 but no previous code exists
  // yet: the KwKwK arm has nothing to extend, so this is corrupt too (it
  // previously minted a phantom 0 byte from first[-1] instead of refusing).
  expect(() => unlzw(packCodes([[8, 4], [10, 4], [9, 4]]), 3)).toThrow("exceeds table length");
  // clear + 5000 literal codes at decoder code-size timing, never a mid-stream clear.
  const overfull: [number, number][] = [[8, 4]];
  {
    let size = 4;
    let tableLen = 10;
    let prev = false;
    for (let n = 0; n < 5000; n++) {
      overfull.push([0, size]);
      if (prev) tableLen++;
      if (tableLen === (1 << size) && size < 12) size++;
      prev = true;
    }
    overfull.push([9, size]);
  }
  const overfullPacked = packCodes(overfull);
  expect(() => unlzw(overfullPacked, 3)).toThrow("overfull LZW stream");
  expect(() => countClears(overfullPacked, 3)).toThrow("overfull LZW stream");
  // Empty input is clear+EOI at 4-bit codes packed into one byte 0x98, and
  // decodes back to empty (a missing EOI would hang/truncate in unlzw).
  const emptyPacked = lzw(new Uint8Array(0));
  expect([...emptyPacked]).toEqual([0x98]);
  expect(unlzw(emptyPacked, 3)).toEqual(new Uint8Array(0));
  // Every accepted minimum code size round-trips byte-for-byte, not just the
  // production 3: lzw() admits 2..8, and a code-size timing slip at another
  // size (early/late growth or clear) still round-trips at size 3 while
  // emitting a stream no standard decoder reads identically.
  const emptyInput = new Uint8Array(0);
  for (const ms of [2, 4, 5, 6, 7, 8]) {
    let s2 = 12345 + ms * 777;
    const rnd2 = () => {
      s2 = (Math.imul(s2, 1103515245) + 12345) & 0x7fffffff;
      return s2 / 0x80000000;
    };
    const data = Uint8Array.from({ length: 20_000 }, () => Math.floor(rnd2() * (1 << ms)));
    const edge = new Uint8Array([0, (1 << ms) - 1]);
    expect(unlzw(lzw(data, ms), ms), `minSize ${ms}`).toEqual(data);
    expect(unlzw(lzw(emptyInput, ms), ms), `minSize ${ms} empty`).toEqual(emptyInput);
    expect(unlzw(lzw(edge, ms), ms), `minSize ${ms} edge`).toEqual(edge);
  }
});

const scalarLzw = (data: Uint8Array, minSize: number): Uint8Array => {
  const clear = 1 << minSize;
  const eoi = clear + 1;
  let size = minSize + 1;
  let next = eoi + 1;
  let clearFlag = false;
  const dict = new Map<number, number>();
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  const emit = (code: number) => {
    acc |= code << bits;
    bits += size;
    while (bits >= 8) {
      out.push(acc & 0xff);
      acc >>>= 8;
      bits -= 8;
    }
    if (clearFlag) {
      size = minSize + 1;
      clearFlag = false;
    } else if (next > (1 << size) - 1 && size < 12) size++;
  };
  emit(clear);
  if (data.length === 0) {
    emit(eoi);
    if (bits > 0) out.push(acc & 0xff);
    return Uint8Array.from(out);
  }
  let prefix = data[0]!;
  for (let i = 1; i < data.length; i++) {
    const k = data[i]!;
    const key = (prefix << 8) | k;
    const hit = dict.get(key);
    if (hit !== undefined) {
      prefix = hit;
      continue;
    }
    emit(prefix);
    if (next < 4096) {
      dict.set(key, next++);
    } else {
      next = eoi + 1;
      clearFlag = true;
      emit(clear);
      dict.clear();
    }
    prefix = k;
  }
  emit(prefix);
  emit(eoi);
  if (bits > 0) out.push(acc & 0xff);
  return Uint8Array.from(out);
};

test("lzw on long solid runs matches the scalar loop byte-for-byte, including a full-table clear inside the run", () => {
  // Reference: the plain scalar encoder (one prefix step per input byte, no batching).
  // On a solid run the scalar loop alternates miss (emit prefix, add (prefix,k), prefix=k)
  // and hit (prefix = dict[(prefix,k)]), growing code lengths until the table fills and
  // clears mid-run. Round-trip alone cannot pin the production loop: an encoder that
  // clears one code early/late, or restarts the code size at the wrong point, still emits
  // a valid stream decoding to the same input. Byte-identity against the scalar loop is
  // the contract (the exported slice is exact bytes, as the clear-count pin above holds).
  // scalarLzw is the file-scope reference below the long-run test.
  const cases: { data: Uint8Array; min: number }[] = [
    { data: new Uint8Array(5000).fill(2), min: 3 },
    { data: new Uint8Array(50_000).fill(2), min: 3 },
    { data: new Uint8Array(50_000).fill(0), min: 3 },
    // Random prefix fills the table several times, then a long solid run carries the
    // encoder across a full-table clear inside the run (restarted code size mid-run).
    {
      data: (() => {
        let seed = 3 * 777 + 13;
        const rnd = () => {
          seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
          return seed / 0x80000000;
        };
        return Uint8Array.from({ length: 72_000 }, (_, i) => (i < 12_000 ? Math.floor(rnd() * 8) : 3));
      })(),
      min: 3,
    },
    // Solid runs at every other minimum code size, so code-size growth inside a run is pinned too.
    ...[2, 4, 5, 6, 7].map((m) => ({ data: new Uint8Array(20_000).fill((1 << m) - 1), min: m })),
    { data: new Uint8Array(20_000).fill(200), min: 8 },
  ];
  // One encode per case serves the byte-identity check, the round-trip and
  // (for the prefix+run case) the clear count: encoding the same input twice
  // more paid the full LZW pass again per case for the same stream.
  let prefixRunPacked: Uint8Array | null = null;
  cases.forEach(({ data, min }, ci) => {
    const packed = lzw(data, min);
    if (ci === 3) prefixRunPacked = packed;
    expect(packed).toEqual(scalarLzw(data, min));
    expect(unlzw(packed, min)).toEqual(data);
  });
  // Non-vacuity: the prefix+run case really does clear mid-stream past the initial clear,
  // so the restarted code size inside a solid run is exercised, not just entered.
  expect(countClears(prefixRunPacked!, 3)).toBe(2);
  // A bad byte after a long run still refuses with the offending value named.
  const badAfterRun = new Uint8Array(5000).fill(2);
  badAfterRun[4000] = 9;
  expect(() => lzw(badAfterRun)).toThrow("exceeds the 8-symbol alphabet");
});

test("lzw short runs and run-at-end match the scalar loop byte-for-byte", () => {
  // SIMD-review lane equivalence (auto-fix, test-only): the batched
  // solid-run lane above is pinned only on long runs. The remaining
  // lanes of that batch are a run of 2-4 (the batch entry `i + 1 < dn`
  // test and the `i--` step-back), a run ending exactly at the end of
  // the input (no following byte), a run entered with a multi-byte
  // prefix string (hit streak, not a bare literal), and repeated short
  // runs of one byte separated by another emit. Byte equality with
  // the scalar reference plus the unlzw round-trip, so a lane that
  // swallows or repeats one byte at the batch boundary fails here.
  const seq = (...parts: number[]) => Uint8Array.from(parts);
  const cases: { data: Uint8Array; min: number }[] = [
    { data: seq(1, 2, 2, 3), min: 3 }, // run of 2 mid-input
    { data: seq(2, 2), min: 3 }, // run of 2 is the whole input
    { data: seq(1, 2, 2), min: 3 }, // run of 2 at the end
    { data: seq(1, 2, 2, 2), min: 3 }, // run of 3 at the end
    { data: seq(7, 7, 7, 7), min: 3 }, // run of 4 is the whole input
    { data: seq(1, 1, 1, 2, 2, 2, 1, 1, 1), min: 3 }, // repeated triples
    { data: seq(1, 2, 2, 2, 2, 2, 3), min: 3 }, // run of 5 mid-input
    // Multi-byte prefix then a run: [1,2] is a hit, so the run is
    // entered with prefix = code(1,2), not a bare literal.
    { data: seq(1, 2, 1, 2, 2, 2, 2, 2, 2, 2), min: 3 },
    { data: seq(0, 0, 1, 0, 0, 0, 0, 1, 1), min: 2 }, // runs at minSize 2, run at end
    { data: seq(3, 3, 3, 3, 3, 3, 3, 3, 3), min: 2 }, // 9 of one byte at minSize 2
  ];
  for (const { data, min } of cases) {
    // One encode serves the byte-identity check and the round-trip: re-encoding
    // paid a second full LZW pass per case for identical bytes.
    const packed = lzw(data, min);
    // No data expansion in the message: eagerly spreading+joining it per case is
    // O(n) throwaway work on every pass (same rule as replay.test.ts parseTime sweep).
    expect(packed, `min=${min} len=${data.length}`).toEqual(scalarLzw(data, min));
    expect(unlzw(packed, min)).toEqual(data);
  }
});

/** Counts clear codes in an LZW stream with the same bit reader as unlzw. */
function countClears(bytes: Uint8Array, minSize: number): number {
  const clear = 1 << minSize;
  const eoi = clear + 1;
  let size = minSize + 1;
  let tableLen = clear + 2;
  let pos = 0;
  let prev = false;
  let clears = 0;
  const totalBits = bytes.length * 8; // hoisted verbatim: fixed for this call, as in unlzw
  const read = () => {
    // Same truncated-input guard as unlzw: without it a truncated stream reads 0 bits
    // forever, never reaches EOI, and this counter hangs the suite instead of failing.
    if (pos + size > totalBits) throw new Error("truncated LZW stream");
    // Byte-wise read, identical to unlzw's (same codes, same truncation verdict).
    const byteIdx = pos >> 3;
    const bitOff = pos & 7;
    let v = bytes[byteIdx]! >> bitOff;
    if (bitOff + size > 8) {
      v |= bytes[byteIdx + 1]! << (8 - bitOff);
      if (bitOff + size > 16) v |= bytes[byteIdx + 2]! << (16 - bitOff);
    }
    pos += size;
    return v & ((1 << size) - 1);
  };
  for (;;) {
    const code = read();
    if (code === clear) {
      clears++;
      size = minSize + 1;
      tableLen = clear + 2;
      prev = false;
      continue;
    }
    if (code === eoi) break;
    // Same overfull verdict as unlzw: a table past 4096 entries means the
    // stream never cleared where a conforming encoder must, so its code-size
    // timing (and any clear count read from it) is no longer the encoder's.
    if (prev && tableLen >= 4096) throw new Error("overfull LZW stream: table grew past 4096 entries without a clear code");
    if (prev) tableLen++;
    if (tableLen === (1 << size) && size < 12) size++;
    prev = true;
  }
  return clears;
}

// SIMD-review lane equivalence (auto-fix, test-only): the short-run pins
// above stay under the 4096-entry table, so the run lane full-table clear
// arm (willClear resetting runCodes/longest/m mid-run) and its
// probeExtend hit-streak jump are reached only on the long runs. Pin a
// clear landing between two runs of one byte (the second run must rebuild
// runCodes in the new epoch, not reuse stale k-codes) and a bad byte
// right after a run that crossed a clear. Byte equality with the scalar
// reference, the round-trip and the clear count, so a stale-code or
// code-size drift fails here while the stream still decodes above.
test("lzw run lane across a full-table clear matches the scalar loop byte-for-byte", () => {
  let seed = 12345;
  const rnd = () => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return seed / 0x80000000;
  };
  const randomFill = Uint8Array.from({ length: 12_000 }, () => Math.floor(rnd() * 8));
  const cases: { data: Uint8Array; min: number }[] = [
    {
      // set()-built, not spread-built: [...randomFill, ...run, ...run] copied
      // both runs through a temporary number[] (47k elements) per case.
      data: (() => {
        const a = new Uint8Array(randomFill.length + 35_000);
        a.set(randomFill);
        a.fill(3, randomFill.length);
        return a;
      })(),
      min: 3,
    },
    {
      data: (() => {
        const a = new Uint8Array(randomFill.length + 40_001);
        a.set(randomFill);
        a.fill(5, randomFill.length, randomFill.length + 20_000);
        a[randomFill.length + 20_000] = 1;
        a.fill(5, randomFill.length + 20_001);
        return a;
      })(),
      min: 3,
    },
  ];
  // Pin each case's exact clear count (2 each: initial + one full-table
  // clear), not a pooled ">1": a pooled max passes if one case silently
  // stops clearing, or both shrink to a single shared clear, while the
  // run-lane clear arm then never fires — a case never reaching the
  // compared work passing as its pin (§4 non-vacuity).
  const clearCounts: number[] = [];
  for (const { data, min } of cases) {
    const packed = lzw(data, min);
    expect(packed).toEqual(scalarLzw(data, min));
    expect(unlzw(packed, min)).toEqual(data);
    clearCounts.push(countClears(packed, min));
  }
  expect(clearCounts).toEqual([2, 2]);
  const badAfterClearRun = (() => {
    const a = new Uint8Array(randomFill.length + 20_001);
    a.set(randomFill);
    a.fill(2, randomFill.length, randomFill.length + 20_000);
    a[randomFill.length + 20_000] = 9;
    return a;
  })();
  expect(() => lzw(badAfterClearRun)).toThrow("exceeds the 8-symbol alphabet");
});

// SIMD-review lane equivalence (auto-fix, test-only): the trailing flush
// writes its last partial byte without emit's loop, so it carries its own
// grow-first check (server/gif.ts flush). The grow bites only in one
// exact shape: emit has already written a full 1024 bytes (the initial
// capacity, no grow yet) and bits are still pending, so the flush byte is
// the 1025th. Dropping that grow silently discards the final byte (a
// typed-array write past the end is dropped) and the GIF decodes
// truncated, while every shorter stream flushes into spare capacity and
// every longer one already grew inside emit. Solid runs never take this
// shape (their packed lengths jump 1024 -> 1026 past the boundary); the
// first length that does, found by a scalar bit count, is blocks of 16
// alternating 0/1 at minSize 5: emit writes exactly 1024 bytes with 6
// tail bits pending. Pin it exactly — byte equality with the scalar
// reference (which pushes unconditionally) plus the round-trip and the
// 1025 length, so a dropped flush byte fails here while the neighbouring
// lengths that flush into spare capacity cannot pass as this pin.
test("lzw flush as the 1025th byte at 1024-byte capacity matches the scalar loop byte-for-byte", () => {
  const data = new Uint8Array(19_669);
  for (let i = 0; i < data.length; i++) data[i] = Math.floor(i / 16) % 2 ? 1 : 0;
  const packed = lzw(data, 5);
  expect(packed.length).toBe(1025);
  expect(packed).toEqual(scalarLzw(data, 5));
  expect(unlzw(packed, 5)).toEqual(data);
});

/**
 * Structural GIF walk: counts GCEs/images by skipping sub-blocks, so compressed-data
 * byte pairs (0x21 0xF9, 0x2C) inside a frame cannot inflate the count. Returns the
 * number of image descriptors, or -1 if the stream is malformed or truncated.
 * A planted extra/missing frame must change this count — and fail the tests below.
 */
function gifFrameCount(gif: Uint8Array): number {
  let i = 13;
  if (gif[10]! & 0x80) i += 3 * 2 ** ((gif[10]! & 0x7) + 1); // global color table
  let frames = 0;
  let sawTrailer = false;
  // Hoisted verbatim: gif.length is fixed for this call (a genuine
  // Uint8Array here), so the bound read per sub-block / per block is one load.
  const gifLen = gif.length;
  const skipSubBlocks = () => {
    while (i < gifLen && gif[i] !== 0) i += 1 + gif[i]!;
    i++; // block terminator
  };
  while (i < gifLen) {
    const b = gif[i++];
    if (b === 0x3b) {
      sawTrailer = true;
      break; // trailer
    }
    if (b === 0x21) {
      i++; // label
      skipSubBlocks();
    } else if (b === 0x2c) {
      frames++;
      i += 8; // left, top, width, height
      if (gif[i]! & 0x80) i += 3 * 2 ** ((gif[i]! & 0x7) + 1); // local color table
      i += 2; // packed field + LZW min code size
      skipSubBlocks();
    } else return -1;
  }
  // A stream that runs out without the 0x3B trailer is truncated, not a
  // shorter valid GIF: accepting it would count frames in a file no decoder
  // renders whole. `i <= gif.length` alone also passed the trailer-less cut.
  return sawTrailer && i <= gifLen ? frames : -1;
}

/**
 * Frame delays read structurally: walks blocks the way gifFrameCount does and collects the
 * u16 delay of each Graphic Control Extension that precedes an image, so byte pairs inside
 * compressed frame data cannot masquerade as a GCE. Returns null on a malformed stream.
 */
function gifDelays(gif: Uint8Array): number[] | null {
  let i = 13;
  if (gif[10]! & 0x80) i += 3 * 2 ** ((gif[10]! & 0x7) + 1);
  const delays: number[] = [];
  let pendingDelay: number | null = null;
  let sawTrailer = false;
  const gifLen = gif.length; // hoisted verbatim, as in gifFrameCount
  const skipSubBlocks = () => {
    while (i < gifLen && gif[i] !== 0) i += 1 + gif[i]!;
    i++;
  };
  while (i < gifLen) {
    const b = gif[i++]!;
    if (b === 0x3b) { sawTrailer = true; break; }
    if (b === 0x21) {
      const label = gif[i++]!;
      if (label === 0xf9) {
        // GCE sub-block: [04] [packed] [delay lo] [delay hi] [transparent] [00]
        if (gif[i] !== 4) return null;
        pendingDelay = gif[i + 2]! | (gif[i + 3]! << 8);
      }
      skipSubBlocks();
    } else if (b === 0x2c) {
      if (pendingDelay === null) return null;
      delays.push(pendingDelay);
      pendingDelay = null;
      i += 8;
      if (gif[i]! & 0x80) i += 3 * 2 ** ((gif[i]! & 0x7) + 1);
      i += 2;
      skipSubBlocks();
    } else return null;
  }
  return sawTrailer ? delays : null;
}

test("encodeGif writes a looping GIF89a with one image per frame", () => {
  const gif = encodeGif(4, 2, [new Uint8Array(8), new Uint8Array(8).fill(5)], [10, 10]);
  expect(new TextDecoder().decode(gif.subarray(0, 6))).toBe("GIF89a");
  expect(gif[6]).toBe(4);
  expect(gif.at(-1)).toBe(0x3b);
  expect(gifFrameCount(gif)).toBe(2);
  expect(gifFrameCount(encodeGif(4, 2, [new Uint8Array(8)], [10]))).toBe(1);
  // Planted truncation: dropping only the trailer must refuse the stream (-1),
  // not report the frame count of a whole GIF.
  expect(gifFrameCount(gif.subarray(0, gif.length - 1))).toBe(-1);
  expect(gif[gif.length - 1]).toBe(0x3b);
  // Width byte is little-endian uint16; height 2 at offset 8, width 4 at 6.
  expect([gif[6], gif[7], gif[8], gif[9]]).toEqual([4, 0, 2, 0]);
  // Exact delays land in the GCEs in order; a short or long delays array is
  // refused (RangeError naming both counts) instead of silently reusing
  // FRAME_CS for a missing frame's delay or dropping extras. Pinned here so a
  // caller passing a short array fails loudly in tests, not in exports.
  // Read structurally, not by scanning for 0x21 0xF9 bytes: that pair can occur
  // inside compressed frame data and would invent phantom delays (the same
  // decoy gifFrameCount refuses to count).
  // One encode per delay pair serves both reads: re-encoding paid a full LZW pass again.
  const f8 = () => new Uint8Array(8);
  expect(gifDelays(encodeGif(4, 2, [f8(), f8()], [7, 9]))).toEqual([7, 9]);
  const pair = encodeGif(4, 2, [f8(), f8()], [7, 20]);
  expect(gifDelays(pair)).toEqual([7, 20]);
  // Planted decoy: a frame whose pixels compress to bytes containing 21 F9 must not add a delay.
  expect(gifDelays(encodeGif(4, 2, [new Uint8Array(8).fill(5)], [9]))).toEqual([9]);
  // One throw per bad input serves the class and message reads: the paired
  // expect(() => …) forms re-ran the whole encode for the same refusal.
  const throws = (fn: () => unknown): unknown => {
    try { fn(); } catch (e) { return e; }
    throw new Error("expected a throw");
  };
  const e = throws(() => encodeGif(4, 2, [f8(), f8()], [7]));
  expect(e).toBeInstanceOf(RangeError);
  expect((e as Error).message).toContain("GIF frame delay count (1) must match frame count (2)");
  expect(throws(() => encodeGif(4, 2, [f8()], [7, 20]))).toBeInstanceOf(RangeError);
  const e2 = throws(() => encodeGif(4, 2, [f8()], [7, 9]));
  expect(e2).toBeInstanceOf(RangeError);
  expect((e2 as Error).message).toContain("GIF frame delay count (2) must match frame count (1)");
  // §4 refusals: a truncated/short frame or an unarmable delay must refuse,
  // not emit a short GIF a decoder renders half-sized. Planted faults pin
  // the exact RangeError so a silent pad/truncate regression fails here.
  const e3 = throws(() => encodeGif(4, 2, [new Uint8Array(7)], [10]));
  expect(e3).toBeInstanceOf(RangeError);
  expect((e3 as Error).message).toContain("GIF frame has 7 pixels, expected 8 (4x2)");
  const e4 = throws(() => encodeGif(4, 2, [new Uint8Array(9)], [10]));
  expect(e4).toBeInstanceOf(RangeError);
  expect((e4 as Error).message).toContain("GIF frame has 9 pixels, expected 8 (4x2)");
  const e5 = throws(() => encodeGif(4, 2, [f8()], [-1]));
  expect(e5).toBeInstanceOf(RangeError);
  expect((e5 as Error).message).toContain("GIF frame delay must be an integer in [0, 65535] centiseconds, got -1");
  expect(() => encodeGif(4, 2, [f8()], [65536])).toThrow(RangeError);
  // Streamed form carries its delay with the frame: a bad streamed delay or
  // a short streamed frame refuses the same way (no delays array to check).
  // Generator form (the production renderSwarmGif path): yield one bad frame.
  function* badDelay() {
    yield [new Uint8Array(8), -1] as const;
  }
  function* shortFrame() {
    yield [new Uint8Array(7), 10] as const;
  }
  const e6 = throws(() => encodeGif(4, 2, badDelay as never));
  expect(e6).toBeInstanceOf(RangeError);
  expect((e6 as Error).message).toContain("GIF frame delay must be an integer in [0, 65535] centiseconds, got -1");
  const e7 = throws(() => encodeGif(4, 2, shortFrame as never));
  expect(e7).toBeInstanceOf(RangeError);
  expect((e7 as Error).message).toContain("GIF frame has 7 pixels, expected 8 (4x2)");
  // Streamed and array forms emit one stream: the production render path streams
  // (reusing one canvas), the array form is its scalar reference, so every byte
  // must match — a divergence in either loop would silently ship a different
  // GIF from the one this test validates. Include a frame whose pixels compress
  // to bytes containing 21 F9, and an empty stream (header+trailer only).
  const streamed = (frames: readonly Uint8Array[], delays: readonly number[]) =>
    encodeGif(4, 2, function* () {
      for (let i = 0; i < frames.length; i++) yield [frames[i]!, delays[i]!] as const;
    });
  const cases: [readonly Uint8Array[], readonly number[]][] = [
    [[new Uint8Array(8)], [10]],
    [[new Uint8Array(8).fill(5), new Uint8Array(8).fill(6)], [7, 20]],
    [[new Uint8Array(8).fill(1), new Uint8Array(8).fill(2), new Uint8Array(8).fill(3)], [5, 6, 7]],
    [[], []],
  ];
  for (const [frames, delays] of cases) {
    // One array encode serves as the reference for the streamed compare.
    const arrayEncoded = encodeGif(4, 2, frames, delays);
    expect(streamed(frames, delays)).toEqual(arrayEncoded);
  }
});

test("renders one frame per post", async () => {
  const post = (seq: number, from: string, to: string[]) => ({ seq, from, to, all: false, via: [], text: "", time: "", brief: false, channel: "" });
  const gif = renderSwarmGif({
    id: "x", source: "paseo", title: "demo", workspace: "w", coordinator: "lead",
    members: [{ name: "lead", role: "", model: "", state: "working", last: "", agentId: null, provider: "", native: false, needsYou: false, support: false, alert: null, activity: "", unread: null, channels: null }],
    posts: [post(1, "lead", ["w1"]), post(2, "w1", ["lead"]), post(3, "lead", ["w2"])],
    controls: [],
    overview: null,
    plan: null,
    narratorPage: null,
    canSend: false,
  });
  expect(gifFrameCount(gif)).toBe(3);
  // Cap: more than 150 posts still yield at most 150 frames, decoys in compressed data excluded.
  const many = (n: number) => ({
    id: "x", source: "paseo" as const, title: "demo", workspace: "", coordinator: "lead",
    members: [{ name: "lead", role: "", model: "m", state: "working" as const, last: "", agentId: null, support: false, alert: null, provider: "p", native: false, needsYou: false, activity: "", unread: null, channels: null }],
    posts: Array.from({ length: n }, (_, i) => post(i + 1, "lead", ["w1"])),
    controls: [], overview: null, plan: null, narratorPage: null, canSend: true,
  });
  // One render of the 200-post board serves the frame count, the sampled
  // delays and the byte hash below: it is 150 frames, and re-rendering it
  // per assertion would pay a full 150-frame render per check for
  // identical bytes (a wall figure recorded here would decide nothing —
  // the count and hash below are the verdict, and a timed re-render on a
  // shared runner would flake without proving any more).
  const gif200 = renderSwarmGif(many(200));
  // No separate gifFrameCount walk here: the gifDelays read below walks the
  // same blocks and its length/content pins (150 delays, all 20 except the
  // last 300) already prove 150 images — a second structural walk over the
  // 150-frame stream decided nothing extra.
  expect(gifFrameCount(renderSwarmGif(many(0)))).toBe(1);
  // Frame count alone passes any stop drift (any 150 stops count 150). Pin
  // the sampled delays: interior frames hold 20cs, the last 300cs; a drift
  // that moved the last frame off the final post still counts 150 frames.
  const sampledDelays = gifDelays(gif200);
  expect(sampledDelays).not.toBeNull();
  expect(sampledDelays!.length).toBe(150);
  expect(sampledDelays!.slice(0, -1)).toEqual(new Array(149).fill(20));
  expect(sampledDelays!.at(-1)).toBe(300);
  // Exact bytes: the counter glyph ("#upto/200") draws each sampled stop, so
  // a round->ceil/floor stop drift changes the hash while counts and delays
  // above still pass. Pin the sampled renders whole.
  const { createHash } = await import("node:crypto");
  expect(createHash("sha256").update(renderSwarmGif(many(151))).digest("hex")).toBe(
    "bb03b0dcf8b0654f6085d718815f4b52309d24ea9db80ebf0cd51abdc4809b03",
  );
  expect(createHash("sha256").update(gif200).digest("hex")).toBe(
    "3ac2fac0715add9b7b9fb5b2baaae8bb664fcd0f423a13f01f264f0e7e0c88b1",
  );
}, 30_000);

test("concurrent GIF exports in the same millisecond land on distinct paths, each a whole GIF", async () => {
  const handlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
  const server = { handle: (contract: { name: string }, fn: (input: unknown, ctx: unknown) => unknown) => handlers.set(contract.name, fn) } as unknown as PluginServerContext;
  const exportDir = scratchRoot("gif-");
  registerSwarmServer(server, { exportDir });
  const fn = handlers.get(exportGifRpc.name);
  if (!fn) throw new Error("export handler not registered");
  const paseo = {
    agents: {
      list: async () => ({
        entries: [
          { agent: { id: "root01", provider: "claude", model: null, title: "demo race", status: "idle", labels: {}, updatedAt: "2026-01-01T00:00:00Z", internal: false }, project: { projectName: "p" } },
          { agent: { id: "kid0001", provider: "codex", model: null, title: "kid", status: "idle", labels: { "paseo.parent-agent-id": "root01" }, updatedAt: "2026-01-01T00:00:00Z", internal: false }, project: { projectName: "p" } },
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      ref: (id: string) => ({
        timeline: {
          refetch: async () => ({ epoch: "e", hasOlder: false, startCursor: null, entries: [{ item: { type: "user_message", text: `task ${id}` }, timestamp: "2026-01-01T00:00:00Z", seqStart: 1, seqEnd: 1 }] }),
          subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }),
        },
        send: async () => {},
      }),
    },
  };
  const invoke = () => fn({ id: "paseo:root01" }, { paseo }) as Promise<{ path: string }>;
  // Promise.all rejects on the first failure while any sibling export may still
  // be writing its file into exportDir: a rejected run must not skip the
  // explicit cleanup below and leave a partial GIF for the next reader.
  // Settle both, then refuse a short run naming the failure.
  const settled = await Promise.allSettled([invoke(), invoke()]);
  const results: { path: string }[] = [];
  for (const s of settled) if (s.status === "fulfilled") results.push(s.value);
  if (results.length !== 2) {
    rmSync(exportDir, { recursive: true, force: true });
    for (const r of results) {
      try { unlinkSync(r.path); } catch {}
    }
    const why = settled.find((s) => s.status === "rejected");
    throw new Error(
      `expected 2 concurrent exports, got ${results.length}` +
        (why?.status === "rejected" ? `: ${why.reason instanceof Error ? why.reason.message : String(why.reason)}` : ""),
    );
  }
  const a = results[0]!;
  const b = results[1]!;
  try {
    expect(a.path).not.toBe(b.path);
    expect(a.path).toMatch(/demo-race-\d+-\d+-[0-9a-f]{8}\.gif$/);
    expect(b.path).toMatch(/demo-race-\d+-\d+-[0-9a-f]{8}\.gif$/);
    for (const path of [a.path, b.path]) {
      const bytes = readFileSync(path);
      expect(new TextDecoder().decode(bytes.subarray(0, 6))).toBe("GIF89a");
      expect(bytes.at(-1)).toBe(0x3b);
      // Whole GIF, not just header+trailer: each export renders one frame
      // per post (root + kid timelines give 2 posts).
      expect(gifFrameCount(bytes)).toBe(2);
    }
  } finally {
    rmSync(exportDir, { recursive: true, force: true });
    for (const path of [a.path, b.path]) {
      try { unlinkSync(path); } catch {}
    }
  }
});
// SIMD-review lane equivalence (auto-fix, test-only): lint-lines.sh's
// discovery and counting lanes beside the byte cap (preload.test pins
// 400/401 and the art prune; narrator.test pins dangling links, GATE_DIR
// shapes and the art symlink). The unpinned lanes are the live-symlink
// lane (a live link joins the check list, so an over-cap target refuses
// by the link's name), a symlinked directory named *.ts (refuses, never
// passes clean), a FIFO named *.ts (not a regular file or link, so it
// is not discovered and does not hang the walk), a newline in a source
// name (the split list refuses by the fragment name instead of passing
// clean), an unreadable locked directory and an unreadable file (both
// refuse by name), and GATE_DIR=scripts (the prune drops the script
// itself, so the count drops by one while a root over-cap line still
// refuses). Each lane either refuses or names its count exactly, so a
// lane that silently drops a file while printing "checked" fails here.
test("lint:lines discovery lanes: live link, dir link, fifo, newline name, locked paths", async () => {
  const { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } = await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const { join } = await import("node:path");
  const { scratchRoot } = await import("./scratch");
  const repoRoot = join(import.meta.dir, "..");
  const dir = scratchRoot("lint-lines-discovery-");
  const baseEnv = { ...process.env };
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    mkdirSync(join(dir, "server"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "scripts", "lint-lines.sh"), readFileSync(join(repoRoot, "scripts", "lint-lines.sh"), "utf8"));
    writeFileSync(join(dir, "ok.ts"), "ok\n");
    const run = async (gateDir?: string) => {
      const proc = Bun.spawn(["bash", "scripts/lint-lines.sh"], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
        env: gateDir === undefined ? baseEnv : { ...baseEnv, GATE_DIR: gateDir },
      });
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code, out, err };
    };
    writeFileSync(join(dir, "target.txt"), "x".repeat(401) + "\n");
    symlinkSync("target.txt", join(dir, "link.ts"));
    const live = await run();
    expect(live.code).toBe(1);
    expect(live.err).toContain("link.ts:1: 401 bytes (cap 400)");
    rmSync(join(dir, "link.ts"));
    rmSync(join(dir, "target.txt"));
    mkdirSync(join(dir, "realdir"));
    writeFileSync(join(dir, "realdir", "over.ts"), "x".repeat(401) + "\n");
    symlinkSync("realdir", join(dir, "dirlink.ts"));
    const dirLink = await run();
    expect(dirLink.code).toBe(1);
    expect(dirLink.err).toContain("dirlink.ts is not a regular file");
    rmSync(join(dir, "dirlink.ts"));
    rmSync(join(dir, "realdir"), { recursive: true, force: true });
    expect(spawnSync("mkfifo", [join(dir, "pipe.ts")]).status).toBe(0);
    const fifo = await run();
    expect(fifo.code).toBe(0);
    expect(fifo.out).toContain("2 files checked");
    rmSync(join(dir, "pipe.ts"));
    // A symlink to a fifo IS discovered (type l) and awk's getline would
    // block forever opening it; the -f gate must refuse it by name instead
    // (proven hang before the gate: timeout 124 with no writer).
    expect(spawnSync("mkfifo", [join(dir, "realfifo")]).status).toBe(0);
    symlinkSync("realfifo", join(dir, "fifolink.ts"));
    const fifoLink = await run();
    expect(fifoLink.code).toBe(1);
    expect(fifoLink.err).toContain("fifolink.ts is not a regular file");
    rmSync(join(dir, "fifolink.ts"));
    rmSync(join(dir, "realfifo"));
    writeFileSync(join(dir, "new\nline.ts"), "ok\n");
    const newline = await run();
    expect(newline.code).toBe(1);
    expect(newline.err).toContain("is not a regular file");
    rmSync(join(dir, "new\nline.ts"));
    writeFileSync(join(dir, "no.ts"), "ok\n");
    chmodSync(join(dir, "no.ts"), 0o000);
    const unreadable = await run();
    expect(unreadable.code).toBe(1);
    expect(unreadable.err).toContain("no.ts is not readable");
    chmodSync(join(dir, "no.ts"), 0o644);
    rmSync(join(dir, "no.ts"));
    mkdirSync(join(dir, "locked"));
    writeFileSync(join(dir, "locked", "over.ts"), "x".repeat(401) + "\n");
    chmodSync(join(dir, "locked"), 0o000);
    const locked = await run();
    chmodSync(join(dir, "locked"), 0o755);
    expect(locked.code).toBe(1);
    expect(locked.err).toContain("locked");
    rmSync(join(dir, "locked"), { recursive: true, force: true });
    const pruned = await run("scripts");
    expect(pruned.code).toBe(0);
    expect(pruned.out).toContain("1 files checked");
    writeFileSync(join(dir, "over.ts"), "x".repeat(401) + "\n");
    const prunedOver = await run("scripts");
    expect(prunedOver.code).toBe(1);
    expect(prunedOver.err).toContain("over.ts:1: 401 bytes (cap 400)");
    rmSync(join(dir, "over.ts"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Benchmark-verdict lane (auto-fix): discover_sources piped find into
// sort-u-or-true, so a sort failure after emitting a partial clean
// subset printed "files checked" over an omitted over-cap file -- the
// gate passed work it never measured. A planted fault (fake sort
// emitting only clean names, then failing) must refuse whole, naming
// the discovery failure, with no "checked" line. Deterministic: fake
// sort on PATH, no timer.
test.serial("lint:lines refuses a partial discovery when sort fails mid-list", async () => {
  const { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { scratchRoot } = await import("./scratch");
  const repoRoot = join(import.meta.dir, "..");
  const dir = scratchRoot("lint-lines-sortfail-");
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    mkdirSync(join(dir, "server"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "scripts", "lint-lines.sh"), readFileSync(join(repoRoot, "scripts", "lint-lines.sh"), "utf8"));
    writeFileSync(join(dir, "ok.ts"), "ok\n");
    writeFileSync(join(dir, "over.ts"), "x".repeat(401) + "\n");
    const fakeBin = join(dir, "fakebin");
    mkdirSync(fakeBin, { recursive: true });
    // Emit only the clean subset, then fail: the old fallback decided
    // "2 files checked" on it and never saw over.ts.
    writeFileSync(join(fakeBin, "sort"), "#!/bin/bash\ncat >/dev/null\nprintf './ok.ts\\n./scripts/lint-lines.sh\\n'\nexit 1\n");
    chmodSync(join(fakeBin, "sort"), 0o755);
    const baseEnv = { ...process.env };
    const env = { ...baseEnv, PATH: `${fakeBin}:${baseEnv.PATH ?? ""}` };
    const proc = Bun.spawn(["bash", "scripts/lint-lines.sh"], { cwd: dir, stdout: "pipe", stderr: "pipe", env });
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(code).toBe(1);
    expect(err).toContain("discovery (find|sort) failed");
    expect(out).not.toContain("files checked");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Concurrency (auto-fix): lint-lines.sh's re-walk compares source NAMES
// only, so an in-place edit of a listed file mid-check (editor save,
// concurrent regen, attacker racing the gate) passed with "checked"
// over a tree the awk pass never saw whole — same shape as the
// live-to-dangling swap the discovery lanes above already refuse. The
// fingerprint (device/inode/size/mtime, taken before the awk pass and
// re-taken after) must refuse that edit whole, by name, deciding
// nothing on either snapshot. The edit is planted from a timer while
// 300 files keep the pass open; a pass that finishes before the timer
// still pins the clean verdict (the refusal is the lane under test,
// the clean run is its control).
// Benchmark-verdict race (auto-fix): fingerprints_before must be taken
// BEFORE the awk pass. Taken after it (the old order), an edit landing
// after awk read a file clean but before the before-fingerprint was
// baked into "before" and passed as "checked" over bytes awk never
// saw, a gate passing work it never measured. This lane edits the
// FIRST file (read clean at the start of the awk pass) while a
// 80k-line file later in sorted order keeps awk busy; the edit must
// refuse either by the byte-cap lane (awk reached it after the edit)
// or by the fingerprint lane (awk passed it clean, fingerprint moved).
// Either refusal proves the verdict decided on one snapshot.
// Deterministic gate (hotpath-review auto-fix): the old 120 ms timer
// raced a pass that finishes in ~110 ms on a warm host, so the edit
// landed after the verdict and the lane failed on a correct script.
// A fake awk on PATH now pauses after closing the FIRST file (f000.ts,
// read clean; hook spliced at the script's own close($0)): it touches
// the marker, then polls for the gate file. The test waits for the
// marker, edits f000.ts in place, then opens the gate. No wall-clock
// race remains: awk cannot pass f000 before the edit, and cannot
// finish before the gate opens. If the close($0) hook no longer
// splices (script edited), the marker never appears and waitFor
// refuses by name instead of passing on a timer that never fired.
test.serial("lint:lines refuses an early file edited after awk read it clean", async () => {
  const { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { scratchRoot, waitFor } = await import("./scratch");
  const repoRoot = join(import.meta.dir, "..");
  const dir = scratchRoot("lint-lines-early-edit-");
  const fakeBin = join(dir, "..", `lint-lines-early-edit-bin-${process.pid}`);
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    mkdirSync(join(dir, "server"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "scripts", "lint-lines.sh"), readFileSync(join(repoRoot, "scripts", "lint-lines.sh"), "utf8"));
    for (let i = 0; i < 40; i++) writeFileSync(join(dir, `f${String(i).padStart(3, "0")}.ts`), "ok\n");
    writeFileSync(join(dir, "f020.ts"), ("y".repeat(40) + "\n").repeat(80_000));
    writeFileSync(join(dir, "zzz_last.ts"), "ok\n");
    mkdirSync(fakeBin, { recursive: true });
    const marker = join(fakeBin, "awk-closed-first");
    const gate = join(fakeBin, "gate-open");
    const realAwk = (Bun.which("awk") ?? "/usr/bin/awk").replace(/\n$/, "");
    // Splice the pause at the script's close($0): the first file (f000.ts
    // in sorted order) is already read clean when the awk program hits it.
    // The hook runs once (gated flag), touches the marker, then polls for
    // the gate file the test creates after editing f000.ts. The program
    // arrives as the last argument; -v/stream args pass through verbatim.
    const fakeAwk = join(fakeBin, "awk");
    writeFileSync(
      fakeAwk,
      `#!/bin/bash\n` +
        `prog="\${!#}"\n` +
        `case "$prog" in *'close($0)'*) ;; *'BEGIN'*) exec "${realAwk}" "$@" ;; *) echo "lint-lines test gate: close hook missing — refusing" >&2; exit 1;; esac\n` +
        `gated_prog=\${prog/'close($0)'/'close($0); if (!gated) { gated = 1; system("touch ${marker}"); system("while [ ! -e ${gate} ]; do sleep 0.01; done") }'}\n` +
        `set -- "\${@:1:\$#-1}" "$gated_prog"\n` +
        `exec "${realAwk}" "$@"\n`,
    );
    chmodSync(fakeAwk, 0o755);
    const baseEnv = { ...process.env };
    const env = { ...baseEnv, PATH: `${fakeBin}:${baseEnv.PATH ?? ""}` };
    const proc = Bun.spawn(["bash", "scripts/lint-lines.sh"], { cwd: dir, stdout: "pipe", stderr: "pipe", env });
    const done = Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    try {
      await waitFor(() => existsSync(marker), 10_000, "lint-lines fake awk closed the first file");
    } catch (e) {
      // Open the gate so a failed wait cannot leave awk polling forever.
      try { writeFileSync(gate, ""); } catch { /* swept */ }
      throw e;
    }
    writeFileSync(join(dir, "f000.ts"), "x".repeat(401) + "\n");
    writeFileSync(gate, "");
    const [code, out, err] = await done;
    expect(code).toBe(1);
    expect(err).toMatch(/f000\.ts:1: 401 bytes \(cap 400\)|f000\.ts changed during the check|source file changed during the check/);
    expect(out).not.toContain("files checked");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeBin, { recursive: true, force: true });
  }
}, 30_000);
// Concurrency: a listed path swapped to a fifo AFTER the -f gate and
// fingerprint-before (here: zzz_last.ts, while fake awk is paused after
// f000) blocks awk's getline open() forever with no writer. The watchdog
// (LINT_LINES_AWK_TIMEOUT pinned short) must kill the pass and refuse
// bounded — never a hang, never "checked". Deterministic via the same
// close($0) pause gate as the early-edit lane above.
// Concurrency (auto-fix): the fingerprint's mtime alone is restorable.
// A same-size in-place rewrite landing after awk read f000 clean, with
// the original mtime restored via utimens, compares equal on
// (%d %i %s %y), so the pass printed "checked" over bytes it never saw.
// ctime (%z GNU / %c BSD) cannot be restored by utimens — the kernel
// stamps it on the metadata change itself — so the same edit must
// refuse by the fingerprint lane. Deterministic via the same
// close($0) pause gate as the early-edit lane: awk is parked after
// f000 (read clean), the test rewrites f000 at the same size and
// restores its mtime, then opens the gate. Same byte length keeps the
// byte-cap lane silent, so only the fingerprint can refuse.
test.serial("lint:lines refuses a same-size edit with restored mtime (ctime fingerprint)", async () => {
  const { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { scratchRoot, waitFor } = await import("./scratch");
  const repoRoot = join(import.meta.dir, "..");
  const dir = scratchRoot("lint-lines-ctime-");
  const fakeBin = join(dir, "..", `lint-lines-ctime-bin-${process.pid}`);
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    mkdirSync(join(dir, "server"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "scripts", "lint-lines.sh"), readFileSync(join(repoRoot, "scripts", "lint-lines.sh"), "utf8"));
    writeFileSync(join(dir, "f000.ts"), "ok\n");
    writeFileSync(join(dir, "zzz_last.ts"), "ok\n");
    mkdirSync(fakeBin, { recursive: true });
    const marker = join(fakeBin, "awk-closed-first");
    const gate = join(fakeBin, "gate-open");
    const realAwk = (Bun.which("awk") ?? "/usr/bin/awk").replace(/\n$/, "");
    const fakeAwk = join(fakeBin, "awk");
    writeFileSync(
      fakeAwk,
      `#!/bin/bash\n` +
        `prog="\${!#}"\n` +
        `case "$prog" in *'close($0)'*) ;; *'BEGIN'*) exec "${realAwk}" "$@" ;; *) echo "lint-lines test gate: close hook missing — refusing" >&2; exit 1;; esac\n` +
        `gated_prog=\${prog/'close($0)'/'close($0); if (!gated) { gated = 1; system("touch ${marker}"); system("while [ ! -e ${gate} ]; do sleep 0.01; done") }'}\n` +
        `set -- "\${@:1:\$#-1}" "$gated_prog"\n` +
        `exec "${realAwk}" "$@"\n`,
    );
    chmodSync(fakeAwk, 0o755);
    const baseEnv = { ...process.env };
    const env = { ...baseEnv, PATH: `${fakeBin}:${baseEnv.PATH ?? ""}` };
    const proc = Bun.spawn(["bash", "scripts/lint-lines.sh"], { cwd: dir, stdout: "pipe", stderr: "pipe", env });
    const done = Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    try {
      await waitFor(() => existsSync(marker), 10_000, "lint-lines fake awk closed the first file");
    } catch (e) {
      try { writeFileSync(gate, ""); } catch { /* swept */ }
      throw e;
    }
    // Same-size rewrite ("ok" -> "ko": 3 bytes either way) + restore
    // the original mtime at nanosecond precision (Date-ms utimesSync
    // would leave %y differing and pass for the wrong reason): after a
    // real gap so the kernel stamps a fresh ctime, mtime/size/inode
    // compare equal and only ctime moves. A ctime-less fingerprint
    // passes this clean.
    const { spawnSync: spawnSync2 } = await import("node:child_process");
    const victim = join(dir, "f000.ts");
    const orig = statSync(victim, { bigint: true });
    // Poll a count (ctime moved), not a fixed 30 ms sleep: the sleep
    // decided the plant on scheduling — it can expire inside orig's
    // ctime quantum, aliasing the plant so the refusal below reads as
    // a lane that never fired. The write stamps fresh ctime; waitFor's
    // deadline refuses by name if it never lands.
    writeFileSync(victim, "ko\n");
    await waitFor(() => statSync(victim, { bigint: true }).ctimeNs !== orig.ctimeNs, 10_000, "ctime plant moved ctime");
    const restored = spawnSync2("python3", [
      "-c",
      "import os,sys; os.utime(sys.argv[1], ns=(int(sys.argv[2]), int(sys.argv[3])))",
      victim,
      String(orig.atimeNs),
      String(orig.mtimeNs),
    ]);
    expect(restored.status, restored.stderr?.toString()).toBe(0);
    const after = statSync(victim, { bigint: true });
    expect(after.mtimeNs).toBe(orig.mtimeNs);
    expect(after.size).toBe(orig.size);
    // Non-vacuity (bench-verdict §3/§6): the plant must move ctime, or the
    // refusal below cannot be credited to the ctime lane and a ctime-less
    // fingerprint would pass spuriously. On a filesystem whose ctime
    // quantum aliases the restored mtime this fails here by name instead
    // of passing the gate lane vacuously.
    expect(after.ctimeNs, "ctime plant must move ctime").not.toBe(orig.ctimeNs);
    writeFileSync(gate, "");
    const [code, out, err] = await done;
    expect(code).toBe(1);
    expect(err).toContain("f000.ts changed during the check");
    expect(out).not.toContain("files checked");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeBin, { recursive: true, force: true });
  }
}, 30_000);
test.serial("lint:lines refuses a late file swapped to a fifo mid-pass instead of hanging", async () => {
  const { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } = await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const { join } = await import("node:path");
  const { scratchRoot, waitFor } = await import("./scratch");
  const repoRoot = join(import.meta.dir, "..");
  const dir = scratchRoot("lint-lines-fifo-swap-");
  const fakeBin = join(dir, "..", `lint-lines-fifo-swap-bin-${process.pid}`);
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    mkdirSync(join(dir, "server"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "scripts", "lint-lines.sh"), readFileSync(join(repoRoot, "scripts", "lint-lines.sh"), "utf8"));
    writeFileSync(join(dir, "f000.ts"), "ok\n");
    writeFileSync(join(dir, "zzz_last.ts"), "ok\n");
    mkdirSync(fakeBin, { recursive: true });
    const marker = join(fakeBin, "awk-closed-first");
    const gate = join(fakeBin, "gate-open");
    const realAwk = (Bun.which("awk") ?? "/usr/bin/awk").replace(/\n$/, "");
    const fakeAwk = join(fakeBin, "awk");
    writeFileSync(
      fakeAwk,
      `#!/bin/bash\n` +
        `prog="\${!#}"\n` +
        `case "$prog" in *'close($0)'*) ;; *) echo "lint-lines test gate: close hook missing — refusing" >&2; exit 1;; esac\n` +
        `gated_prog=\${prog/'close($0)'/'close($0); if (!gated) { gated = 1; system("touch ${marker}"); system("while [ ! -e ${gate} ]; do sleep 0.01; done") }'}\n` +
        `set -- "\${@:1:\$#-1}" "$gated_prog"\n` +
        `exec "${realAwk}" "$@"\n`,
    );
    chmodSync(fakeAwk, 0o755);
    const baseEnv = { ...process.env };
    const env = { ...baseEnv, PATH: `${fakeBin}:${baseEnv.PATH ?? ""}`, LINT_LINES_AWK_TIMEOUT: "2" };
    const proc = Bun.spawn(["bash", "scripts/lint-lines.sh"], { cwd: dir, stdout: "pipe", stderr: "pipe", env });
    const done = Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    try {
      await waitFor(() => existsSync(marker), 10_000, "lint-lines fake awk closed the first file");
    } catch (e) {
      try { writeFileSync(gate, ""); } catch { /* swept */ }
      throw e;
    }
    unlinkSync(join(dir, "zzz_last.ts"));
    expect(spawnSync("mkfifo", [join(dir, "zzz_last.ts")]).status).toBe(0);
    writeFileSync(gate, "");
    const [code, out, err] = await done;
    expect(code).toBe(1);
    // Bounded-refusal verdict is the watchdog's own text naming the pinned
    // 2s deadline, plus an event witness that the fifo swap actually
    // happened before the refusal — not a wall-clock elapsed bound:
    // elapsed < 15s on a shared runner fails an unchanged correct build
    // under load (spawn + marker + fixtures ride inside it, no A/A
    // noise floor) and passes a 14s hang. A hang instead trips the test
    // timeout. No wall anchor is kept: a clock read deciding nothing
    // (voided below) invites a future elapsed verdict on this lane.
    expect(existsSync(join(dir, "zzz_last.ts"))).toBe(true);
    expect(err).toContain("did not finish within 2s");
    expect(out).not.toContain("files checked");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeBin, { recursive: true, force: true });
  }
}, 30_000);
// Deterministic gate (benchmark-verdict auto-fix): the old 150 ms timer
// raced a 300-file pass that finishes faster on a warm host, so on that
// host the edit landed after the verdict and the lane passed via the
// byte-cap lane on a second run — a fingerprint that never fires still
// passed, so the verdict did not mean what it said. Same close($0) fake-
// awk pause as the early-edit lane above, but the victim is f150.ts
// (awk is parked after f000, so f150 is still unread): the test rewrites
// f150 at the SAME size under the cap ("ok" -> "ko"), so the byte-cap
// lane stays silent and only the fingerprint lane can refuse. If the
// close($0) hook no longer splices, the marker never appears and waitFor
// refuses by name instead of passing on a timer that never fired.
test.serial("lint:lines refuses a source edited in place during the check (fingerprint lane only)", async () => {
  const { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { scratchRoot, waitFor } = await import("./scratch");
  const repoRoot = join(import.meta.dir, "..");
  const dir = scratchRoot("lint-lines-edit-");
  const fakeBin = join(dir, "..", `lint-lines-edit-bin-${process.pid}`);
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    mkdirSync(join(dir, "server"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "scripts", "lint-lines.sh"), readFileSync(join(repoRoot, "scripts", "lint-lines.sh"), "utf8"));
    for (let i = 0; i < 300; i++) writeFileSync(join(dir, `f${String(i).padStart(3, "0")}.ts`), "ok\n");
    mkdirSync(fakeBin, { recursive: true });
    const marker = join(fakeBin, "awk-closed-first");
    const gate = join(fakeBin, "gate-open");
    const realAwk = (Bun.which("awk") ?? "/usr/bin/awk").replace(/\n$/, "");
    const fakeAwk = join(fakeBin, "awk");
    writeFileSync(
      fakeAwk,
      `#!/bin/bash\n` +
        `prog="\${!#}"\n` +
        `case "$prog" in *'close($0)'*) ;; *'BEGIN'*) exec "${realAwk}" "$@" ;; *) echo "lint-lines test gate: close hook missing — refusing" >&2; exit 1;; esac\n` +
        `gated_prog=\${prog/'close($0)'/'close($0); if (!gated) { gated = 1; system("touch ${marker}"); system("while [ ! -e ${gate} ]; do sleep 0.01; done") }'}\n` +
        `set -- "\${@:1:\$#-1}" "$gated_prog"\n` +
        `exec "${realAwk}" "$@"\n`,
    );
    chmodSync(fakeAwk, 0o755);
    const baseEnv = { ...process.env };
    const env = { ...baseEnv, PATH: `${fakeBin}:${baseEnv.PATH ?? ""}` };
    const proc = Bun.spawn(["bash", "scripts/lint-lines.sh"], { cwd: dir, stdout: "pipe", stderr: "pipe", env });
    const done = Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    try {
      await waitFor(() => existsSync(marker), 10_000, "lint-lines fake awk closed the first file");
    } catch (e) {
      try { writeFileSync(gate, ""); } catch { /* swept */ }
      throw e;
    }
    // Same size, under cap: awk will read "ko" clean, so only the
    // before/after fingerprint (mtime/ctime moved) can refuse.
    writeFileSync(join(dir, "f150.ts"), "ko\n");
    writeFileSync(gate, "");
    const [code, out, err] = await done;
    expect(code).toBe(1);
    expect(err).toContain("f150.ts changed during the check");
    expect(err).not.toContain("401 bytes");
    expect(out).not.toContain("files checked");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeBin, { recursive: true, force: true });
  }
}, 30_000);
// Concurrency (auto-fix): lint-shell fingerprint carried mtime only, so a
// same-size in-place rewrite with restored mtime compared equal and passed
// as checked over bytes shellcheck never saw. Fake shellcheck pauses on a
// gate so the edit lands deterministically mid-check; ctime cannot be
// restored by utimens, so the after snapshot must differ and refuse.
test.serial("lint:shell refuses a same-size edit with restored mtime (ctime fingerprint)", async () => {
  const { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } = await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const { join } = await import("node:path");
  const { scratchRoot, waitFor } = await import("./scratch");
  const repoRoot = join(import.meta.dir, "..");
  const dir = scratchRoot("lint-shell-ctime-");
  const fakeBin = join(dir, "..", `lint-shell-ctime-bin-${process.pid}`);
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "scripts", "lint-shell.sh"), readFileSync(join(repoRoot, "scripts", "lint-shell.sh"), "utf8"));
    writeFileSync(join(dir, "scripts", "a.sh"), "#!/bin/sh\necho ok\n");
    writeFileSync(join(dir, "scripts", "z.sh"), "#!/bin/sh\necho original\n");
    mkdirSync(fakeBin, { recursive: true });
    const marker = join(fakeBin, "started");
    const gate = join(fakeBin, "gate-open");
    writeFileSync(
      join(fakeBin, "shellcheck"),
      "#!/bin/bash\n" +
        'if [ "$1" = "--version" ]; then echo "version: 0.10.0"; exit 0; fi\n' +
        `touch "${marker}"\n` +
        `while [ ! -e "${gate}" ]; do sleep 0.02; done\n` +
        "exit 0\n",
    );
    chmodSync(join(fakeBin, "shellcheck"), 0o755);
    const baseEnv = { ...process.env };
    const proc = Bun.spawn(["bash", "scripts/lint-shell.sh"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...baseEnv, PATH: `${fakeBin}:${baseEnv.PATH ?? ""}` },
    });
    const done = Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    try {
      await waitFor(() => existsSync(marker), 10_000, "lint-shell fake shellcheck started");
    } catch (e) {
      try { writeFileSync(gate, ""); } catch { /* swept */ }
      throw e;
    }
    const victim = join(dir, "scripts", "z.sh");
    const orig = statSync(victim, { bigint: true });
    // Poll a count (ctime moved), not a fixed 30 ms sleep: the sleep
    // decided the plant on scheduling — it can expire inside orig's
    // ctime quantum, aliasing the plant so the refusal below reads as
    // a lane that never fired. The write stamps fresh ctime; waitFor's
    // deadline refuses by name if it never lands.
    writeFileSync(victim, "#!/bin/sh\necho ALTERED!\n");
    await waitFor(() => statSync(victim, { bigint: true }).ctimeNs !== orig.ctimeNs, 10_000, "ctime plant moved ctime");
    const restored = spawnSync("python3", [
      "-c",
      "import os,sys; os.utime(sys.argv[1], ns=(int(sys.argv[2]), int(sys.argv[3])))",
      victim,
      String(orig.atimeNs),
      String(orig.mtimeNs),
    ]);
    expect(restored.status, restored.stderr?.toString()).toBe(0);
    const after = statSync(victim, { bigint: true });
    expect(after.mtimeNs).toBe(orig.mtimeNs);
    expect(after.size).toBe(orig.size);
    // Non-vacuity (bench-verdict §3/§6): the plant must move ctime, or the
    // refusal below cannot be credited to the ctime lane and a ctime-less
    // fingerprint would pass spuriously. On a filesystem whose ctime
    // quantum aliases the restored mtime this fails here by name instead
    // of passing the gate lane vacuously.
    expect(after.ctimeNs, "ctime plant must move ctime").not.toBe(orig.ctimeNs);
    writeFileSync(gate, "");
    const [code, out, err] = await done;
    expect(code).toBe(1);
    expect(err).toContain("a script changed during the check");
    expect(out).not.toContain("scripts checked");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeBin, { recursive: true, force: true });
  }
}, 30_000);
// SIMD-review lane equivalence (auto-fix, test-only): lint-shell.sh's
// LINT_SHELL_TIMEOUT watchdog guards (leading-zero octal, >9-digit
// overflow, zero/non-numeric) had no pin - only the valid "2" in the fifo
// test below ran. Dropping the leading-zero guard arms "012" as 10s and
// dies on "08" with bash's unnamed octal error; dropping the size guard
// wraps the deadline. Pin each refusal by name (code 1, named value, no
// "checked" verdict, no unnamed bash arithmetic error), plus a valid
// timeout still checking, mirroring the lint-lines timeout pin.
test.serial("lint:shell refuses bad LINT_SHELL_TIMEOUT shapes by name", async () => {
  const { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { scratchRoot } = await import("./scratch");
  const repoRoot = join(import.meta.dir, "..");
  const dir = scratchRoot("lint-shell-timeout-");
  const fakeBin = join(dir, "..", `lint-shell-timeout-bin-${process.pid}`);
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "scripts", "lint-shell.sh"), readFileSync(join(repoRoot, "scripts", "lint-shell.sh"), "utf8"));
    writeFileSync(join(dir, "scripts", "a.sh"), "#!/bin/sh\necho ok\n");
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(
      join(fakeBin, "shellcheck"),
      "#!/bin/sh\n" +
        'if [ "$1" = "--version" ]; then echo "version: 0.10.0"; exit 0; fi\n' +
        'echo checked:$@\n',
    );
    chmodSync(join(fakeBin, "shellcheck"), 0o755);
    const baseEnv = { ...process.env };
    const run = async (timeout: string, seconds?: string) => {
      const proc = Bun.spawn(["bash", "scripts/lint-shell.sh"], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...baseEnv, PATH: `${fakeBin}:${baseEnv.PATH ?? ""}`, LINT_SHELL_TIMEOUT: timeout, ...(seconds === undefined ? {} : { SECONDS: seconds }) },
      });
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code, out, err };
    };
    // Perf: lanes run concurrently (measured: seq valid pair 2059 ms vs
    // par 1071 ms — each valid run pays the script's sleep-1 poll tick;
    // refuse lanes are ~10 ms each). Spawns share only the read-only
    // scratch tree and fake shellcheck; mktemp files and process groups
    // are per-spawn, so no verdict depends on another lane's timing.
    const refuseLanes: [string, string][] = [
      ["08", "has a leading zero"],
      ["012", "has a leading zero"],
      ["00", "has a leading zero"],
      ["1234567890", "is too large to arm as a bash deadline"],
      ["9999999999", "is too large to arm as a bash deadline"],
      ["0", "is not a positive whole number of seconds"],
      ["abc", "is not a positive whole number of seconds"],
      ["1.5", "is not a positive whole number of seconds"],
      ["-1", "is not a positive whole number of seconds"],
    ];
    const refuseResults = await Promise.all(refuseLanes.map(([v]) => run(v)));
    refuseLanes.forEach(([v, needle], i) => {
      const r = refuseResults[i]!;
      expect(r.code, v).toBe(1);
      expect(r.err, v).toContain(needle);
      if (needle === "has a leading zero") {
        expect(r.err, v).toContain(`'${v}'`);
        expect(r.err, v).not.toContain("value too great for base");
      }
      expect(r.out, v).not.toContain("scripts checked");
    });
    const ok = await run("30");
    expect(ok.code, ok.err).toBe(0);
    expect(ok.out).toContain("checked:--severity=style scripts/a.sh scripts/lint-shell.sh");
    expect(ok.out).toContain("2 scripts checked");
    // Benchmark-verdict arm lane: a 9-digit timeout passes the length
    // guard above, but SECONDS + timeout can still wrap int64 negative
    // in a long-lived shell, firing the watchdog at once on a healthy
    // pass (or reading a bound the pass never had). The armed-sum check
    // refuses by name instead of deciding on a wrapped deadline.
    // Decide it exactly, not either-way: run("999999999") alone accepts
    // code 0 or 1, so dropping the armed check (the wrapped sum then
    // fires the watchdog mid-pass with different text, or on a shell
    // where the sum still arms, passes clean) still passes — a gate
    // that passes the regression it exists to catch. Plant SECONDS at
    // int64 max via the environment (bash imports it as its SECONDS
    // builtin): SECONDS + 999999999 wraps negative, so the armed check
    // must refuse by name with code 1 and no "checked" verdict, and
    // the no-plant control must pass clean. Dropping the armed check
    // fails the planted lane on any runner.
    // Wrapped + unwrapped controls run concurrently for the same reason
    // as the refuse lanes above: the wrapped lane refuses at arm time
    // (~10 ms) while the valid control pays the 1 s poll tick.
    const [wrapped, unwrapped] = await Promise.all([run("999999999", "9223372036854775800"), run("999999999")]);
    expect(wrapped.code, wrapped.err).toBe(1);
    expect(wrapped.err).toContain("cannot be armed as a bash deadline");
    expect(wrapped.err).toContain("999999999");
    expect(wrapped.out).not.toContain("scripts checked");
    expect(unwrapped.code, unwrapped.err).toBe(0);
    expect(unwrapped.out).toContain("2 scripts checked");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeBin, { recursive: true, force: true });
  }
});

// Benchmark-verdict lane (auto-fix): lint-shell GATE_DIR prune rides
// find -path over a one-name-per-line list, so a tab or newline in the
// name splits the list it pins (one name reads as two paths, one of
// which decides nothing) while still printing "checked". Refuse tab
// and newline by name, mirroring the lint-lines GATE_DIR guard; the
// glob lanes in narrator.test pin the other shapes.
test.serial("lint:shell refuses GATE_DIR with tab or newline by name", async () => {
  const { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { scratchRoot } = await import("./scratch");
  const repoRoot = join(import.meta.dir, "..");
  const dir = scratchRoot("lint-shell-gatedir-ws-");
  const fakeBin = join(dir, "..", `lint-shell-gatedir-ws-bin-${process.pid}`);
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "scripts", "lint-shell.sh"), readFileSync(join(repoRoot, "scripts", "lint-shell.sh"), "utf8"));
    writeFileSync(join(dir, "scripts", "a.sh"), "#!/bin/sh\necho ok\n");
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(
      join(fakeBin, "shellcheck"),
      "#!/bin/sh\n" +
        'if [ "$1" = "--version" ]; then echo "version: 0.10.0"; exit 0; fi\n' +
        'echo checked:$@\n',
    );
    chmodSync(join(fakeBin, "shellcheck"), 0o755);
    const baseEnv = { ...process.env };
    for (const gateDir of ["x\ty", "x\ny"]) {
      const proc = Bun.spawn(["bash", "scripts/lint-shell.sh"], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...baseEnv, PATH: `${fakeBin}:${baseEnv.PATH ?? ""}`, GATE_DIR: gateDir },
      });
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      expect(code, JSON.stringify(gateDir)).toBe(1);
      expect(err, JSON.stringify(gateDir)).toContain("is not a single directory name");
      expect(out, JSON.stringify(gateDir)).not.toContain("scripts checked");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeBin, { recursive: true, force: true });
  }
});

// Concurrency (auto-fix): a listed script swapped to a fifo AFTER the
// fingerprint-before (while fake shellcheck is paused) blocks its open()
// forever with no writer. The watchdog (LINT_SHELL_TIMEOUT pinned short)
// must kill the pass and refuse bounded, never a hang, never checked.
test.serial("lint:shell refuses a late script swapped to a fifo mid-pass instead of hanging", async () => {
  const { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } = await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const { join } = await import("node:path");
  const { scratchRoot, waitFor } = await import("./scratch");
  const repoRoot = join(import.meta.dir, "..");
  const dir = scratchRoot("lint-shell-fifo-");
  const fakeBin = join(dir, "..", `lint-shell-fifo-bin-${process.pid}`);
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "scripts", "lint-shell.sh"), readFileSync(join(repoRoot, "scripts", "lint-shell.sh"), "utf8"));
    writeFileSync(join(dir, "scripts", "a.sh"), "#!/bin/sh\necho ok\n");
    writeFileSync(join(dir, "scripts", "z.sh"), "#!/bin/sh\necho victim\n");
    mkdirSync(fakeBin, { recursive: true });
    const marker = join(fakeBin, "started");
    const gate = join(fakeBin, "gate-open");
    writeFileSync(
      join(fakeBin, "shellcheck"),
      "#!/bin/bash\n" +
        'if [ "$1" = "--version" ]; then echo "version: 0.10.0"; exit 0; fi\n' +
        `touch "${marker}"\n` +
        `while [ ! -e "${gate}" ]; do sleep 0.02; done\n` +
        'for a in "$@"; do cat "$a" >/dev/null; done\n' +
        "exit 0\n",
    );
    chmodSync(join(fakeBin, "shellcheck"), 0o755);
    const baseEnv = { ...process.env };
    const proc = Bun.spawn(["bash", "scripts/lint-shell.sh"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...baseEnv, PATH: `${fakeBin}:${baseEnv.PATH ?? ""}`, LINT_SHELL_TIMEOUT: "2" },
    });
    const done = Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    try {
      await waitFor(() => existsSync(marker), 10_000, "lint-shell fake shellcheck started");
    } catch (e) {
      try { writeFileSync(gate, ""); } catch { /* swept */ }
      throw e;
    }
    unlinkSync(join(dir, "scripts", "z.sh"));
    expect(spawnSync("mkfifo", [join(dir, "scripts", "z.sh")]).status).toBe(0);
    writeFileSync(gate, "");
    const [code, out, err] = await done;
    expect(code).toBe(1);
    expect(err).toContain("did not finish within 2s");
    expect(out).not.toContain("scripts checked");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeBin, { recursive: true, force: true });
  }
}, 30_000);
// Concurrency (auto-fix): lint-shell runs shellcheck in its own process
// group under the watchdog. Killing only the leader orphaned the group
// (a signal to lint-shell took lint down and left shellcheck blocked
// forever holding stdout — reproduced), and a bare wait on a
// TERM-ignoring leader hung past the deadline. The group must be reaped
// boundedly (TERM, KILL escalation) on signal and on timeout alike.
test.serial("lint:shell reaps its shellcheck group on TERM instead of orphaning it", async () => {
  const { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { spawnSync: spawnSyncT } = await import("node:child_process");
  const { join } = await import("node:path");
  const { scratchRoot, waitFor } = await import("./scratch");
  const repoRoot = join(import.meta.dir, "..");
  const dir = scratchRoot("lint-shell-term-");
  const fakeBin = join(dir, "..", `lint-shell-term-bin-${process.pid}`);
  let scPid = 0;
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "scripts", "lint-shell.sh"), readFileSync(join(repoRoot, "scripts", "lint-shell.sh"), "utf8"));
    writeFileSync(join(dir, "scripts", "a.sh"), "#!/bin/sh\necho ok\n");
    mkdirSync(fakeBin, { recursive: true });
    const pidFile = join(fakeBin, "sc.pid");
    const gate = join(fakeBin, "gate-open");
    writeFileSync(
      join(fakeBin, "shellcheck"),
      "#!/bin/bash\n" +
        'if [ "$1" = "--version" ]; then echo "version: 0.10.0"; exit 0; fi\n' +
        `echo $$ > "${pidFile}"\n` +
        `while [ ! -e "${gate}" ]; do sleep 0.02; done\n` +
        "exit 0\n",
    );
    chmodSync(join(fakeBin, "shellcheck"), 0o755);
    const baseEnv = { ...process.env };
    const proc = Bun.spawn(["bash", "scripts/lint-shell.sh"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...baseEnv, PATH: `${fakeBin}:${baseEnv.PATH ?? ""}` },
    });
    const done = Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    try {
      await waitFor(() => existsSync(pidFile), 10_000, "lint-shell fake shellcheck started");
    } catch (e) {
      try { writeFileSync(gate, ""); } catch { /* swept */ }
      throw e;
    }
    scPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(scPid) && scPid > 0).toBe(true);
    proc.kill("SIGTERM");
    await waitFor(() => spawnSyncT("kill", ["-0", String(scPid)]).status !== 0, 10_000, "shellcheck group reaped after lint-shell TERM");
    const [code] = await done;
    expect(code).toBe(143);
    scPid = 0;
  } finally {
    try { writeFileSync(join(fakeBin, "gate-open"), ""); } catch { /* swept */ }
    if (scPid > 0) { try { spawnSyncT("kill", ["-9", String(scPid)]); } catch { /* gone */ } }
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeBin, { recursive: true, force: true });
  }
}, 30_000);
// Explicit 30 s per-test timeout (bun default is 5 s): this lane's work
// is the gate's own 2 s watchdog deadline plus the TERM-to-KILL reap poll
// (escalation at ~2 s), so at the default the runner kill lands before
// the gate's refusal can be read — the verdict was the runner's
// 5000 ms, not the watchdog's (observed fail at 5001 ms on an unchanged
// build whose refusal arrived at ~4.1 s). 30 s leaves the gate's
// deadline the deciding bound; a wedged reap still refuses by name
// there, never passes. Same shape as tests/art.test.ts's timeout.
test.serial("lint:shell watchdog KILLs a TERM-ignoring shellcheck instead of hanging on wait", async () => {
  const { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { spawnSync: spawnSyncT } = await import("node:child_process");
  const { join } = await import("node:path");
  const { scratchRoot } = await import("./scratch");
  const repoRoot = join(import.meta.dir, "..");
  const dir = scratchRoot("lint-shell-stubborn-");
  const fakeBin = join(dir, "..", `lint-shell-stubborn-bin-${process.pid}`);
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "scripts", "lint-shell.sh"), readFileSync(join(repoRoot, "scripts", "lint-shell.sh"), "utf8"));
    writeFileSync(join(dir, "scripts", "a.sh"), "#!/bin/sh\necho ok\n");
    mkdirSync(fakeBin, { recursive: true });
    const pidFile = join(fakeBin, "sc.pid");
    writeFileSync(
      join(fakeBin, "shellcheck"),
      "#!/bin/bash\n" +
        'if [ "$1" = "--version" ]; then echo "version: 0.10.0"; exit 0; fi\n' +
        `echo $$ > "${pidFile}"\n` +
        "trap '' TERM\n" +
        "while true; do sleep 1; done\n",
    );
    chmodSync(join(fakeBin, "shellcheck"), 0o755);
    const baseEnv = { ...process.env };
    const proc = Bun.spawn(["bash", "scripts/lint-shell.sh"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...baseEnv, PATH: `${fakeBin}:${baseEnv.PATH ?? ""}`, LINT_SHELL_TIMEOUT: "2" },
    });
    const [code, , err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(code).toBe(1);
    expect(err).toContain("did not finish within 2s");
    const scPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(scPid) && scPid > 0).toBe(true);
    expect(spawnSyncT("kill", ["-0", String(scPid)]).status).not.toBe(0);
  } finally {
    try { spawnSyncT("pkill", ["-9", "-f", fakeBin]); } catch { /* gone */ }
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeBin, { recursive: true, force: true });
  }
}, 30_000);
// Benchmark-verdict auto-fix: lint-shell.sh's post-check re-walk refusal
// ("shell discovery changed between walks") had no pin - dropping it
// passes a tree that gained a script during the check as "checked"
// over the first walk's list. Fake shellcheck pauses on a gate so a
// NEW shell script (scripts/new.sh) lands deterministically mid-check,
// after discovery and before the re-walk: names must part and refuse.
test.serial("lint:shell refuses a script added during the check (re-walk disagreement)", async () => {
  const { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { scratchRoot, waitFor } = await import("./scratch");
  const repoRoot = join(import.meta.dir, "..");
  const dir = scratchRoot("lint-shell-rewalk-");
  const fakeBin = join(dir, "..", `lint-shell-rewalk-bin-${process.pid}`);
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "scripts", "lint-shell.sh"), readFileSync(join(repoRoot, "scripts", "lint-shell.sh"), "utf8"));
    writeFileSync(join(dir, "scripts", "a.sh"), "#!/bin/sh\necho ok\n");
    mkdirSync(fakeBin, { recursive: true });
    const marker = join(fakeBin, "started");
    const gate = join(fakeBin, "gate-open");
    const fakeShellcheck =
      "#!/bin/bash\n" +
      'if [ "$1" = "--version" ]; then echo "version: 0.10.0"; exit 0; fi\n' +
      `touch "${marker}"\n` +
      `while [ ! -e "${gate}" ]; do sleep 0.02; done\n` +
      "exit 0\n";
    writeFileSync(join(fakeBin, "shellcheck"), fakeShellcheck);
    chmodSync(join(fakeBin, "shellcheck"), 0o755);
    const baseEnv = { ...process.env };
    const proc = Bun.spawn(["bash", "scripts/lint-shell.sh"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...baseEnv, PATH: `${fakeBin}:${baseEnv.PATH ?? ""}` },
    });
    const done = Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    try {
      await waitFor(() => existsSync(marker), 10_000, "lint-shell fake shellcheck started");
    } catch (e) {
      try { writeFileSync(gate, ""); } catch { /* swept */ }
      throw e;
    }
    writeFileSync(join(dir, "scripts", "new.sh"), "#!/bin/sh\necho added mid-check\n");
    writeFileSync(gate, "");
    const [code, out, err] = await done;
    expect(code).toBe(1);
    expect(err).toContain("shell discovery changed between walks");
    expect(out).not.toContain("scripts checked");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeBin, { recursive: true, force: true });
  }
}, 30_000);
// Concurrency: discovery's shebang read ran before the regular-file gate,
// so a listed script swapped to a fifo between find's -type f walk and
// the read blocked open() forever with no writer — discovery precedes
// the watchdog, so nothing bounded the hang. A fake find pauses after
// listing, the test swaps z.sh to a fifo deterministically, then the
// walk resumes into the read. The gate must refuse by name, bounded.
test.serial("lint:shell refuses a script swapped to a fifo during discovery instead of hanging", async () => {
  const { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } = await import("node:fs");
  const { spawnSync: spawnSyncT } = await import("node:child_process");
  const { join } = await import("node:path");
  const { scratchRoot, waitFor } = await import("./scratch");
  const repoRoot = join(import.meta.dir, "..");
  const dir = scratchRoot("lint-shell-disc-fifo-");
  const fakeBin = join(dir, "..", `lint-shell-disc-fifo-bin-${process.pid}`);
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, ".tool-versions"), `bun ${Bun.version}\n`);
    writeFileSync(join(dir, "scripts", "lint-shell.sh"), readFileSync(join(repoRoot, "scripts", "lint-shell.sh"), "utf8"));
    writeFileSync(join(dir, "scripts", "a.sh"), "#!/bin/sh\necho ok\n");
    writeFileSync(join(dir, "scripts", "z.sh"), "#!/bin/sh\necho victim\n");
    const marker = join(fakeBin, "find-listed");
    const gate = join(fakeBin, "find-gate-open");
    // command -v find inside the fake would resolve back to the fake
    // itself (fakeBin heads PATH), so capture the real binary's path
    // here and bake it in.
    const realFind = spawnSyncT("bash", ["-c", "command -v find"], { env: { PATH: "/usr/bin:/bin" } }).stdout?.toString().trim();
    expect(realFind, "real find on PATH").toMatch(/^\//);
    writeFileSync(
      join(fakeBin, "shellcheck"),
      "#!/bin/sh\n" +
        'if [ "$1" = "--version" ]; then echo "version: 0.10.0"; exit 0; fi\n' +
        "exit 0\n",
    );
    chmodSync(join(fakeBin, "shellcheck"), 0o755);
    // Fake find: real find's listing buffered, emitted, then pause and
    // touch the marker — but the consumer (sort | read loop) cannot read
    // z.sh until this stream resumes, so the swap lands deterministically
    // between the walk and the shebang read of z.sh.
    // Emit every line except the last (z.sh sorts last), pause, then emit
    // the tail: sort cannot pass z.sh to the read loop until the tail
    // arrives, so the swap lands deterministically before z.sh is read.
    writeFileSync(
      join(fakeBin, "find"),
      "#!/bin/bash\n" +
        `list=$("${realFind}" "$@")\n` +
        'head_lines=$(printf \'%s\\n\' "$list" | sed \'$d\')\n' +
        'last_line=$(printf \'%s\\n\' "$list" | tail -n 1)\n' +
        'printf \'%s\\n\' "$head_lines"\n' +
        `touch "${marker}"\n` +
        `while [ ! -e "${gate}" ]; do sleep 0.02; done\n` +
        'printf \'%s\\n\' "$last_line"\n',
    );
    chmodSync(join(fakeBin, "find"), 0o755);
    const baseEnv = { ...process.env };
    const proc = Bun.spawn(["bash", "scripts/lint-shell.sh"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...baseEnv, PATH: `${fakeBin}:${baseEnv.PATH ?? ""}`, LINT_SHELL_TIMEOUT: "2" },
    });
    const done = Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    try {
      await waitFor(() => existsSync(marker), 10_000, "lint-shell fake find listed files");
    } catch (e) {
      try { writeFileSync(gate, ""); } catch { /* swept */ }
      throw e;
    }
    unlinkSync(join(dir, "scripts", "z.sh"));
    expect(spawnSyncT("mkfifo", [join(dir, "scripts", "z.sh")]).status).toBe(0);
    writeFileSync(gate, "");
    const [code, out, err] = await Promise.race([
      done,
      Bun.sleep(15_000).then(() => {
        proc.kill("SIGKILL");
        throw new Error("lint:shell hung in discovery on a fifo-swapped script");
      }),
    ]);
    expect(code).toBe(1);
    expect(err).toContain("scripts/z.sh is not a regular file");
    expect(out).not.toContain("scripts checked");
  } finally {
    try { writeFileSync(join(fakeBin, "find-gate-open"), ""); } catch { /* swept */ }
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeBin, { recursive: true, force: true });
  }
}, 30_000);

// SIMD-review lane equivalence (auto-fix, test-only): lint-shell.sh's
// SOURCE_DATE_EPOCH sanitizer (empty/non-digit -> 0, leading zeros
// stripped for the compare only, >16 digits or lexicographically past
// 9007199254740991 -> 0, valid values exported verbatim) decides the
// stamp every lint:shell run shares: a widened ceiling or a
// stripped-verbatim break here exports a past-safe epoch while the
// check.sh pocket is pinned by extraction+exec in tests/tasks.test.ts,
// lint-lines.sh in tests/render.test.ts, and typecheck.sh by rule in
// tests/narrator.test.ts - this copy had only a source-presence pin.
// Exec the shipped block itself against the scalar reference spelling
// the stated contract, lane-for-lane.
test.serial("lint-shell SOURCE_DATE_EPOCH lanes match the safe-integer scalar reference", async () => {
  const { join } = await import("node:path");
  const src = readFileSync(join(import.meta.dir, "..", "scripts", "lint-shell.sh"), "utf8");
  const startAnchor = 'case "${SOURCE_DATE_EPOCH:-}"';
  const start = src.indexOf(startAnchor);
  expect(start, "lint-shell.sh SDE block start").toBeGreaterThanOrEqual(0);
  const endAnchor = "unset sde_norm";
  const endMark = src.indexOf(endAnchor, start);
  expect(endMark, "lint-shell.sh SDE block end").toBeGreaterThan(start);
  const fiMark = src.indexOf("\nfi\n", endMark);
  expect(fiMark, "lint-shell.sh SDE block fi").toBeGreaterThan(endMark);
  const block = src.slice(start, fiMark + 4);
  expect(block).toContain("9007199254740991");
  const MAX = "9007199254740991";
  const reference = (raw: string): string => {
    if (!/^[0-9]+$/.test(raw)) return "0";
    const norm = raw.replace(/^0+/, "") || "0";
    if (norm.length > 16 || (norm.length === 16 && norm > MAX)) return "0";
    return raw;
  };
  const inputs = ["", "x", "12x", "-1", " 1", "1.5", "0", "00", "0000", "1", "1700000000", "0001700000000", "9007199254740991", "9007199254740992", "99999999999999999999", "10000000000000000", "09007199254740992", "0009007199254740991"];
  const body = inputs.map((v) => `SOURCE_DATE_EPOCH=${JSON.stringify(v)}; export SOURCE_DATE_EPOCH; ${block.trimEnd()}; printf '%s\\n' "$SOURCE_DATE_EPOCH"`).join("\n");
  const proc = Bun.spawn(["bash", "-c", body], { stdout: "pipe", stderr: "pipe" });
  const [code, outText, errText] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  expect(code, errText).toBe(0);
  const got = outText.trimEnd().split("\n");
  expect(got.length).toBe(inputs.length);
  let checked = 0;
  for (let i = 0; i < inputs.length; i++) {
    expect(got[i], JSON.stringify(inputs[i])).toBe(reference(inputs[i]!));
    checked++;
  }
  expect(checked).toBe(inputs.length);
  expect(reference("9007199254740992")).toBe("0");
  expect(reference("0001700000000")).toBe("0001700000000");
});
