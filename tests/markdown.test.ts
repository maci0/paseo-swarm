import { expect, mock, test } from "bun:test";
import { captureErrors, lcg, pluginClientStub, pluginUiStub, reactNativeStub } from "./scratch";
import { lineCount, parseMarkdown, spansOf } from "../client/markdown";
import { sanitizeView } from "../server/overview";

mock.module("react-native", () => reactNativeStub);

const { parseTime } = await import("../client/bits");

test("parseTime rejects nonexistent calendar days instead of rolling them over", () => {
  // Date.parse rolls "2023-02-29" to Mar 1 (2023 is not a leap year), "2026-02-30"
  // to Mar 2 and "2026-04-31" to May 1 rather than returning NaN, so a stamp naming
  // a day that never occurred rendered/spanned as the following real day. Both the
  // agy space form and the ISO T form (and a date-only stamp) must read NaN.
  for (const t of [
    "2023-02-29 10:00:00",
    "2023-02-29T10:00:00Z",
    "2023-02-29T10:00:00",
    "2023-02-29",
    "2026-02-30 10:00:00",
    "2026-04-31 10:00:00",
    "2100-02-29 10:00:00",
    "1900-02-29T10:00:00Z",
    "2023-02-29 10:00:00+02:00",
    " 2023-02-29 10:00:00 ",
  ]) {
    expect(Number.isNaN(parseTime(t)), t).toBe(true);
  }
  // Real leap days and month ends still parse to the instant Date.parse gives them:
  // 2024 and 2000 are leap years, 2400 is a 400-divisible century leap, year 0000
  // is divisible by 400, and Apr 30 / Jan 31 are real month ends.
  for (const t of [
    "2024-02-29 10:00:00",
    "2024-02-29T10:00:00Z",
    "2000-02-29 10:00:00",
    "2400-02-29 10:00:00",
    "2026-04-30 10:00:00",
    "2026-01-31 10:00:00",
    "2026-12-31 23:59:59",
  ]) {
    expect(Number.isFinite(parseTime(t)), t).toBe(true);
  }
  expect(parseTime("0000-02-29 12:00:00")).toBe(Date.parse("0000-02-29T12:00:00"));
  // Month 13 / day 00 keep the NaN Date.parse already gave them (no new verdict).
  expect(Number.isNaN(parseTime("2026-13-01 10:00:00"))).toBe(true);
  expect(Number.isNaN(parseTime("2026-12-00 10:00:00"))).toBe(true);
});

test("inline code, bold and mentions; emails are not mentions", () => {
  expect(spansOf("run `cargo test` **now** @v35-verifier, mail a@b.c")).toEqual([
    { kind: "text", text: "run " },
    { kind: "code", text: "cargo test" },
    { kind: "text", text: " " },
    { kind: "bold", text: "now" },
    { kind: "text", text: " " },
    { kind: "mention", text: "@v35-verifier" },
    { kind: "text", text: ", mail a@b.c" },
  ]);
  expect(spansOf("")).toEqual([]);
});

test("blocks: heading, joined paragraph, bullets with depth, numbered, fenced code", () => {
  const blocks = parseMarkdown("## Plan\nfirst line\nsecond line\n\n- a\n  - b\n1. one\n```\nx = 1\n```\ntail");
  expect(blocks.map((b) => b.kind)).toEqual(["heading", "para", "bullet", "bullet", "bullet", "code", "para"]);
  expect(blocks[1]).toEqual({ kind: "para", spans: [{ kind: "text", text: "first line second line" }] });
  expect(blocks[3]).toMatchObject({ kind: "bullet", depth: 1, marker: "•" });
  expect(blocks[4]).toMatchObject({ marker: "1." });
  expect(blocks[5]).toEqual({ kind: "code", text: "x = 1" });
});

test("unterminated fence takes the rest; empty text is no blocks", () => {
  expect(parseMarkdown("```\na\nb")).toEqual([{ kind: "code", text: "a\nb" }]);
  expect(parseMarkdown("")).toEqual([]);
});

test("non-breaking-space indents and fences parse like plain spaces", () => {
  // trim/trimStart treat U+00A0/U+2003/U+3000 as whitespace; the no-alloc scans must too.
  expect(parseMarkdown("\u00a0# head")).toEqual([{ kind: "para", spans: [{ kind: "text", text: "# head" }] }]);
  expect(parseMarkdown("\u2003- item")).toMatchObject([{ kind: "bullet", depth: 0 }]);
  expect(parseMarkdown("\u3000")).toEqual([]);
  expect(parseMarkdown("\u00a0x\u00a0")).toEqual([{ kind: "para", spans: [{ kind: "text", text: "x" }] }]);
  expect(parseMarkdown("\u00a0```\ncode\n\u00a0```")).toEqual([{ kind: "code", text: "code" }]);
  // U+200B zero-width space is not JS whitespace, so the line stays a paragraph.
  expect(parseMarkdown("\u200bx")).toEqual([{ kind: "para", spans: [{ kind: "text", text: "\u200bx" }] }]);
});

test("line estimate grows with wrapping and code", () => {
  expect(lineCount(parseMarkdown("x".repeat(250)), 100)).toBe(3);
  expect(lineCount(parseMarkdown("```\n1\n2\n```"), 100)).toBe(3);
  // Exact multiples wrap to whole lines; one char past a multiple adds a line.
  expect(lineCount(parseMarkdown("x".repeat(200)), 100)).toBe(2);
  expect(lineCount(parseMarkdown("x".repeat(201)), 100)).toBe(3);
  // PostRow memoizes this on (blocks, charsPerLine): same inputs, same verdict.
  // Exact value, not >8: 900/100 is 9 lines, one past the 8-line collapse
  // threshold; the boundary (800/100 is exactly 8, not long) pins the > edge.
  const done = parseMarkdown("x".repeat(900));
  expect(lineCount(done, 100)).toBe(9);
  expect(lineCount(done, 100)).toBe(9);
  expect(lineCount(parseMarkdown("x".repeat(800)), 100)).toBe(8);
});

test("#seq references cap at nine digits, so ids stay exact integers", () => {
  // 999,999,999 is the largest ref; a tenth digit stays text rather than matching a
  // truncated prefix (the lookahead rejects it) whose number would name another post.
  expect(spansOf("see #999999999 end")).toEqual([
    { kind: "text", text: "see " },
    { kind: "ref", text: "#999999999" },
    { kind: "text", text: " end" },
  ]);
  expect(spansOf("see #1000000000 end")).toEqual([{ kind: "text", text: "see #1000000000 end" }]);
});

// Proof for the no-alloc scans (38a6c1e): parseMarkdown/spansOf must reproduce the trim/regex
// forms they replaced on every input below, including the ones no shipped case named: CRLF
// joining, U+FEFF indents/fences, bullet-depth cap, VT/FF and U+2028 whitespace, lone CR,
// verbatim fence bodies, astral text, and the marker/digit dispatch edges. The reference is the
// pre-cut implementation rebuilt from trimStart/trim/regexes, kept independent of the char-code
// scans so a scan edit that drifts fails here instead of in the UI.
//
// Both references below are fully independent of production code: the block reference
// tokenizes spans with its own INLINE + startsWith dispatch instead of calling spansOf.
// Sharing spansOf made the block proof circular for every span-bearing block — a spansOf
// drift would move both sides together and pass — and the fuzz inputs carried no inline
// markup at all (no backtick/@/#/emphasis tokens), so the shared half was never even
// exercised by the 3000 random inputs. Each reference now counts the span kinds it
// produced, and the test refuses to pass unless every kind was actually reached.
const INLINE_REF =
  /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\*(?!\s)[^*\n]+?(?<!\s)\*|(?<!\w)_(?!\s)[^_\n]+?(?<!\s)_(?!\w)|(?<![\w@])@[\w-]+|(?<![\w&#/-])#[1-9]\d{0,8}(?![\w-]))/g;
// Compiled once: the reference runs per fuzz input below, not per regex compile.
const CRLF_SPLIT = /\r\n/g;
const HEADING_REF = /^#{1,6}\s+(.*)$/;
const BULLET_REF = /^(\s*)([-*•]|\d+[.)])\s+(.*)$/;
const DIGIT_REF = /\d/;
const spanKindsSeen = new Set<string>();
const FIXED_INPUTS: string[] = [
  "first\r\nsecond",
  "# head\r\n- item\r\ntail",
  "\uFEFF- item",
  "\uFEFF```\ncode\n\uFEFF```",
  "        - deep",
  "      - deep",
  "     - deep",
  "\v- item",
  "\f# head",
  "para\r",
  "a\n\r\nb",
  "```\n  indented\n\ttabbed\n```",
  "```\ncode\n  keep",
  "bot\u{1F600} says hi",
  "- bot\u{1F600}",
  "\u2028- item",
  "\u0085x\u0085",
  "\u200B- item",
  "\u00A0```\ncode\n\u00A0```",
  "\t# head",
  "3) three",
  "** item",
  "***",
  "__bold__ and _ital_",
  "a\n\n\n\nb",
  "- one\n  continuation",
  "##Plan (no space)",
  "####### seven",
  "1.one",
  "* ",
  "`` not fence",
  // CRLF inside and around fences: codeBody's CRLF branch (per-line CR
  // strip, trailing-CR-at-close, unclosed-at-EOF keep) must reproduce the
  // replace(CRLF)+split reference, including a lone CR kept verbatim.
  "```\r\na\r\n```",
  "```\na\r\n\r\n```",
  "```\n\r\n```",
  "```\r\n\r\n```",
  "```\ncode\r\n```",
  "```\nx\r```",
  // Line terminators inside a would-be capture fail HEADING/BULLET outright;
  // one inside the `\s+` separator run is absorbed and still matches.
  "## a\rb",
  "## a\u2028b",
  "#\u2028x",
  "- a\rb",
  "- a\u2029b",
  "-\u2028x",
];
// The fixed input list shared by the reference-equality test and the
// production reach test below (module-level so the two cannot drift apart,
// and independent of test execution order).
function referenceSpans(line: string): ReturnType<typeof spansOf> {
  const out: ReturnType<typeof spansOf> = [];
  let at = 0;
  for (const m of line.matchAll(INLINE_REF)) {
    const tok = m[0]!;
    const i = m.index ?? 0;
    if (i > at) out.push({ kind: "text", text: line.slice(at, i) });
    if (tok.startsWith("`")) out.push({ kind: "code", text: tok.slice(1, -1) });
    else if (tok.startsWith("@")) out.push({ kind: "mention", text: tok });
    else if (tok.startsWith("#")) out.push({ kind: "ref", text: tok });
    else if (!tok.startsWith("**") && !tok.startsWith("__")) out.push({ kind: "italic", text: tok.slice(1, -1) });
    else out.push({ kind: "bold", text: tok.slice(2, -2) });
    at = i + tok.length;
  }
  if (at < line.length) out.push({ kind: "text", text: line.slice(at) });
  for (const s of out) spanKindsSeen.add(s.kind);
  return out;
}

test("parseMarkdown matches the trim/regex reference on CRLF, FEFF, depth-cap and whitespace edges", () => {
  const reference = (text: string) => {
    const lines = text.replace(CRLF_SPLIT, "\n").split("\n");
    const blocks: ReturnType<typeof parseMarkdown> = [];
    let para: string[] = [];
    const flush = () => {
      if (para.length) blocks.push({ kind: "para", spans: referenceSpans(para.join(" ")) });
      para = [];
    };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (line.trimStart().startsWith("```")) {
        flush();
        const body: string[] = [];
        for (i++; i < lines.length && !(lines[i] ?? "").trimStart().startsWith("```"); i++) body.push(lines[i] ?? "");
        blocks.push({ kind: "code", text: body.join("\n") });
        continue;
      }
      const h = HEADING_REF.exec(line);
      const b = h ? null : BULLET_REF.exec(line);
      if (h) {
        flush();
        blocks.push({ kind: "heading", spans: referenceSpans(h[1] ?? "") });
      } else if (b) {
        flush();
        const m2 = b[2] ?? "";
        blocks.push({ kind: "bullet", marker: DIGIT_REF.test(m2) ? m2 : "•", depth: Math.min(Math.floor((b[1] ?? "").length / 2), 3), spans: referenceSpans(b[3] ?? "") });
      } else {
        const trimmed = line.trim();
        if (trimmed) para.push(trimmed);
        else flush();
      }
    }
    flush();
    return blocks;
  };
  const inputs = FIXED_INPUTS;
  for (const input of inputs) expect(parseMarkdown(input)).toEqual(reference(input));
  const pieces = [" ", "\t", "\u00a0", "\u2003", "\uFEFF", "#", "-", "*", "•", "1", ".", "a", "`", "\n", "é", "\u2028", "\u0085", "\v", "\f", "@", "_", "#12", "**", "__", "``", "12", ")", "\r\n", "\r"];
  const rnd = lcg(42);
  for (let t = 0; t < 3000; t++) {
    let s = "";
    const n = rnd() % 30;
    for (let i = 0; i < n; i++) s += pieces[rnd() % pieces.length];
    expect(parseMarkdown(s)).toEqual(reference(s));
  }
  // The fuzz alphabet must actually reach every span kind: a kind the reference never
  // produced proves nothing about that branch of either side. (The old alphabet had no
  // @, _, #12 or emphasis tokens at all, so mention/italic/ref/bold were unreached here.)
  expect([...spanKindsSeen].sort()).toEqual(["bold", "code", "italic", "mention", "ref", "text"]);
});

