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

/** Visit each code point in `s`: a valid surrogate pair as one value, any other UTF-16 unit as itself. */
export function forEachCodePoint(s: string, visit: (cp: number) => void): void {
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
  // FNV-1a over code points. Math.imul keeps the low 32 bits exact; a plain product rounds past 2^53.
  let h = 2166136261;
  forEachCodePoint(s, (cp) => {
    h = Math.imul(h ^ cp, 16777619) >>> 0;
  });
  return h;
}

// Name to class for everyone but the coordinator. At most 1024 names, oldest out first.
const characterCache = new Map<string, Character>();

export function characterFor(name: string, coordinator: string): Character {
  if (name === coordinator) return "commander";
  const hit = characterCache.get(name);
  if (hit !== undefined) return hit;
  const result = BY_ROLE.find(([re]) => re.test(name))?.[1] ?? CHARACTERS[hash(name) % CHARACTERS.length]!;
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
