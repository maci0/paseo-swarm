// Which JRPG character plays which swarm member. Pure so both the UI and tests use it.

export const CHARACTERS = [
  "mage", "rogue", "healer", "engineer", "ranger", "automaton",
  "ninja", "knight", "alchemist", "bard", "monk", "scholar", "slime",
  "duelist", "pirate", "druid", "chef", "tamer",
] as const;
export type Character = (typeof CHARACTERS)[number] | "commander";

/** Name keywords that pick a fitting class, checked in this order, before falling back to a stable hash. */
const BY_ROLE: readonly [RegExp, Character][] = [
  [/verif|review|audit|check|guard|lint/i, "knight"],
  [/explor|search|scan|find|fetch|research|scout|harvest/i, "ranger"],
  [/test|bench|perf|profil/i, "alchemist"],
  [/doc|write|readme|scribe|summar|narrat/i, "scholar"],
  [/build|engine|codegen|compile|infra|fix/i, "engineer"],
  [/monitor|watch|ci\b|deploy|ops/i, "automaton"],
  [/crack|stub|unblock|hack|exploit/i, "rogue"],
  [/design|ui|ux|art|render/i, "bard"],
  [/plan|architect|spec/i, "mage"],
];

/**
 * Union of every BY_ROLE pattern, verbatim: one scan rejects the common name
 * (provider-shaped ids carry no keyword), where the loop below ran up to nine
 * regexes per cache miss to reach the same "no role" verdict. A hit changes
 * nothing — the loop still decides the class, in the same order.
 */
const ANY_ROLE = /verif|review|audit|check|guard|lint|explor|search|scan|find|fetch|research|scout|harvest|test|bench|perf|profil|doc|write|readme|scribe|summar|narrat|build|engine|codegen|compile|infra|fix|monitor|watch|ci\b|deploy|ops|crack|stub|unblock|hack|exploit|design|ui|ux|art|render|plan|architect|spec/i;

/** Visit each code point in `s`: a valid surrogate pair as one value, any other UTF-16 unit as itself. */
export function forEachCodePoint(s: string, visit: (cp: number) => void): void {
  // Inlined walk (no per-code-point tuple allocation, `s.length` hoisted):
  // same code points, same order as the tuple-returning helper and the
  // Array.from reference pinned in tests/replay.test.ts. ASCII fast lane:
  // cp < 0x80 can never be a high surrogate, so the pair-join is
  // unreachable there; only a high surrogate joins with a following low surrogate.
  const len = s.length;
  for (let i = 0; i < len; ) {
    let cp = s.charCodeAt(i);
    if (cp >= 0x80 && cp >= 0xd800 && cp < 0xdc00 && i + 1 < len) {
      const nextUnit = s.charCodeAt(i + 1);
      if (nextUnit >= 0xdc00 && nextUnit < 0xe000) {
        cp = 0x10000 + (cp - 0xd800) * 0x400 + (nextUnit - 0xdc00);
        i++;
      }
    }
    visit(cp);
    i++;
  }
}

function hash(s: string): number {
  // FNV-1a over code points. Math.imul keeps the low 32 bits exact: the plain
  // `(h ^ cp) * 16777619 >>> 0` first rounds the product to a double (the XOR
  // result is up to 2^32, the prime ~2^24, so the product needs up to 56 bits —
  // well past the 53-bit mantissa), and `>>> 0` then truncates the *rounded*
  // value, dealing a different class than the exact reference
  // (tests/art.test.ts pins the imul form; e.g. "beta" was mage-side under the
  // float product and is a different character under imul).
  // Same inlined walk as forEachCodePoint: no tuple allocation per code point
  // on the hash lane. No speed-up figure is claimed for this form: none was
  // recorded beside an interleaved base in this repo (no A/A noise floor, no
  // alternating rounds); the exact FNV-1a sequence is pinned against the
  // Array.from code-point reference in tests/replay.test.ts.
  let h = 2166136261;
  // Inlined walk (no per-code-point tuple allocation, `s.length` hoisted):
  // same FNV-1a sequence as before, pinned against the code-point
  // reference in tests/replay.test.ts (astral/lone-surrogate lanes).
  const len = s.length;
  for (let i = 0; i < len; ) {
    let cp = s.charCodeAt(i);
    if (cp >= 0x80 && cp >= 0xd800 && cp < 0xdc00 && i + 1 < len) {
      const nextUnit = s.charCodeAt(i + 1);
      if (nextUnit >= 0xdc00 && nextUnit < 0xe000) {
        cp = 0x10000 + (cp - 0xd800) * 0x400 + (nextUnit - 0xdc00);
        i++;
      }
    }
    h = Math.imul(h ^ cp, 16777619) >>> 0;
    i++;
  }
  return h;
}

// name -> class when coordinator does not match. Pure in name alone, so memoize by name:
// per-render loops (characterSheets, every Character row) otherwise rerun the nine role
// regexes and the hash for the same recurring member names on every frame. Coordinator is
// NOT in the key: only the `name === coordinator` commander case depends on it, handled
// before the lookup. Bounded at 1024 names by evicting the oldest entries (Map insertion
// order): clearing the whole cache when full would force every hot name through the
// regexes and hash again in the same frame, though the recomputed class is identical.
const characterCache = new Map<string, Character>();

export function characterFor(name: string, coordinator: string): Character {
  if (name === coordinator) return "commander";
  const hit = characterCache.get(name);
  if (hit !== undefined) return hit;
  let result: Character = "slime";
  const nChars = CHARACTERS.length;
  if (ANY_ROLE.test(name)) for (const [re, c] of BY_ROLE) if (re.test(name)) { result = c; break; }
  if (result === "slime") result = CHARACTERS[hash(name) % nChars] ?? "slime";
  // Evict just enough of the oldest (insertion order) to hold the cap, so a
  // full cache keeps its hot names instead of dropping all of them at once.
  if (characterCache.size >= 1024) {
    const drop = characterCache.size - 1023;
    let n = 0;
    for (const key of characterCache.keys()) {
      if (n++ >= drop) break;
      characterCache.delete(key);
    }
  }
  characterCache.set(name, result);
  return result;
}

/** Rows of every character sheet. */
export const ROW = { idle: 0, working: 1, done: 2 } as const;

/** Cells of bubbles.png, left to right. */
export const BUBBLE = { alert: 0, question: 1, typing: 2, sleep: 3, ok: 4, fail: 5 } as const;