// Reach proof for the production block dispatch: the reference equality above also
// holds if inputs silently stop reaching a branch (e.g. the alphabet loses the
// fence/heading/bullet pieces — the span-kind check cannot see block kinds).
// Pin the block kinds, bullet depths and markers parseMarkdown actually produced
// over the same fixed inputs, so a truncated input list fails loudly. The
// list is hoisted from the test above (FIXED_INPUTS): a second copy here
// drifted already (33 counted, 43 in the first test, six CRLF-fence cases
// never reaches-checked).
test("parseMarkdown fixed inputs reach every block kind, bullet depth and marker", () => {
  const inputs = FIXED_INPUTS;
  const kinds = new Set<string>();
  const depths = new Set<number>();
  const markers = new Set<string>();
  let compared = 0;
  for (const input of inputs) {
    for (const b of parseMarkdown(input)) {
      kinds.add(b.kind);
      if (b.kind === "bullet") {
        depths.add(b.depth);
        markers.add(b.marker);
      }
    }
    compared++;
  }
  expect(compared).toBe(43);
  expect([...kinds].sort()).toEqual(["bullet", "code", "heading", "para"]);
  expect(depths.has(0)).toBe(true);
  expect(depths.has(2)).toBe(true);
  expect(depths.has(3)).toBe(true);
  expect(markers.has("•")).toBe(true);
  expect(markers.has("3)")).toBe(true);
});

test("spansOf matches the startsWith dispatch reference on emphasis and astral edges", () => {
  const inputs = [
    "__bold__ _ital_ __x",
    "a \u{1F600} `code` #12",
    "** item *star* _under_",
    "see #9999999999 and #0",
    "`unclosed and *open",
    "x\u{1F600}y @mention-1 #42",
  ];
  for (const input of inputs) expect(spansOf(input)).toEqual(referenceSpans(input));
  for (const input of ["\u1680- item", "\u2000- a", "\u2001- b", "\u200A- c", "\u202F- d", "\u205F- e", "\u3000- f", "\uFEFF- g"]) {
    expect(parseMarkdown(input)[0]).toMatchObject({ kind: "bullet" });
  }
});

test("italics and #seq references; snake_case, bare asterisks and HTML entities stay text", () => {
  expect(spansOf("see #12 and *really* _now_")).toEqual([
    { kind: "text", text: "see " },
    { kind: "ref", text: "#12" },
    { kind: "text", text: " and " },
    { kind: "italic", text: "really" },
    { kind: "text", text: " " },
    { kind: "italic", text: "now" },
  ]);
  expect(spansOf("a_b_c, 2 * 3 * 4, issue#5, &#39;, #0, #12a")).toEqual([{ kind: "text", text: "a_b_c, 2 * 3 * 4, issue#5, &#39;, #0, #12a" }]);
  expect(spansOf("**bold** stays bold")[0]).toEqual({ kind: "bold", text: "bold" });
});

// Proof for the board memo comparators and the viaText memo (client/board.tsx,
// client/screens.tsx): identity-only memos served stale rows/headers after an in-place
// mutation, and the default shallow compares skipped rendered-field flips under a reused
// object — both verdicts then depended on object reuse, not content. The field compares
// must skip a rebuilt-but-equal object and must not skip any rendered-field change.
// (Mocks mirror tests/narrator.test.ts so this file passes standalone; board/screens are
// loaded dynamically for the same reason narrator.test.ts does.)
test("board memo comparators compare rendered fields, not identity; viaText tracks text edits", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub)
  mock.module("@getpaseo/plugin/client", () => pluginClientStub)
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub)
  const { boardShownRows, composerPropsEqual, controlRowPropsEqual, exchangeCardPropsEqual, viaText } = await import("../client/board");
  const { headerNeedsYou, swarmRowPropsEqual } = await import("../client/screens");

  const colors = {} as never;
  const line = { seq: 1, from: "a", text: "hi", time: "2026-01-01T00:00:00Z", channel: "docs" };
  expect(controlRowPropsEqual({ colors, line }, { colors, line: { ...line } })).toBe(true);
  expect(controlRowPropsEqual({ colors, line }, { colors, line: { ...line, text: "bye" } })).toBe(false);
  expect(controlRowPropsEqual({ colors, line }, { colors, line: { ...line, time: "2026-01-02T00:00:00Z" } })).toBe(false);
  expect(controlRowPropsEqual({ colors, line }, { colors, line: { ...line, seq: 2 } })).toBe(false);
  expect(controlRowPropsEqual({ colors, line }, { colors, line: { ...line, from: "b" } })).toBe(false);
  // `channel` is not rendered by ControlRow, so a channel-only flip correctly skips.
  expect(controlRowPropsEqual({ colors, line }, { colors, line: { ...line, channel: "other" } })).toBe(true);
  expect(controlRowPropsEqual({ colors, line }, { colors: {} as never, line })).toBe(false);

  const ex = { at: 1, text: "q", reply: "r", error: "", working: false };
  expect(exchangeCardPropsEqual({ colors, coordinator: "c", exchange: ex }, { colors, coordinator: "c", exchange: { ...ex } })).toBe(true);
  expect(exchangeCardPropsEqual({ colors, coordinator: "c", exchange: ex }, { colors, coordinator: "c", exchange: { ...ex, working: true } })).toBe(false);
  expect(exchangeCardPropsEqual({ colors, coordinator: "c", exchange: ex }, { colors, coordinator: "c", exchange: { ...ex, error: "boom" } })).toBe(false);
  expect(exchangeCardPropsEqual({ colors, coordinator: "c", exchange: ex }, { colors, coordinator: "c", exchange: { ...ex, reply: "r2" } })).toBe(false);
  expect(exchangeCardPropsEqual({ colors, coordinator: "c", exchange: ex }, { colors, coordinator: "c", exchange: { ...ex, at: 2 } })).toBe(false);
  expect(exchangeCardPropsEqual({ colors, coordinator: "c", exchange: ex }, { colors, coordinator: "c", exchange: { ...ex, text: "q2" } })).toBe(false);
  expect(exchangeCardPropsEqual({ colors, coordinator: "c", exchange: ex }, { colors: {} as never, coordinator: "c", exchange: ex })).toBe(false);
  expect(exchangeCardPropsEqual({ colors, coordinator: "c", exchange: ex }, { colors, coordinator: "other", exchange: ex })).toBe(false);

  const cp = { colors, swarmId: "s", coordinator: "c", initial: "hi", focus: true };
  expect(composerPropsEqual(cp, { ...cp })).toBe(true);
  expect(composerPropsEqual(cp, { ...cp, initial: "bye" })).toBe(false);
  expect(composerPropsEqual(cp, { ...cp, focus: false })).toBe(false);
  expect(composerPropsEqual(cp, { ...cp, coordinator: "other" })).toBe(false);
  expect(composerPropsEqual(cp, { ...cp, swarmId: "other" })).toBe(false);
  expect(composerPropsEqual(cp, { ...cp, colors: {} as never })).toBe(false);

  const s = {
    id: "1", title: "T", source: "paseo" as const, workspace: "W", coordinator: "c", members: 2, working: 1,
    needsYou: 0, alerts: 0, posts: 3, updated: "2026-01-01", providers: ["a"],
    party: [{ name: "p", state: "working" as const }],
  };
  const open = () => {}, warm = () => {}, cool = () => {};
  const base = { colors, art: undefined, s, compact: false, onOpen: open, onWarm: warm, onCool: cool };
  expect(swarmRowPropsEqual(base, { ...base, s: { ...s, party: [{ name: "p", state: "working" as const }] } })).toBe(true);
  // providers rebuilt with equal content must skip: per-reply summaries carry a fresh array.
  expect(swarmRowPropsEqual(base, { ...base, s: { ...s, providers: ["a"] } })).toBe(true);
  expect(swarmRowPropsEqual(base, { ...base, s: { ...s, needsYou: 1 } })).toBe(false);
  expect(swarmRowPropsEqual(base, { ...base, s: { ...s, working: 2 } })).toBe(false);
  expect(swarmRowPropsEqual(base, { ...base, s: { ...s, party: [{ name: "p", state: "waiting" as const }] } })).toBe(false);
  expect(swarmRowPropsEqual(base, { ...base, s: { ...s, providers: ["b"] } })).toBe(false);
  expect(swarmRowPropsEqual(base, { ...base, s: { ...s, providers: ["a", "b"] } })).toBe(false);
  expect(swarmRowPropsEqual(base, { ...base, s: { ...s, alerts: 1 } })).toBe(false);
  expect(swarmRowPropsEqual(base, { ...base, s: { ...s, title: "U" } })).toBe(false);
  expect(swarmRowPropsEqual(base, { ...base, s: { ...s, coordinator: "other" } })).toBe(false);
  expect(swarmRowPropsEqual(base, { ...base, compact: true })).toBe(false);
  expect(swarmRowPropsEqual(base, { ...base, art: {} as never })).toBe(false);
  expect(swarmRowPropsEqual(base, { ...base, onOpen: () => {} })).toBe(false);

  const post = { seq: 1, from: "a", to: [] as string[], all: false, via: [] as string[], text: "hi @#chan", brief: false, channel: "", time: "t" };
  expect(viaText(post)).toBe("@#chan");
  (post as { text: string }).text = "hi @#other";
  expect(viaText(post)).toBe("@#other");

  // A NaN seq is not a strictly-ascending run: `NaN >= x` and `x >= NaN` are both
  // false, so the fast-path check passed [1, NaN, 3] as ascending and reversed it
  // to [3, NaN, 1] instead of sorting newest-first. The row must land last (0, NaN)
  // in the comparator's equality fall-through, like `byUrgency` in shared/swarm.
  const mkPost = (seq: number) => ({ seq, from: "a", to: [] as string[], all: false, via: [] as string[], text: "t", brief: false, channel: "", time: "t" });
  const seqs = (rows: ReturnType<typeof boardShownRows>) => rows.map((r) => (r.kind === "post" ? r.post.seq : r.line.seq));
  expect(seqs(boardShownRows([mkPost(1), mkPost(Number.NaN), mkPost(3)], [], "", null, null, null, new Set(), null))).toEqual([3, 1, Number.NaN]);
  // Near-2^53 seqs: subtraction is exact in sign here, but the three-way form must
  // stay correct where `b - a` would overflow to Infinity for wider finite inputs.
  expect(seqs(boardShownRows([mkPost(1), mkPost(Number.MAX_SAFE_INTEGER)], [], "", null, null, null, new Set(), null))).toEqual([Number.MAX_SAFE_INTEGER, 1]);

  // Concurrency pin: a non-string `to` element's toString is a callback point
  // inside searchText's miss path. Mutating p.text during that coercion used
  // to stamp/serve a hybrid snapshot (pre-map text + post-map `to`), so the
  // first verdict read the old era and only the next call self-corrected.
  // The verdict must come from the post-coercion snapshot on the first call.
  let mutatedText = false;
  const flipText = {
    toString() {
      if (!mutatedText) {
        mutatedText = true;
        flipPost.text = "mutated needle";
      }
      return "bob";
    },
  };
  const flipPost = { seq: 7, from: "a", to: [flipText] as unknown as string[], all: false, via: [] as string[], text: "original body", brief: false, channel: "", time: "t" };
  expect(boardShownRows([flipPost], [], "mutated", null, null, null, new Set(), null).length).toBe(1);
  expect(mutatedText).toBe(true);
  let clearedText = false;
  const clearText = {
    toString() {
      if (!clearedText) {
        clearedText = true;
        clearPost.text = "clean body";
      }
      return "bob";
    },
  };
  const clearPost = { seq: 8, from: "a", to: [clearText] as unknown as string[], all: false, via: [] as string[], text: "has needle inside", brief: false, channel: "", time: "t" };
  expect(boardShownRows([clearPost], [], "needle", null, null, null, new Set(), null).length).toBe(0);
  expect(clearedText).toBe(true);

  // searchText presized lane (client/board.tsx): a hole in `to`, or a `to` shrunk
  // by a coercion callback mid-loop, must join exactly like the pre-cut `.map`
  // reference (holes empty, live length only) — never the literal "undefined" a
  // query can match. The lane reads `toLen` for its size only; a planted fault
  // that drops either guard fails the "undefined" verdicts below.
  const shownCount = (posts: never[], q: string) =>
    boardShownRows(posts as never, [], q, null, null, null, new Set(), null).length;
  const sparseTo = new Array<string>(2);
  sparseTo[0] = "bob";
  const sparsePost = { seq: 9, from: "a", to: sparseTo, all: false, via: [] as string[], text: "hello", brief: false, channel: "", time: "t" } as never;
  expect(shownCount([sparsePost], "undefined")).toBe(0);
  expect(shownCount([sparsePost], "bob")).toBe(1);
  let popped = false;
  const shrinkPost = { seq: 10, from: "a", to: [] as string[], all: false, via: [] as string[], text: "hello", brief: false, channel: "", time: "t" };
  const shrinky = {
    toString() {
      if (!popped) {
        popped = true;
        shrinkPost.to.pop();
      }
      return "bob";
    },
  };
  shrinkPost.to = [shrinky, "x"] as unknown as string[];
  expect(shownCount([shrinkPost as never], "undefined")).toBe(0);
  expect(popped).toBe(true);
  expect(shownCount([shrinkPost as never], "bob")).toBe(1);

  // A corrupt count (NaN/Infinity/fractional/negative/huge) must not poison the
  // workspace total: unguarded `needsYou += s.needsYou` made the header badge
  // vanish on NaN, or render "Infinity need you" on Infinity.
  const hdr = (needsYou: number) => ({ needsYou }) as never;
  expect(headerNeedsYou([hdr(1), hdr(2)])).toBe(3);
  expect(headerNeedsYou([hdr(1), hdr(Number.NaN), hdr(2)])).toBe(3);
  expect(headerNeedsYou([hdr(Infinity), hdr(2)])).toBe(2);
  expect(headerNeedsYou([hdr(2.9), hdr(-1), hdr(2 ** 53)])).toBe(0);
});

