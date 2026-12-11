// Which JRPG character plays which swarm member. Pure so both the UI and tests use it.

export const CHARACTERS = [
  "mage", "rogue", "healer", "engineer", "ranger", "automaton",
  "ninja", "knight", "alchemist", "bard", "monk", "scholar", "slime",
  "duelist", "pirate", "druid", "chef", "tamer",
] as const;
export type Character = (typeof CHARACTERS)[number] | "commander";

/** Name keywords that pick a fitting class before falling back to a stable hash. */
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

function hash(s: string): number {
  let h = 2166136261;
  // codePointAt, not charCodeAt: for..of yields whole code points, so an astral character must
  // contribute one value, not its two UTF-16 surrogates. The old unit-based mix made "bot😀"
  // and "bot\uD83D" collide by construction, handing distinct members the same class.
  for (const ch of s) h = Math.imul(h ^ (ch.codePointAt(0) ?? 0), 16777619) >>> 0;
  return h;
}

export function characterFor(name: string, coordinator: string): Character {
  if (name === coordinator) return "commander";
  for (const [re, c] of BY_ROLE) if (re.test(name)) return c;
  return CHARACTERS[hash(name) % CHARACTERS.length] ?? "slime";
}

/** Rows of every character sheet. */
export const ROW = { idle: 0, working: 1, done: 2 } as const;

/** Cells of bubbles.png, left to right. */
export const BUBBLE = { alert: 0, question: 1, typing: 2, sleep: 3, ok: 4, fail: 5 } as const;