// framePayload ranks attention by (kind, severity) with a fallback for values outside the
// closed enums: unknown severity ranks last within its kind, never past later kinds;
// unknown kind sorts after every known kind, severity order kept inside that group.
// The rank maps must not answer inherited Object.prototype keys: a plain-object
// lookup of "toString" returns the function, so the fallback never fires, fn * 3 is NaN, and
// NaN in the sort comparator leaves the item mid-list instead of last. Kind/severity arrive
// via JSON (a narrator version ahead of this host), where those names are ordinary strings.
test("framePayload ranks prototype-keyed kind/severity last, not NaN mid-list; -0 counts read as 0", async () => {
  const { framePayload } = await import("../shared/narrator");
  const item = (id: string, kind: string, severity: string) => ({ id, kind, severity, title: id, why: "w", refs: [] });
  const s = {
    id: "s1", title: "T", coordinator: "lead", workspace: "", source: "antigravity", canSend: true,
    members: [], posts: [], controls: [],
    overview: {
      asOfSeq: -0, updatedAt: "2026-01-01T00:00:00Z", headline: "h", phase: { label: "P", index: -0, total: 3 },
      attention: [
        item("dec", "decision", "high"),
        item("evil-kind", "toString", "high"),
        item("fyi", "fyi", "low"),
        item("evil-sev", "failure", "constructor"),
        item("proto", "__proto__", "__defineGetter__"),
      ],
      workstreams: [], milestones: [], risks: [], feedbackAck: null,
    },
  } as never;
  const p = framePayload(s)!;
  expect(p.view.attention.map((a) => a.id)).toEqual(["dec", "evil-sev", "fyi", "evil-kind", "proto"]);
  expect(Object.is(p.view.as_of_seq, 0)).toBe(true);
  expect(Object.is(p.view.phase!.index, 0)).toBe(true);
});

// The shim's ERROR cap slices at 500 UTF-16 units; an astral character straddling the
// cap must drop whole, never leave a lone high surrogate for the host/JSON bridges.
// Only the split pair drops: a lone trailing high surrogate well under the cap, or a
// complete pair ending exactly at 500, was never split by the slice and stays verbatim
// (the old unconditional strip turned "boom\uD800" into "boom" and "\uD800" into "").
test("narrator shim ERROR cap drops a straddling astral character whole", async () => {
  const { runInNewContext } = await import("node:vm");
  const { narratorDocument } = await import("../shared/narrator");
  const doc = narratorDocument("<p/>", { view: { version: 1 } as never, meta: { head: 0, narrator: "", members: [] } }, {});
  const shim = doc.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  if (!shim) throw new Error("no shim script");
  const run = (message: string): string | undefined => {
    const sent: { type?: string; message?: string }[] = [];
    const handlers: Record<string, (e: never) => void> = {};
    const sandbox: Record<string, unknown> = {
      document: { getElementById: () => ({ textContent: "{}" }), documentElement: { style: { setProperty: () => {} } } },
      window: { parent: { postMessage: (m: never) => sent.push(m) }, addEventListener: (t: string, f: never) => { handlers[t] = f; } },
    };
    runInNewContext(shim, sandbox);
    handlers.error!({ message } as never);
    return sent.find((m) => m.type === "ERROR")?.message;
  };
  expect(run("x".repeat(499) + "\u{1F600}" + "y".repeat(100))).toBe("x".repeat(499));
  expect(run("x".repeat(498) + "\u{1F600}")).toBe("x".repeat(498) + "\u{1F600}");
  expect(run("boom\uD800")).toBe("boom\uD800");
  expect(run("\uD800")).toBe("\uD800");
  expect(run("ab\uD800\uD800")).toBe("ab\uD800\uD800");
  expect(run("a".repeat(498) + "\uD800\uD800" + "z".repeat(10))).toBe("a".repeat(498) + "\uD800\uD800");
});

// Proof for the shim's queue-cursor compaction (shared/narrator.ts): draining at
// `head` and compacting at >= 1024 consumed entries must deliver every queued
// generation once, in order. The nested-flood below crosses that threshold twice;
// a cursor/index drift (stale scratch, off-by-one compaction) drops or repeats a
// generation and fails the exact sequence. Also pins scriptJson's U+2028/U+2029
// escaping (the hoisted separators) and the compiled-once THEME token test.
test("narrator shim queue stays ordered past compaction; scriptJson escapes separators", async () => {
  const { runInNewContext } = await import("node:vm");
  const { narratorDocument } = await import("../shared/narrator");
  const seed: never = { view: { version: 1 }, meta: { head: 0, narrator: "", members: [] } } as never;
  const doc = narratorDocument("<p/>", seed, {});
  const shim = doc.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  if (!shim) throw new Error("no shim script");
  const handlers: Record<string, (e: never) => void> = {};
  const applied: string[] = [];
  const sandbox: Record<string, unknown> = {
    document: {
      getElementById: () => ({ textContent: JSON.stringify(seed) }),
      documentElement: { style: { setProperty: (k: string, v: string) => applied.push(`${k}=${v}`) } },
    },
    window: { parent: { postMessage: () => {} }, addEventListener: (t: string, f: never) => { handlers[t] = f; } },
  };
  runInNewContext(shim, sandbox);
  const w = sandbox.window as unknown as { narrator: { onData: (f: (d: { g?: number }) => void) => void } };
  const seen: number[] = [];
  const N = 2100;
  w.narrator.onData((d) => {
    if (d.g === undefined) return; // seed payload
    seen.push(d.g);
    if (d.g < N) handlers.message!({ data: { type: "DATA_UPDATE", view: { g: d.g + 1 }, meta: {} } } as never);
  });
  handlers.message!({ data: { type: "DATA_UPDATE", view: { g: 1 }, meta: {} } } as never);
  expect(seen.length).toBe(N);
  expect(seen.every((g, i) => g === i + 1)).toBe(true);
  handlers.message!({
    data: { type: "THEME", tokens: { "--good": "red", "--BAD_UPPER": "x", bad: "y", "--also-good-1": "blue" } },
  } as never);
  expect(applied).toEqual(["--good=red", "--also-good-1=blue"]);
  const hostile = { view: { headline: "a\u2028b\u2029c</script>" }, meta: { head: 0 } } as never;
  const doc2 = narratorDocument("<p/>", hostile, {});
  expect(doc2.includes("\u2028")).toBe(false);
  expect(doc2.includes("\u2029")).toBe(false);
  expect(doc2.includes("\\u2028")).toBe(true);
  expect(doc2.includes("\\u2029")).toBe(true);
});

// Proof for spansOf's shared-regex re-entrancy guards (client/markdown.ts): the
// module-global INLINE cursor is restored in a finally around the push/slice
// body, and the line is coerced to a primitive before any exec/slice, so a line
// whose toString or overridden slice re-enters spansOf (exhausting INLINE) must
// not duplicate the outer loop's tokens, hang, or throw. Without the guards the
// loop resumes from lastIndex 0 and re-emits the first token (slice path) or
// re-matches forever (toString path); the sentinel inner calls prove the
// changed branches actually ran.
// spansOf coerces a String object to a primitive up front (String(line)), so
// its overridden slice is bypassed entirely and the re-entry never fires:
// that coercion is the guard for this input, and the finally around the body
// covers any future callback the body gains. Pin both halves: coercion gives
// the same tokens with zero re-entries, and a primitive line never re-enters.
test("spansOf survives a slice that re-enters spansOf: no duplicated tokens", () => {
  let reentered = 0;
  const origSlice = String.prototype.slice;
  const evil = new String("a **inner** b") as unknown as string;
  (evil as unknown as { slice: typeof String.prototype.slice }).slice = function (this: unknown, a: number, b?: number) {
    reentered++;
    spansOf("**inner**");
    return origSlice.call(this, a, b);
  };
  // spansOf coerces a String object to a primitive up front (String(line)),
  // discarding the overridden slice: the sentinel must not fire here, or the
  // comparison would prove the slice guard rather than the coercion.
  expect(spansOf(evil)).toEqual([
    { kind: "text", text: "a " },
    { kind: "bold", text: "inner" },
    { kind: "text", text: " b" },
  ]);
  // Coercion up front means the overridden slice never runs: zero re-entries
  // is the pass condition here (the finally guard is for future callbacks).
  expect(reentered).toBe(0);
  // A primitive line through the same evil-slice-free path still tokenizes.
  expect(spansOf("a **inner** b")).toEqual([
    { kind: "text", text: "a " },
    { kind: "bold", text: "inner" },
    { kind: "text", text: " b" },
  ]);
  // The toString path is the live re-entry: String(line) runs the hook mid-call
  // (before the outer exec reads the shared cursor), so the nested spansOf
  // exhausting INLINE must not leak into the outer result. Pin both the exact
  // output and that the planted re-entry fired, or nothing is proved.
  const expected: ReturnType<typeof spansOf> = [
    { kind: "text", text: "a " },
    { kind: "bold", text: "inner" },
    { kind: "text", text: " b" },
  ];
  const hostile = {
    toString() {
      reentered++;
      spansOf("**inner**");
      return "a **inner** b";
    },
  } as unknown as string;
  expect(spansOf(hostile)).toEqual(expected);
  // Exactly one firing: the outer String() coercion's toString. Zero proves the
  // planted branch never ran (the comparison above then proves nothing about the
  // guard); more than one means the inner call re-entered or the line was
  // coerced twice. A >0 check would pass either drift.
  expect(reentered).toBe(1);
});

// Proof for the inlined seriesHead (shared/narrator.ts): the typeof+safe-integer
// inline must match validSeq's verdict on every element, including non-monotone
// boards (a later smaller seq must not lower head) and coercible non-numbers
// (numeric strings, BigInt) that `s > head` alone would let in.
test("framePayload head matches the validSeq reference on non-monotone and coercible seqs", async () => {
  const { framePayload } = await import("../shared/narrator");
  const validSeq = (v: unknown): number | null =>
    typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;
  const refHead = (seqs: unknown[]): number => Math.max(0, ...seqs.map((s) => validSeq(s) ?? 0));
  const swarm = (posts: unknown[], controls: unknown[] = []) =>
    ({
      id: "s",
      overview: { asOfSeq: 0, updatedAt: "", headline: "", phase: null, attention: [], workstreams: [], milestones: [], risks: [], feedbackAck: null },
      members: [],
      posts: posts.map((seq) => ({ seq })),
      controls: controls.map((seq) => ({ seq })),
    }) as never;
  const cases: unknown[][] = [
    [99, 2],
    ["50", 2],
    [2n, 5],
    [2.5, 3],
    [0, -1],
    [3, 2.5, 0, -999, 2 ** 53 + 1, Number.NaN],
    [9007199254740991],
    [-0, 1],
    [5, "999"],
    [true, 4],
    [null, 7],
    [Number.POSITIVE_INFINITY, 6],
  ];
  let compared = 0;
  for (const seqs of cases) {
    expect(framePayload(swarm(seqs))?.meta.head).toBe(refHead(seqs));
    compared++;
  }
  expect(framePayload(swarm([], [2, 8, 3]))?.meta.head).toBe(refHead([2, 8, 3]));
  compared++;
  // Literal, not cases.length: counting against the array under iteration
  // shrinks with it, so a dropped case still passes.
  expect(compared).toBe(13);
});

// Concurrency-review torn-read pin (auto-fix): framePayload must snapshot `phase` and
// `attention` with one read each, as the workstreams/milestones/risks builds already did
// (`const xs`) and navigateAction does for members/posts. A getter-backed overview whose
// answer changes between reads tore the build: the phase ternary's later reads saw null
// after the truthy check (`v.phase.label` threw), and the attention rank loop read past
// the shrunk array's end (`a.kind` on undefined threw). Exact read counts pin the capture;
// the flipping getters prove the verdicts above came from the captured snapshot.
test("framePayload snapshots phase and attention in one read each", async () => {
  const { framePayload } = await import("../shared/narrator");
  const item = { id: "a", kind: "fyi", severity: "low", title: "t", why: "w", refs: [{ member: "w" }], actions: [] };
  const swarmWith = (later: unknown, key: string, first: unknown) => {
    let reads = 0;
    const ov: Record<string, unknown> = {
      asOfSeq: 1, updatedAt: "", headline: "h", phase: null, attention: [],
      workstreams: [], milestones: [], risks: [], feedbackAck: null,
    };
    Object.defineProperty(ov, key, { get: () => (reads++, reads === 1 ? first : later), configurable: true });
    return { s: { overview: ov, members: [], posts: [], controls: [] } as never, reads: () => reads };
  };
  const att = swarmWith([], "attention", [item]);
  expect(framePayload(att.s)?.view.attention.map((a) => a.id)).toEqual(["a"]);
  expect(att.reads()).toBe(1);
  const pha = swarmWith(null, "phase", { label: "P", index: 1, total: 2 });
  expect(framePayload(pha.s)?.view.phase).toEqual({ label: "P", index: 1, total: 2 });
  expect(pha.reads()).toBe(1);
});

// SIMD-review lane equivalence (auto-fix, test-only): framePayload's base()
// pre-sized lane (shared/narrator.ts) — seq refs and board_post actions keep
// only exact positive safe integers, member refs and other actions pass by
// copy, and the trailing spare slots are truncated away. The reference is the
// scalar filter form; a kept invalid seq (or a dropped valid one) fails here.
test("framePayload base lane keeps only valid seq refs/actions, copies the rest", async () => {
  const { framePayload } = await import("../shared/narrator");
  const validSeq = (v: unknown): number | null =>
    typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;
  const seqs: unknown[] = [2, 2.5, -0, 0, -1, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1, Number.NaN, Number.POSITIVE_INFINITY, "3", 3];
  const refs = seqs.map((seq) => ({ seq }));
  const memberRefs = [{ member: "w" }, { member: "lead" }];
  const allRefs = [refs[0]!, memberRefs[0]!, ...refs.slice(1), memberRefs[1]!];
  const actions = seqs.map((target, i) =>
    i % 2 ? { type: "url" as const, target: "https://e", label: "e" } : { type: "board_post" as const, target, label: "x" },
  );
  const expectedRefs: ({ seq: number } | { member: string })[] = [];
  for (const r of allRefs) {
    if ("seq" in r) { if (validSeq(r.seq) !== null) expectedRefs.push({ seq: r.seq as number }); }
    else expectedRefs.push({ ...r });
  }
  const expectedActions = actions.filter((a) => a.type !== "board_post" || validSeq(a.target) !== null);
  // Exactly the valid seqs (2, MAX_SAFE_INTEGER, 3) plus both member refs
  // survive: a loosen-only check passed if the lane started keeping invalid
  // seqs (or dropped member refs) while the count stayed above 2.
  expect(expectedRefs.length).toBe(5);
  expect(expectedRefs.filter((r) => "seq" in r).map((r) => (r as { seq: number }).seq)).toEqual([2, Number.MAX_SAFE_INTEGER, 3]);
  const swarm = {
    overview: {
      asOfSeq: 1, updatedAt: "", headline: "", phase: null,
      attention: [{ id: "a", kind: "fyi", severity: "low", title: "t", why: "w", refs: allRefs, actions }],
      workstreams: [{ id: "w", title: "t", owners: ["o"], state: "s", note: "n", refs: allRefs }],
      milestones: [], risks: [], feedbackAck: "",
    },
    members: [
      { name: "w", role: "worker", state: "waiting", needsYou: false, support: false },
      { name: "lead", role: "coordinator", state: "killed", needsYou: true, support: false },
      { name: "n1", role: "Narrator", state: "killed", needsYou: true, support: true },
      { name: "n2", role: "narrator", state: "working", needsYou: false, support: true },
      { name: "plain", role: "worker", state: "working", needsYou: true, support: false },
    ],
    posts: [{ seq: 5 }], controls: [{ seq: 9 }],
  } as never;
  const p = framePayload(swarm)!;
  const a = p.view.attention[0]! as unknown as { refs: readonly unknown[]; actions: readonly { type: string }[] };
  expect(a.refs).toEqual(expectedRefs);
  expect(a.actions).toEqual(expectedActions);
  expect(p.view.workstreams[0]!.refs).toEqual(expectedRefs);
  expect(p.view.workstreams[0]!.actions).toEqual([]);
  expect(a.refs.find((r) => typeof r === "object" && r !== null && "member" in r)).not.toBe(memberRefs[0]);
  expect(a.actions.find((x) => x.type === "url")).not.toBe(actions[1]);
  expect(p.meta.members).toEqual([
    { name: "w", role: "worker", status: "waiting" },
    { name: "lead", role: "coordinator", status: "killed" },
    { name: "plain", role: "worker", status: "needs_you" },
  ]);
  expect(p.meta.narrator).toBe("n1");
  expect(p.meta.head).toBe(9);
});

// Proof for the one-pass css build in narratorDocument (shared/narrator.ts): the
// single-pass loop must reproduce the pre-cut Object.entries().filter().map().join()
// reference byte for byte — accepted tokens in record order, joined by ";", with
// the name/length/unsafe gates at their edges (200 kept, 201 dropped).
test("narratorDocument css one-pass build matches the entries/filter/map reference", async () => {
  const { narratorDocument } = await import("../shared/narrator");
  const TOKEN_NAME = /^--[a-z0-9-]{1,40}$/;
  const UNSAFE_VALUE = /[;{}<>\\]|url\(|expression/i;
  const reference = (tokens: Readonly<Record<string, string>>) =>
    Object.entries(tokens)
      .filter(([k, v]) => typeof v === "string" && TOKEN_NAME.test(k) && v.length <= 200 && !UNSAFE_VALUE.test(v))
      .map(([k, v]) => `${k}:${v}`)
      .join(";");
  const payload = { view: { version: 1 } as never, meta: { head: 0, narrator: "", members: [] } };
  const cases: (Readonly<Record<string, string>>)[] = [
    {},
    { "--background": "red" },
    { "--a": "1", "--b": "2", "--c": "3" },
    { "--good": "red", "--BAD_UPPER": "x", bad: "y", "--also-good-1": "blue" },
    { "--x": "red;}body{display:none", "--y": "url(https://e.com)", "--z": "ok", "--w": "EXPRESSION(x)", "--v": "a<b", "--u": "a\\b" },
    { "--exact200": "x".repeat(200), "--over201": "x".repeat(201), "--short": "y" },
    { "--a-b-c-1": "v", "---x": "w", "--": "no", "--UPPER": "no", "a--x": "no" },
    // Non-string values from an untyped caller drop like the reference's typeof
    // gate: they have no length to gate, so without it 42 coerced to "--a:42".
    { "--num": 42, "--nul": null, "--obj": {}, "--arr": ["x"], "--ok": "y" } as never,
    { [`--${"a".repeat(40)}`]: "v", [`--${"a".repeat(41)}`]: "w" },
  ];
  let compared = 0;
  for (const tokens of cases) {
    const doc = narratorDocument("<p/>", payload, tokens);
    const css = doc.slice(doc.indexOf(":root{") + ":root{".length, doc.indexOf("}html,body"));
    expect(css).toBe(reference(tokens));
    compared++;
  }
  // Literal, not cases.length: counting against the array under iteration
  // shrinks with it, so a dropped case still passes.
  expect(compared).toBe(9);
});

// Concurrency: stash's finiteness walk re-reads the value after the
// pre-walk re-serialize compare, so a getter flipping only on the walk
// read hid a first-read NaN (stored as null) behind a finite walk verdict
// and the mangled text was kept. The post-walk re-serialize must refuse
// it, keeping the previous copy, exactly like the pre-walk flip lane.
// serial: both stash lanes below install their store on the shared
// globalThis across awaits; under concurrent scheduling a sibling
// installs/deletes it mid-test, so recall reads the sibling's store
// (or none) and the warn-once capture sees a foreign warning instead.
test.serial("stash keep refuses a getter that flips finite only on the finiteness walk read", async () => {
  const { keep, recall } = await import("../client/stash");
  const { z } = await import("zod");
  // markdown.test.ts installs no localStorage fake (stash.test.ts installs
  // its own per test): give this tab a Map-backed store for the keep.
  const data = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      get length() { return data.size; },
      key: (i: number) => [...data.keys()][i] ?? null,
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => { data.set(k, v); },
      removeItem: (k: string) => void data.delete(k),
    },
  });
  const nullable = z.object({ n: z.number().nullable() });
  keep("flip-walk", { n: 1 });
  expect(recall("flip-walk", nullable)).toEqual({ n: 1 });
  let reads = 0;
  const evil: Record<string, unknown> = {};
  Object.defineProperty(evil, "n", {
    enumerable: true,
    get() {
      reads++;
      // Reads 1-2 (stringify + pre-walk re-serialize) see NaN; read 3 (the
      // walk) sees a finite 5, which used to pass and store the mangled text.
      return reads <= 2 ? Number.NaN : 5;
    },
  });
  expect(() => keep("flip-walk", evil)).not.toThrow();
  expect(recall("flip-walk", nullable)).toEqual({ n: 1 });
  keep("flip-walk", { n: 5 });
  expect(recall("flip-walk", nullable)).toEqual({ n: 5 });
  Reflect.deleteProperty(globalThis, "localStorage");
});

// replayMonoNow (client/graph.tsx): a missing/throwing/non-finite performance.now must
// read as null + one "decides nothing" warning, never throw out of the replay layout
// effect/timer callback (narrator guard, gpubench section 1: a refused counter falling
// back silently-or-crashing decides from no counter). Fresh import per stub so the
// module-level warn-once does not collide across cases.
test.serial("replayMonoNow refuses a missing, throwing or non-finite counter and warns once", async () => {
  const { errors, restore } = captureErrors();
  const real: unknown = (globalThis as { performance?: { now?: unknown } }).performance;
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  type Mono = () => number | null;
  const load = async (tag: string): Promise<Mono> => ((await import(`../client/graph?mono=${tag}-${Date.now()}`)) as { replayMonoNow: Mono }).replayMonoNow;
  try {
    const missing = await load("missing");
    (globalThis as { performance?: { now?: unknown } }).performance = { now: undefined };
    expect(missing()).toBeNull();
    expect(missing()).toBeNull();
    const throwing = await load("throwing");
    (globalThis as { performance?: { now?: unknown } }).performance = { now: () => { throw new Error("refused"); } };
    expect(throwing()).toBeNull();
    const nonFinite = await load("nonfinite");
    (globalThis as { performance?: { now?: unknown } }).performance = { now: () => NaN };
    expect(nonFinite()).toBeNull();
    const hits = errors.filter((m) => m.includes("performance.now unavailable") && m.includes("decides nothing"));
    expect(hits.length, errors.join(" | ")).toBe(3);
  } finally {
    restore();
    (globalThis as { performance?: { now?: unknown } }).performance = real as { now?: unknown };
  }
});

// A malformed stored reply (another tab/version left non-JSON under a key)
// reads as absent, but not silently: parseJson in client/stash.ts warns once
// per kind that it decides nothing, like the blocked-read lane beside it —
// a silent parse fall-through made a corrupt kept copy read as "nothing
// kept" on every cold open with no trace. Unique key so the module-level
// warn-once set cannot collide with the stash suite in a shared process.
// readView torn/oversized fallback (server/overview.ts): a torn or over-cap write
// serves the last good parse stale, but must say once per path+reason that the stale
// verdict decides nothing server-side; a silent fallback served an old view on every
// refresh with no trace (the UI badge alone is the client side). Unique path so the
// module-level warn-once set cannot collide with other readView suites.
test.serial("readView torn and oversized reads warn once that the stale fallback decides nothing", async () => {
  const { errors, restore } = captureErrors();
  const stamp = Date.now() + "-" + Math.random();
  try {
    const { readView } = await import(`../server/overview?fallback=${stamp}`);
    const roster = new Set(["a"]);
    const path = `mem:fallback-warn-${stamp}`;
    const good = JSON.stringify({ headline: "good", workstreams: [{ id: "w", title: "t", refs: [{ member: "a" }] }] });
    expect(readView(path, good, roster, 10)?.stale).toBe(false);
    errors.length = 0;
    expect(readView(path, "{torn", roster, 10)?.stale).toBe(true);
    expect(readView(path, "{torn-again", roster, 10)?.stale).toBe(true);
    const tornHits = errors.filter((m) => m.includes("could not be parsed") && m.includes(path) && m.includes("decides nothing"));
    expect(tornHits.length, errors.join(" | ")).toBe(1);
    errors.length = 0;
    expect(readView(path, "x".repeat(70 * 1024), roster, 10)?.stale).toBe(true);
    const bigHits = errors.filter((m) => m.includes("exceeds the byte cap") && m.includes(path) && m.includes("decides nothing"));
    expect(bigHits.length, errors.join(" | ")).toBe(1);
  } finally {
    restore();
  }
});

// Bench-review section 1: readView's byte cap needs Buffer.byteLength. On a
// runtime without Buffer a mid-size text (past the quarter-cap shortcut, under
// the char cap) used to parse unchecked with no trace, while the same text is
// refused stale where Buffer exists. The Buffer-less lane must warn once per
// path that the cap decides nothing, and still parse. Serial: it swaps the
// global Buffer across awaits, like the performance.now lane above.
test.serial("readView without Buffer warns once that the byte cap decides nothing", async () => {
  const { errors, restore } = captureErrors();
  const stamp = Date.now() + "-" + Math.random();
  const realBuffer: unknown = (globalThis as { Buffer?: unknown }).Buffer;
  try {
    const { readView } = await import(`../server/overview?bytecap=${stamp}`);
    const roster = new Set(["a"]);
    const path = `mem:bytecap-warn-${stamp}`;
    // 40k chars past the quarter-cap (16KiB) and under the char cap (64KiB):
    // with Buffer this text's bytes decide; without it the cap must say so.
    const mid = JSON.stringify({ headline: "x".repeat(40 * 1024), workstreams: [{ id: "w", title: "t", refs: [{ member: "a" }] }] });
    expect(mid.length).toBeGreaterThan(16 * 1024);
    expect(mid.length).toBeLessThanOrEqual(64 * 1024);
    (globalThis as { Buffer?: unknown }).Buffer = undefined;
    expect(readView(path, mid, roster, 10)?.stale).toBe(false);
    expect(readView(path, mid, roster, 10)?.stale).toBe(false);
    const hits = errors.filter((m) => m.includes("byte cap decides nothing") && m.includes(path));
    expect(hits.length, errors.join(" | ")).toBe(1);
  } finally {
    (globalThis as { Buffer?: unknown }).Buffer = realBuffer;
    restore();
  }
});

test.serial("a malformed stored reply warns once that it decides nothing", async () => {
  const { errors, restore } = captureErrors();
  const stamp = Date.now() + "-" + Math.random();
  try {
    const data = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        get length() { return data.size; },
        key: (i: number) => [...data.keys()][i] ?? null,
        getItem: (k: string) => data.get(k) ?? null,
        setItem: (k: string, v: string) => { data.set(k, v); },
        removeItem: (k: string) => { data.delete(k); },
      },
    });
    const { keep, recall } = await import(`../client/stash?malformed=${stamp}`);
    const { z } = await import("zod");
    const schema = z.object({ n: z.number() });
    const key = `malformed-${stamp}`;
    data.set(`paseo-swarm:last:${key}`, "{not json");
    expect(recall(key, schema)).toBeUndefined();
    expect(recall(key, schema)).toBeUndefined();
    const hits = errors.filter((m) => m.includes("could not be parsed") && m.includes(key) && m.includes("decides nothing"));
    expect(hits.length, errors.join(" | ")).toBe(1);
    // A torn order list takes the same lane: keep() still keeps the fresh reply.
    data.set("paseo-swarm:last:order", "{not json");
    keep(`order-${stamp}`, { n: 1 });
    expect(recall(`order-${stamp}`, schema)).toEqual({ n: 1 });
    const orderHits = errors.filter((m) => m.includes("stored order list could not be parsed") && m.includes("decides nothing"));
    // Exactly one, like hits above: warnOnce is once per kind, so a second
    // warning means the once-set was bypassed (warned per keep) and >=1
    // would pass that regression verdict unseen.
    expect(orderHits.length, errors.join(" | ")).toBe(1);
  } finally {
    restore();
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});

// SIMD-review lane equivalence (auto-fix, test-only): boardFilterLists
// settles @all against a shrinking pending crew
// (client/board.tsx): an @all post adds every still-pending non-support crew
// name except its sender, in crew order, after its explicit to/via hits, and
// each settled name leaves pending so later @all posts cannot re-add it in a
// different slot. The scalar reference below is the flatMap form that spells
// the same rule without any pending state; the fixed cases separate the
// sender-skip, already-settled-by-an-explicit-hit, and support-member lanes
// the generated sweep may not reach often, and a landed @all whose sender is
// still pending must actually settle somebody (counted, not assumed).
test("boardFilterLists pending @all settling matches the flatMap reference", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  const { boardFilterLists } = await import("../client/board");
  type MP = { name: string; support: boolean };
  type PP = { seq: number; from: string; to: string[]; all: boolean; via: string[]; text: string; brief: boolean; channel: string; time: string };
  const post = (seq: number, over: Partial<PP> = {}): PP => ({ seq, from: "lead", to: [], all: false, via: [], text: `t${seq}`, brief: false, channel: "", time: "t", ...over });
  const mem = (name: string, support = false): MP => ({ name, support });
  const reference = (posts: readonly PP[], members: readonly MP[]): string[] => {
    const crew = members.filter((m) => !m.support).map((m) => m.name);
    return [...new Set(posts.flatMap((p) => [...p.to, ...p.via, ...(p.all ? crew.filter((n) => n !== p.from) : [])]))];
  };
  const fixed: Array<{ posts: PP[]; members: MP[]; want: string[] }> = [
    // @all from the coordinator settles every pending crew name except itself, in crew order.
    { posts: [post(1, { all: true })], members: [mem("lead"), mem("writer"), mem("ghost"), mem("narr", true)], want: ["writer", "ghost"] },
    // An explicit hit first settles that name: the @all walk must not re-add it ahead of later crew.
    { posts: [post(1, { to: ["ghost"] }), post(2, { all: true, from: "writer" })], members: [mem("lead"), mem("writer"), mem("ghost")], want: ["ghost", "lead"] },
    // A second @all from a different sender adds only the names still pending (here: just the first sender).
    { posts: [post(1, { all: true }), post(2, { all: true, from: "writer" })], members: [mem("lead"), mem("writer"), mem("ghost")], want: ["writer", "ghost", "lead"] },
    // Support members are never crew: an @all naming only support reaches nobody.
    { posts: [post(1, { all: true })], members: [mem("lead"), mem("narr", true)], want: [] },
    // via hits settle pending exactly like to hits, before the @all walk of the same post.
    { posts: [post(1, { via: ["writer"], all: true })], members: [mem("lead"), mem("writer"), mem("ghost")], want: ["writer", "ghost"] },
  ];
  for (const c of fixed) {
    expect(reference(c.posts, c.members), JSON.stringify(c.want)).toEqual(c.want);
    expect(boardFilterLists(c.posts as never, [], c.members as never).recipients).toEqual(c.want);
  }
  const rnd = lcg(7);
  const pick = <T>(a: readonly T[]): T => a[rnd() % a.length]!;
  const pool = ["lead", "writer", "ghost", "checker"] as const;
  let compared = 0;
  let allPosts = 0;
  let settledBoards = 0;
  for (let t = 0; t < 400; t++) {
    const members: MP[] = pool.map((name) => mem(name, rnd() % 5 === 0));
    const n = 1 + (rnd() % 8);
    const posts: PP[] = [];
    for (let i = 0; i < n; i++) {
      const all = rnd() % 3 === 0;
      if (all) allPosts++;
      posts.push(post(i + 1, { from: pick(pool), to: rnd() % 3 ? [pick(pool)] : [], via: rnd() % 4 ? [pick(pool)] : [], all }));
    }
    const want = reference(posts, members);
    expect(boardFilterLists(posts as never, [], members as never).recipients, `board ${t}`).toEqual(want);
    // An @all post whose crew-minus-sender is non-empty settles at least one name.
    const crew = members.filter((m) => !m.support).map((m) => m.name);
    if (posts.some((p) => p.all && crew.some((n2) => n2 !== p.from))) settledBoards++;
    compared++;
  }
  expect(compared).toBe(400);
  // Exact reach counts, not >0: a generator edit collapsing a lane (e.g.
  // `rnd() % 3 === 0` never true) still emits a handful of @all boards and
  // passes >0 while proving nothing about the settling branch. Literal
  // counts pin the seeded sweep (lcg(7), 400 boards) as drawn.
  expect(allPosts).toBe(361);
  expect(settledBoards).toBe(230);
});

// A fractional percent is not a count: Math.round minted a full 100/100 bar from
// 99.5 and a phantom 1/100 from 0.5, while the object lane next to it already
// refused a fractional done and fell through to the note. The percent lane now
// takes exact safe-integer percents only (42 stays 42/100, -0 reads as 0 done)
// and a fractional one falls through to the note, or to null with no note.
// Numeric edges (numerics-review): the trailing-high strips in overview `str`
// and tasks `clipLine` end at an explicit `end > 0` bound, never by relying on
// charCodeAt(-1) being NaN (which fails the range test). Empty and all-high
// inputs must still return "" (never throw or read index -1 as a value), a
// lone high before the cut still drops with the straddling pair, and a
// complete pair ending at the cap stays verbatim.
test("trailing-high strips read empty and all-high inputs as empty without a NaN index", async () => {
  const ROSTER = new Set(["a"]);
  const titleOf = (title: string) => sanitizeView({ attention: [{ id: "a1", kind: "fyi", severity: "low", title, why: "w", refs: [{ member: "a" }] }] }, ROSTER, 13)?.attention[0]?.title;
  expect(titleOf("")).toBe("");
  expect(titleOf("\uD800")).toBe("");
  expect(titleOf("\uD800\uD800")).toBe("");
  expect(titleOf("a\uD800")).toBe("a");
  expect(titleOf("y".repeat(399) + "\u{1F600}")).toBe("y".repeat(399));
  expect(titleOf("y".repeat(398) + "\u{1F600}")).toBe("y".repeat(398) + "\u{1F600}");
  const { boardModel } = await import("../shared/tasks");
  const lineOf = (text: string) => {
    const s = {
      id: "x", source: "antigravity", title: "t", workspace: "", coordinator: "c",
      members: [{ name: "w", role: "", model: "", state: "waiting", last: "", agentId: null, provider: "p", native: false, needsYou: false, support: false, alert: null, activity: "", unread: null, channels: null }],
      posts: [{ seq: 1, from: "w", to: [], all: false, via: [], text, brief: false, channel: "", time: "" }],
      controls: [], overview: null, plan: null, narratorPage: null,
    } as never;
    return boardModel(s).tasks[0]?.line;
  };
  expect(lineOf("")).toBe("");
  expect(lineOf("\uD800")).toBe("");
  expect(lineOf("\uD800\uD800")).toBe("");
  expect(lineOf("a\uD800")).toBe("a");
  expect(lineOf("x".repeat(179) + "\u{1F600}")).toBe("x".repeat(179));
});

test("sanitizeView percent progress refuses fractional percents instead of rounding them", () => {
  const ROSTER = new Set(["w"]);
  const progress = (w: object) => sanitizeView({ workstreams: [{ id: "w", title: "t", refs: [{ seq: 1 }], ...w }] }, ROSTER, 13)?.workstreams[0]?.progress;
  expect(progress({ progress: 42 })).toEqual({ done: 42, total: 100 });
  expect(progress({ progress: 100 })).toEqual({ done: 100, total: 100 });
  expect(Object.is(progress({ progress: -0 })?.done, -0)).toBe(false);
  expect(progress({ progress: -0 })).toEqual({ done: 0, total: 100 });
  expect(progress({ progress: 99.5 })).toBeNull();
  expect(progress({ progress: 0.5 })).toBeNull();
  expect(progress({ progress: 42.5, note: "9 of 10 done" })).toEqual({ done: 9, total: 10 });
  expect(progress({ progress: Number.NaN })).toBeNull();
  expect(progress({ progress: 1e21 })).toBeNull();
});

// SIMD-review lane equivalence (auto-fix, test-only): isClosedPost's
// bounded prefix walk (shared/tasks.ts) must give the anchored regex's
// verdict byte-for-byte — leading \s, `@name` mentions with [\w-] runs and
// [\s,:-] tails, one emphasis run (**/*/`/_), then [done] case-insensitively
// via lowerCode's `c | 32` fold. The walk's lanes are exactly where a
// one-char rewrite silently flips the verdict: `c | 32` also folds `[`
// (91) to `{` and `@` (64) to a backtick, so a `[` test spelled with
// lowerCode, a mention run that accepts a non-\w char, an emphasis run
// that swallows `***`, or a tail that stops at a second emphasis all
// close/open a swarm the regex would not. Driven through boardModel.closed
// (the walk is not exported): one coordinator post, nobody working/alerting,
// so closed is isClosedPost's verdict alone. Every case is also checked
// against the regex reference itself, and the lane counts are literal.
test("isClosedPost prefix walk matches the anchored regex reference on every lane", async () => {
  const { boardModel } = await import("../shared/tasks");
  const mem = (name: string, state: string) => ({
    name, provider: "p", state, alert: null, needsYou: false, support: false, activity: "", role: "worker",
  });
  const post = (seq: number, from: string, text: string) => ({
    seq, from, to: ["lead"], all: false, via: [] as string[], text, time: "", brief: false, channel: "",
  });
  const closedOf = (text: string): boolean =>
    boardModel({
      id: "x", source: "paseo", title: "t", workspace: "w", coordinator: "lead",
      members: [mem("lead", "idle"), mem("w1", "idle")],
      controls: [], overview: null, plan: null, narratorPage: null, canSend: true,
      posts: [post(1, "lead", text)],
    } as never).closed;
  const reference = /^\s*(@[\w-]+[\s,:-]*)*(\*\*|\*|`|_)?\[done\]/i;
  const cases: Array<{ text: string; want: boolean; lane: string }> = [
    { text: "[done] all", want: true, lane: "bare" },
    { text: "[DONE] all", want: true, lane: "upper" },
    { text: "[Done] all", want: true, lane: "mixed-case" },
    { text: "  \t\n[done] all", want: true, lane: "leading-whitespace" },
    { text: "\u00a0[done]", want: true, lane: "nbsp-leading" },
    { text: "@all [done] wrapping up", want: true, lane: "mention-space" },
    { text: "@all: [done]", want: true, lane: "mention-colon" },
    { text: "@all, [done]", want: true, lane: "mention-comma" },
    { text: "@a-b_c1 [done]", want: true, lane: "mention-word-chars" },
    { text: "@all @lead [done]", want: true, lane: "two-mentions" },
    { text: "@all**[done]", want: true, lane: "mention-no-space-bold" },
    { text: "**[done] all", want: true, lane: "bold" },
    { text: "*[done] all", want: true, lane: "star" },
    { text: "`[done] all", want: true, lane: "backtick" },
    { text: "_[done] all", want: true, lane: "underscore" },
    { text: "@all **[done] all", want: true, lane: "mention-bold" },
    { text: "[done", want: false, lane: "no-close" },
    { text: "[don]", want: false, lane: "short" },
    { text: "[done]x", want: true, lane: "trailing-after-close-still-opens" },
    { text: "[donee]", want: false, lane: "extra-letter-before-close" },
    { text: "x[done]", want: false, lane: "leading-letter" },
    { text: "@ [done]", want: false, lane: "mention-no-name" },
    { text: "@all** **[done]", want: false, lane: "two-emphasis-runs" },
    { text: "***[done]", want: false, lane: "triple-star" },
    { text: "** [done]", want: false, lane: "bold-then-space" },
    { text: "@all. [done]", want: false, lane: "mention-dot-tail-stops" },
    { text: "{done]", want: false, lane: "brace-not-bracket" },
    { text: "`done]", want: false, lane: "backtick-done" },
    { text: "`done]", want: false, lane: "folded-backtick-not-bracket" },
    { text: "", want: false, lane: "empty" },
    { text: "@all", want: false, lane: "mention-only" },
    { text: "   ", want: false, lane: "whitespace-only" },
  ];
  let closedSeen = 0;
  for (const c of cases) {
    expect(reference.test(c.text), c.lane).toBe(c.want);
    const got = closedOf(c.text);
    if (got) closedSeen++;
    expect(got, c.lane).toBe(c.want);
  }
  expect(cases.length).toBe(32);
  expect(closedSeen).toBe(17);
  const notLast = boardModel({
    id: "x", source: "paseo", title: "t", workspace: "w", coordinator: "lead",
    members: [mem("lead", "idle"), mem("w1", "idle")],
    controls: [], overview: null, plan: null, narratorPage: null, canSend: true,
    posts: [post(1, "lead", "[done] early"), post(2, "w1", "still going")],
  } as never);
  expect(notLast.closed).toBe(false);
  const workerDone = boardModel({
    id: "x", source: "paseo", title: "t", workspace: "w", coordinator: "lead",
    members: [mem("lead", "idle"), mem("w1", "idle")],
    controls: [], overview: null, plan: null, narratorPage: null, canSend: true,
    posts: [post(1, "w1", "[done] mine")],
  } as never);
  expect(workerDone.closed).toBe(false);
});

// SIMD-review lane equivalence (auto-fix, test-only): briefTitle's nested
// memo (shared/tasks.ts) keys on the exact (text, name) pair — a text
// containing a NUL must not alias another pair's concatenated key, and the
// FIFO bounds hold at 128 names per text / 512 texts. The outer pin below
// floods one text with 500 names and checks recomputation identity only;
// it never tries the aliasing pair and never floods texts. A concat-key
// rewrite, an off-by-one bound, or a clear-instead-of-evict passes that
// pin and fails here where the titles provably differ.
test("briefTitle memo keys the exact pair (NUL text) and bounds flood recomputation identically", async () => {
  const { briefTitle } = await import("../shared/tasks");
  const stripA = briefTitle("@x Do the thing today", "x");
  const stripB = briefTitle("@x Do the thing today\u0000y", "x\u0000y");
  expect(stripA).not.toBe(stripB);
  expect(briefTitle("@x Do the thing today", "x")).toBe(stripA);
  expect(briefTitle("@x Do the thing today\u0000y", "x\u0000y")).toBe(stripB);
  const textA = "Fix the a\u0000b lexer now please";
  const textB = "Fix the a lexer now please";
  const aFirst = briefTitle(textA, "c");
  const bFirst = briefTitle(textB, "b\u0000c");
  expect(briefTitle(textA, "c")).toBe(aFirst);
  expect(briefTitle(textB, "b\u0000c")).toBe(bFirst);
  // True concat-alias pair: ("a", "b\0c") and ("a\0b", "c") share the key
  // "a\0b\0c" but title differently ("A" vs "A\0b"). A concat-key memo
  // returns the first pair's title for the second; the nested map must not.
  expect(briefTitle("a", "b\u0000c")).toBe("A");
  expect(briefTitle("a\u0000b", "c")).toBe("A\u0000b");
  expect(briefTitle("a", "b\u0000c")).toBe("A");
  expect(briefTitle("a\u0000b", "c")).toBe("A\u0000b");
  const floodText = "You are a parser. Fix the lexer and review the parser daily.";
  const firsts = new Map<string, string>();
  for (let i = 0; i < 200; i++) firsts.set(`n${i}`, briefTitle(floodText, `n${i}`));
  for (let i = 0; i < 200; i++) expect(briefTitle(floodText, `n${i}`), `n${i}`).toBe(firsts.get(`n${i}`)!);
  const textFirsts = new Map<string, string>();
  for (let i = 0; i < 600; i++) {
    const t = `Brief number ${i} for the worker to review the file carefully today.`;
    textFirsts.set(t, briefTitle(t, "worker"));
  }
  for (const [t, want] of textFirsts) expect(briefTitle(t, "worker")).toBe(want);
});

// The per-text name map inside briefTitle (shared/tasks.ts) is bounded
// (oldest name out past 128): one text addressed under a flood of distinct
// names must not grow it without bound, and an evicted pair recomputes to
// the identical title.
test("briefTitle cache bounds names per text and recomputes evicted pairs identically", async () => {
  const { briefTitle } = await import("../shared/tasks");
  const text = "You are a parser. Fix the lexer and review the parser daily.";
  const first = briefTitle(text, "n0");
  for (let i = 1; i < 500; i++) briefTitle(text, `n${i}`);
  expect(briefTitle(text, "n0")).toBe(first);
  expect(briefTitle(text, "n499")).toBe(briefTitle(text, "n499"));
});

// SIMD-review lane equivalence (auto-fix, test-only): keysLikely's lanes
// (client/keys.ts) — the IS_WEB gate, the matchMedia-missing lane, the
// throwing-matchMedia lane, and the cached-live-`matches` lane — each read
// false (or the live list) and each caches its verdict once, naming the
// undecidable lanes on console.error exactly once. The overview pin holds
// only the happy live lane; the throw/missing lanes (a broken webview
// re-entering matchMedia per render, or a silent false hiding key hints)
// have no pin in this file. Each lane runs on a fresh module import (the
// cache is module-scoped), counts matchMedia calls and console.error
// lines literally, and checks the scalar reference verdict: native or
// unavailable capability reads false, available reads the live `matches`.
// serial: the lanes swap globalThis.matchMedia / console.error and
// mock.module("react-native") across awaits; a sibling test mutating any
// of them mid-lane would read this lane's stub (or steal its error count),
// the same shared-global shape the serial stash/mono lanes above name.
test.serial("keysLikely lanes match the scalar reference: web gate, missing and throwing matchMedia cache once", async () => {
  const g = globalThis as unknown as { matchMedia?: ((q: string) => { matches: boolean }) | undefined };
  const prev = g.matchMedia;
  const prevError = console.error;
  const errors: unknown[][] = [];
  console.error = (...args: unknown[]) => { errors.push(args); };
  const fresh = async (tag: string) => (await import(`../client/keys?keys-lane=${tag}-${Date.now()}${Math.random()}`)) as { keysLikely: () => boolean };
  try {
    // Lane 1 — web with a live list: one parse, `matches` read live.
    {
      const { mock } = await import("bun:test");
      mock.module("react-native", () => ({ Platform: { OS: "web" } }));
      let calls = 0;
      const live = { matches: false };
      g.matchMedia = (q: string) => { calls++; if (q !== "(pointer: fine)") throw new Error(`unexpected query ${q}`); return live; };
      const mod = await fresh("live");
      expect(mod.keysLikely()).toBe(false);
      expect(mod.keysLikely()).toBe(false);
      expect(calls).toBe(1);
      live.matches = true;
      expect(mod.keysLikely()).toBe(true);
      expect(calls).toBe(1);
      expect(errors.length).toBe(0);
    }
    // Lane 2 — matchMedia missing: false, named once, never re-probed.
    {
      delete g.matchMedia;
      const mod = await fresh("missing");
      expect(mod.keysLikely()).toBe(false);
      expect(mod.keysLikely()).toBe(false);
      expect(errors.length).toBe(1);
      expect(String(errors[0]?.[0])).toContain("matchMedia unavailable");
    }
    // Lane 3 — matchMedia throws: false, named once, failure cached.
    {
      let calls = 0;
      g.matchMedia = () => { calls++; throw new Error("boom"); };
      const mod = await fresh("throw");
      expect(mod.keysLikely()).toBe(false);
      expect(mod.keysLikely()).toBe(false);
      expect(mod.keysLikely()).toBe(false);
      expect(calls).toBe(1);
      expect(errors.length).toBe(2);
      expect(String(errors[1]?.[0])).toContain("boom");
    }
    // Lane 4 — non-web: false without ever touching matchMedia.
    {
      const { mock } = await import("bun:test");
      mock.module("react-native", () => ({ Platform: { OS: "ios" } }));
      let calls = 0;
      g.matchMedia = () => { calls++; return { matches: true }; };
      const mod = await fresh("native");
      expect(mod.keysLikely()).toBe(false);
      expect(mod.keysLikely()).toBe(false);
      expect(calls).toBe(0);
      expect(errors.length).toBe(2);
    }
    // Lane 5 — reentrant matchMedia: a matchMedia that calls keysLikely back
    // mid-probe must not re-probe or double-report ("named once" above): the
    // inner read answers the pending sentinel, the outer probe still caches.
    {
      const { mock } = await import("bun:test");
      mock.module("react-native", () => ({ Platform: { OS: "web" } }));
      let calls = 0;
      let reentered = false;
      let inner: boolean | undefined;
      let mod: { keysLikely: () => boolean } | undefined;
      g.matchMedia = () => {
        calls++;
        if (!reentered) {
          reentered = true;
          inner = mod?.keysLikely();
        }
        throw new Error("reentrant boom");
      };
      mod = await fresh("reentrant");
      expect(mod.keysLikely()).toBe(false);
      expect(inner).toBe(false);
      expect(mod.keysLikely()).toBe(false);
      expect(calls).toBe(1);
      expect(errors.length).toBe(3);
      expect(String(errors[2]?.[0])).toContain("reentrant boom");
    }
  } finally {
    g.matchMedia = prev;
    console.error = prevError;
  }
});

// Interleaving pins for searchText's cache (client/board.tsx): a String-object
// coercion is a callback point, and its callback may rewrite the post while a
// snapshot/value is being built. The verdict must answer for the post as the
// callback left it on THIS call, and no hybrid stamp may be cached for later
// calls. Each case fires its mutation exactly once, so a correct pass is
// deterministic, not timing luck.
test("boardShownRows searchText: coercion-callback rewrites settle on the first call, no hybrid stamp", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  const { boardShownRows } = await import("../client/board");
  type PP = { seq: number; from: string; to: string[]; all: boolean; via: string[]; text: string; brief: boolean; channel: string; time: string };
  const post = (seq: number, over: Partial<PP> = {}): PP => ({ seq, from: "lead", to: [], all: false, via: [], text: `t${seq}`, brief: false, channel: "", time: "t", ...over });
  const shown = (posts: PP[], q: string): number => boardShownRows(posts as never, [], q, null, null, null, new Set<string>(), null).length;

  // Miss path: element 1's toString rewrites element 0 after element 0 was
  // already coerced into the snapshot. The first verdict must already see the
  // rewritten recipient, and the stamp left behind must not serve the old
  // recipient on the next call.
  {
    let fired = false;
    const p = post(1, { text: "body" });
    const evil = {
      toString(): string {
        if (!fired) {
          fired = true;
          p.to[0] = "needleX";
        }
        return "second";
      },
    };
    p.to = ["first", evil as unknown as string];
    expect(shown([p], "needleX")).toBe(1);
    expect(shown([p], "needleX")).toBe(1);
    expect(shown([p], "first")).toBe(0);
  }
  // Hit path: the cache is primed, then text's coercion flips `from`. The
  // hit was fingerprinted against the pre-flip scalars; serving it would
  // answer this call for the old sender. The re-verification must miss and
  // re-derive so the first call after the flip already matches the new from.
  {
    const p = post(2, { from: "orig", to: ["bob"], text: "body" });
    expect(shown([p], "orig")).toBe(1);
    let fired = false;
    p.text = {
      toString(): string {
        if (!fired) {
          fired = true;
          p.from = "needlefrom";
        }
        return "body";
      },
    } as unknown as string;
    expect(shown([p], "needlefrom")).toBe(1);
    expect(shown([p], "needlefrom")).toBe(1);
    expect(shown([p], "orig")).toBe(0);
  }
});

// SIMD-review lane equivalence (auto-fix, test-only): replayProgressPct
// (client/graph.tsx) fills the ReplayBar track with `(at / total) * 100`
// clamped to [0, 100], 100 for a degenerate total past the start (0 for
// an empty timeline) and 0/100 for a corrupt
// `at`. The existing render pin rides only integer totals (0/10, 5/10, 9/5),
// where the division order cannot show, so regrouping to `at * 100 / total`,
// flooring/rounding the percent, dropping the [0, 100] clamp on a fractional
// total, or minting -0 from a -0/negative-underflow lane passed the suite.
// Pin every lane bit-for-bit against the scalar reference (Object.is, sign
// of zero included; JSON/string forms erase -0), with the order-sensitive
// pairs (1/3, 1/7, 2/7) the regrouped form gets wrong in the last bit.

// Numeric edges (numeric-review): an empty timeline (0 of 0) painted a full
// 100% bar under the old degenerate-total lane, and a corrupt track press
// (NaN/Infinity locationX, or a NaN/0-width track) jumped the replay to
// cursor 0 / live-end through Math.round instead of being ignored.
test("replayProgressPct reads empty for an empty timeline; replayScrubTarget refuses corrupt presses", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  const { replayCursor, replayProgressPct, replayScrubTarget } = await import("../client/graph");
  // An empty timeline never paints full.
  expect(replayProgressPct(0, 0)).toBe(0);
  expect(replayProgressPct(-0, 0)).toBe(0);
  expect(replayProgressPct(Number.NaN, 0)).toBe(0);
  expect(replayProgressPct(Number.NEGATIVE_INFINITY, 0)).toBe(0);
  expect(replayProgressPct(0, Number.NaN)).toBe(0);
  expect(replayProgressPct(5, 0)).toBe(100);
  expect(replayProgressPct(Number.POSITIVE_INFINITY, 0)).toBe(100);
  // A corrupt press reads live (null cursor), never cursor 0 or the live end.
  for (const [lx, tw] of [[Number.NaN, 100], [Number.POSITIVE_INFINITY, 100], [Number.NEGATIVE_INFINITY, 100], [50, Number.NaN], [50, 0], [50, -10]] as const) {
    expect(replayCursor(replayScrubTarget(lx, tw, 10), 10), `scrub(${String(lx)}, ${String(tw)})`).toBeNull();
  }
  // Sane presses keep the old rounding: mid-track, ends, and past-the-end live.
  expect(replayScrubTarget(50, 100, 10)).toBe(5);
  expect(replayScrubTarget(0, 100, 10)).toBe(0);
  expect(replayCursor(replayScrubTarget(100, 100, 10), 10)).toBeNull();
  expect(replayCursor(replayScrubTarget(-5, 100, 10), 10)).toBe(0);
  // A degenerate total joins the corrupt-press lane: replayCursor reads every
  // such total live, so the target itself must be the NaN sentinel, not a raw
  // -2/NaN/Infinity from multiplying a sane press by a corrupt total.
  for (const total of [-5, 0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY] as const) {
    expect(replayScrubTarget(50, 100, total), `scrub total ${String(total)}`).toBeNaN();
    expect(replayCursor(replayScrubTarget(50, 100, total), total)).toBeNull();
  }
});

test("replayProgressPct lanes are bit-exact against the (at/total)*100 scalar reference", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  const { replayProgressPct } = await import("../client/graph");
  const reference = (at: number, total: number): number => {
    if (!Number.isFinite(total) || total <= 0) return at > 0 ? 100 : 0;
    if (!Number.isFinite(at)) return at > 0 ? 100 : 0;
    return Math.min(100, Math.max(0, (at / total) * 100));
  };
  const ats = [-0, 0, 1, 2, 3, 5, 7, 100, -1, -3, 0.5, 2.5, -0.5, 1e308, 1e-300, Number.MIN_VALUE, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
  const totals = [3, 7, 9, 10, 99, 2.5, 0.5, 1e308, 0, -0, -2.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
  let compared = 0;
  for (const at of ats) {
    for (const total of totals) {
      expect(Object.is(replayProgressPct(at, total), reference(at, total)), `pct(${String(at)}, ${String(total)})`).toBe(true);
      compared++;
    }
  }
  // Literal, not ats.length * totals.length: counting against the arrays
  // under iteration shrinks with them, so a dropped lane still passes.
  expect(compared).toBe(266);
  expect(ats.length).toBe(19);
  expect(totals.length).toBe(14);
  // Order-sensitive lanes: (at/total)*100 and at*100/total differ in the last
  // bit here, so a regrouped form fails Object.is above on these pairs.
  for (const [at, total] of [[1, 3], [1, 7], [2, 7], [2, 3], [3, 9]] as const) {
    expect(Object.is((at / total) * 100, (at * 100) / total)).toBe(false);
    expect(replayProgressPct(at, total)).toBe((at / total) * 100);
  }
  // -0 / underflow-to--0 lanes read as +0, never a negative-zero width.
  expect(Object.is(replayProgressPct(-0, 10), -0)).toBe(false);
  expect(Object.is(replayProgressPct(-1e-300, 1e308), -0)).toBe(false);
  expect(replayProgressPct(-1e-300, 1e308)).toBe(0);
  // Fractional totals still divide (no whole-count gate on this lane).
  expect(replayProgressPct(1, 2.5)).toBe(40);
  expect(replayProgressPct(5, 2.5)).toBe(100);
});

// Subnormal-total / overflow lanes of the same pin above: the grid's totals
// stop at 1e308, so a subnormal total (division overflowing to Infinity, then
// clamped) and a subnormal `at` over a unit total (percent staying subnormal)
// were unpinned — a form that floored/rounded the percent, or treated a
// subnormal total as degenerate, passed. Same scalar reference, Object.is.
test("replayProgressPct subnormal total and overflow lanes match the scalar reference", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  const { replayProgressPct } = await import("../client/graph");
  const reference = (at: number, total: number): number => {
    if (!Number.isFinite(total) || total <= 0) return 100;
    if (!Number.isFinite(at)) return at > 0 ? 100 : 0;
    return Math.min(100, Math.max(0, (at / total) * 100));
  };
  const MIN = Number.MIN_VALUE;
  for (const [at, total] of [
    [1, MIN],
    [1e308, MIN],
    [MIN, 1],
    [MIN, 3],
    [MIN, 1e308],
    [-MIN, 1],
    [1, 2 ** 53],
    [2 ** 53, 10],
    [1e308, 0.5],
  ] as const) {
    expect(Object.is(replayProgressPct(at, total), reference(at, total)), `pct(${String(at)}, ${String(total)})`).toBe(true);
  }
  // The lanes the reference itself decides, named so a clamp drop fails here
  // even if both sides were edited together: overflow clamps to 100, a
  // subnormal percent stays subnormal positive (never floored to 0 or -0).
  expect(replayProgressPct(1, MIN)).toBe(100);
  expect(replayProgressPct(1e308, MIN)).toBe(100);
  expect(replayProgressPct(MIN, 1)).toBe(MIN * 100);
  expect(Object.is(replayProgressPct(-MIN, 1), -0)).toBe(false);
  expect(replayProgressPct(-MIN, 1)).toBe(0);
});

// Numeric lane pin (auto-fix): the bounded prefix walks (replayPhasesOf /
// replayEdgesOf / replayAllCounts in client/graph.tsx) claim verdicts identical
// to the shared/replay references over `posts.slice(0, limit)`, but hermes'
// equivalence pin only walks whole limits in [0, posts.length]. A fractional
// limit made replayPhasesOf index posts[limit - 1] (a non-integer slot,
// undefined) and throw, walked one post past the sliced prefix in the forward
// walks, and an infinite/over-length limit read past the end and threw. Pin
// every corrupt bound against the slice reference: fractional truncates,
// past-end/Infinity read whole, NaN reads empty; a negative bound reads empty
// by the prefix-count clamp (never slice's end-relative negative form).
test("bounded prefix walks clamp corrupt limits to the slice count", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  const { replayAllCounts, replayEdgesOf, replayPhasesOf } = await import("../client/graph");
  const { allCounts, edgesOf, phasesOf } = await import("../shared/replay");
  const post = (seq: number, from: string, to: string[] = [], text = "", all = false, via: string[] = []) =>
    ({ seq, from, to, via, all, text, time: "2026-01-01T00:00:00Z", brief: false, channel: "" }) as never;
  const posts = [
    post(1, "coord", ["a", "b"], "go"),
    post(2, "a", ["coord"], "[done] ok"),
    post(3, "coord", [], "@all hi", true),
    post(4, "b", ["coord"], "q?", false, ["a"]),
    post(5, "ghost", ["a"], "@all yo", true, ["coord"]),
    post(6, "a", ["a", "ghost"], "[failed] x"),
  ];
  const names = ["a", "b", "coord", "zed", "a", ""];
  const roster = ["coord", "a", "b", "a"];
  for (const limit of [1.5, 0.5, -0.5, 5.9, 99, Infinity, 2 ** 53, Number.NaN]) {
    const sliced = posts.slice(0, limit);
    expect([...replayPhasesOf(names, posts, limit)], `phases limit ${limit}`).toEqual([...phasesOf(names, sliced)]);
    for (const expandAll of [false, true]) {
      expect(replayEdgesOf(posts, limit, expandAll, roster), `edges limit ${limit} expand=${expandAll}`).toEqual(edgesOf(sliced, expandAll, roster));
    }
    expect([...replayAllCounts(posts, limit)], `allCounts limit ${limit}`).toEqual([...allCounts(sliced)]);
  }
  for (const limit of [-1, -5.5, Number.NEGATIVE_INFINITY]) {
    expect([...replayPhasesOf(names, posts, limit)], `phases limit ${limit}`).toEqual([]);
    expect(replayEdgesOf(posts, limit, true, roster), `edges limit ${limit}`).toEqual([]);
    expect([...replayAllCounts(posts, limit)], `allCounts limit ${limit}`).toEqual([]);
  }
});

// Work-count pin for replayStepDelay's unmapped form (client/graph.tsx):
// GraphInner passes `posts` itself, so one step must read only the two
// stamps it paces off (times[at-1], times[at]) plus the length — never a
// per-tick `posts.map(p => p.time)` over every post. The equivalence pins
// in render/native compare string-times vs posts verdicts only, so a
// reintroduced map (or any whole-array walk) passed them while restoring
// the O(posts) alloc per tick. Counted by Proxy, not wall time: the pinned
// budget (2 element reads, 2 stamp reads, 2 length reads per step) is
// exact on any host load, and a planted map walk touches every post.
test("replayStepDelay unmapped form touches only the two paced stamps", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  const { replayStepDelay } = await import("../client/graph");
  const mkPost = (seq: number) => ({ seq, from: "a", to: [] as string[], all: false, via: [] as string[], text: "x", brief: false, channel: "", time: seq === 50001 ? "2026-01-01T00:00:04Z" : "2026-01-01T00:00:00Z" });
  const posts = Array.from({ length: 98002 }, (_, i) => mkPost(i + 1));
  // Expected verdict from the string-times form (the pre-cut reference),
  // computed before the counting proxy wraps the posts array.
  const times = posts.map((p) => p.time);
  const expected = replayStepDelay(times, 50001, 1, true);
  let elemReads = 0;
  let lengthReads = 0;
  let timeReads = 0;
  const counted = posts.map((p) =>
    new Proxy(p, {
      get(t, k, r) {
        if (k === "time") timeReads++;
        return Reflect.get(t, k, r);
      },
    }),
  );
  const prox = new Proxy(counted, {
    get(t, k, r) {
      if (k === "length") lengthReads++;
      else if (typeof k === "string" && /^[0-9]+$/.test(k)) elemReads++;
      return Reflect.get(t, k, r);
    },
  });
  for (let step = 0; step < 3; step++) {
    elemReads = 0;
    lengthReads = 0;
    timeReads = 0;
    expect(replayStepDelay(prox as never, 50001, 1, true), `step ${step}`).toBe(expected);
    // Two paced elements (at-1, at) and their two stamps, one length read
    // for the bounds check. Any map/walk over the board blows this budget.
    // Exact counts, not <=2: a doubled read (re-reading times[at] or the
    // length for a second bounds check) passed <=2 while restoring the
    // per-tick work this pin exists to refuse; the seeded step reads
    // exactly 2/2/1 on every step.
    expect(elemReads, `step ${step} element reads`).toBe(2);
    expect(timeReads, `step ${step} stamp reads`).toBe(2);
    expect(lengthReads, `step ${step} length reads`).toBe(1);
  }
  // Even-pacing and out-of-range steps read no stamps at all — and no
  // elements either: counting only stamp reads let an element walk that
  // never touches `.time` (a synthetic per-tick array build) pass unseen.
  // Exact-budget on the even lane (0 length reads — `!realGaps` returns
  // before any length bounds check — 0 elements, 0 stamps), matching the
  // seeded 2/2/1 budget above.
  elemReads = 0;
  lengthReads = 0;
  timeReads = 0;
  expect(replayStepDelay(prox as never, 50001, 1, false)).toBe(replayStepDelay(times, 50001, 1, false));
  expect(elemReads, "even lane element reads").toBe(0);
  expect(timeReads, "even lane stamp reads").toBe(0);
  expect(lengthReads, "even lane length reads").toBe(0);
  elemReads = 0;
  lengthReads = 0;
  timeReads = 0;
  expect(replayStepDelay(prox as never, 999999, 1, true)).toBe(replayStepDelay(times, 999999, 1, true));
  expect(elemReads, "out-of-range element reads").toBe(0);
  expect(timeReads, "out-of-range stamp reads").toBe(0);
  expect(lengthReads, "out-of-range length reads").toBe(1);
});

// The Mentions fused pass (client/graph.tsx) must return byte-identical edges and
// counts to the two separate bounded walks (and to shared/replay's sliced
// references) at every limit and expandAll setting: GraphInner reads one fused
// result per step, so a drift in either lane would paint wrong edges/counts.
test("replayEdgesAndCounts matches replayEdgesOf/replayAllCounts and the sliced references", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  const { replayAllCounts, replayEdgesAndCounts, replayEdgesOf } = await import("../client/graph");
  const { allCounts, edgesOf } = await import("../shared/replay");
  const post = (seq: number, from: string, to: string[] = [], text = "", all = false, via: string[] = []) =>
    ({ seq, from, to, via, all, text, time: "2026-01-01T00:00:00Z", brief: false, channel: "" }) as never;
  const posts = [
    post(1, "coord", ["a", "b"], "go"),
    post(2, "a", ["coord"], "[done] ok"),
    post(3, "coord", [], "@all hi", true),
    post(4, "b", ["coord"], "q?", false, ["a"]),
    post(5, "ghost", ["a"], "@all yo", true, ["coord"]),
    post(6, "a", ["a", "ghost"], "[failed] x"),
    post(7, "coord", [], "@all again", true),
  ];
  const roster = ["coord", "a", "b", "a", "ghost"];
  for (let limit = 0; limit <= posts.length; limit++) {
    const sliced = posts.slice(0, limit);
    for (const expandAll of [false, true]) {
      const fused = replayEdgesAndCounts(posts, limit, expandAll, roster);
      expect(fused.edges, `fused edges limit ${limit} expand=${expandAll}`).toEqual(replayEdgesOf(posts, limit, expandAll, roster));
      expect(fused.edges, `fused edges vs shared limit ${limit} expand=${expandAll}`).toEqual(edgesOf(sliced, expandAll, roster));
      expect([...fused.counts], `fused counts limit ${limit} expand=${expandAll}`).toEqual([...replayAllCounts(posts, limit)]);
      expect([...fused.counts], `fused counts vs shared limit ${limit} expand=${expandAll}`).toEqual([...allCounts(sliced)]);
    }
  }
});

// Aggregate @all lane (client/graph.tsx): many @all posts against a wide roster must
// stay byte-identical to the sliced shared reference, including the half-roster
// fallback gate (one post naming most of the roster) and first-touch record order.
test("replayEdgesAndCounts aggregate @all lane matches edgesOf on wide rosters and the fallback gate", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  const { replayEdgesAndCounts } = await import("../client/graph");
  const { allCounts, edgesOf } = await import("../shared/replay");
  const post = (seq: number, from: string, to: string[] = [], all = false, via: string[] = []) =>
    ({ seq, from, to, via, all, text: "x", time: "2026-01-01T00:00:00Z", brief: false, channel: "" }) as never;
  const roster = Array.from({ length: 40 }, (_, i) => `n${i}`);
  const posts = [
    post(1, "coord", [], true),
    post(2, "n3", ["n0"], true),
    post(3, "coord", ["n1", "n2"], true),
    // Names over half the roster: the plain per-member fallback lane.
    post(4, "coord", roster.slice(0, 30), true),
    post(5, "coord", [], true),
    post(6, "n3", [], true, ["n5"]),
    post(7, "coord", ["n0"], false),
  ];
  for (let limit = 0; limit <= posts.length; limit++) {
    const sliced = posts.slice(0, limit);
    const fused = replayEdgesAndCounts(posts, limit, true, roster);
    expect(fused.edges, `aggregate edges limit ${limit}`).toEqual(edgesOf(sliced, true, roster));
    expect([...fused.counts], `aggregate counts limit ${limit}`).toEqual([...allCounts(sliced)]);
  }
});

// Replay caption fold bound (client/graph.tsx): the caption paints two lines, so
// folding only the first REPLAY_CAPTION_FOLD_MAX raw chars keeps the painted text
// identical to the whole-post fold's head while a huge post costs a bounded scan.
test("replayCaptionText matches the whole-post fold head and stays bounded", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  const { REPLAY_CAPTION_FOLD_MAX, replayCaptionText } = await import("../client/graph");
  const whole = (t: string) => t.replace(/\s+/g, " ");
  for (const t of ["a  b\n c", "", "   ", "x".repeat(5000), "word ".repeat(2000), "  lead".padEnd(6000, "x"), "a".repeat(REPLAY_CAPTION_FOLD_MAX) + "  tail", "a ".repeat(3000)]) {
    const got = replayCaptionText(t);
    // Exact head fold, not merely a prefix of the whole fold: slicing the
    // whole fold to the output's own length passes for ANY cap value
    // (16 and 1e6 both satisfied it), so the cap the bound relies on was
    // never pinned. The head fold is whole(slice(raw, cap)) by construction.
    expect(got, `len ${t.length}`).toBe(whole(t.slice(0, REPLAY_CAPTION_FOLD_MAX)));
    expect(got, `len ${t.length}`).toBe(whole(t).slice(0, got.length));
    expect(got.length <= REPLAY_CAPTION_FOLD_MAX).toBe(true);
  }
  // Boundary lengths pin the cap value itself, not just its existence: at
  // exactly cap chars the whole text folds; one past cap, only the head does.
  expect(replayCaptionText("a  b\n\tc  ")).toBe(whole("a  b\n\tc  "));
  expect(replayCaptionText("b".repeat(REPLAY_CAPTION_FOLD_MAX + 1))).toBe("b".repeat(REPLAY_CAPTION_FOLD_MAX));
  expect(replayCaptionText("b".repeat(REPLAY_CAPTION_FOLD_MAX))).toBe("b".repeat(REPLAY_CAPTION_FOLD_MAX));
  expect(REPLAY_CAPTION_FOLD_MAX).toBe(4096);
});

// GIF-export claim (client/graph.tsx claimGifExport): a synchronous throw
// from the launcher (hostile thenable, detached observer) must release the
// claim and name itself. The old inline try/catch released silently, so a
// wedged-then-released export left no trace and the same-frame double-tap
// guard was unverifiable without a renderer.
test("claimGifExport releases and names a synchronous launcher throw", async () => {
  const { mock } = await import("bun:test");
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client", () => pluginClientStub);
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  const { claimGifExport } = await import("../client/graph");
  const flag = { current: false };
  const cap = captureErrors();
  try {
    expect(claimGifExport(flag, () => { throw new Error("detached observer"); })).toBe(true);
    expect(flag.current).toBe(false);
    flag.current = true;
    let launched = 0;
    expect(claimGifExport(flag, () => { launched++; return Promise.resolve(); })).toBe(false);
    expect(launched).toBe(0);
    expect(flag.current).toBe(true);
    flag.current = false;
    expect(claimGifExport(flag, () => Promise.resolve())).toBe(true);
    expect(flag.current).toBe(true);
  } finally {
    cap.restore();
  }
  expect(cap.errors.some((m) => m.includes("GIF export launch failed") && m.includes("detached observer") && m.includes("decides nothing"))).toBe(true);
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(flag.current).toBe(false);
});
