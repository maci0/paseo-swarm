// The viewer's read cursor per swarm, kept in a JSON file so the Board's "New" divider survives a
// daemon or plugin restart. The file is ours but still read as untrusted: anything that is not
// a swarm id mapped to a non-negative integer is dropped.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** $XDG_STATE_HOME/paseo-swarm, defaulting to ~/.local/state/paseo-swarm. */
export function stateDir(): string {
  return join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "paseo-swarm");
}

export function defaultSeenPath(): string {
  return join(stateDir(), "seen.json");
}

function load(path: string): Map<string, number> {
  if (!existsSync(path)) return new Map();
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return new Map();
    return new Map(Object.entries(raw).filter((e): e is [string, number] => Number.isInteger(e[1]) && e[1] >= 0));
  } catch {
    return new Map(); // unreadable or torn: start over rather than fail every swarm open
  }
}

export interface SeenStore {
  /** Moves the cursor to `seq` (never back) and returns where it was; null on a first view. */
  mark(id: string, seq: number): number | null;
}

export function seenStore(path = defaultSeenPath()): SeenStore {
  const seen = load(path);
  return {
    mark(id, seq) {
      const previous = seen.get(id) ?? null;
      const next = Math.max(previous ?? 0, seq);
      if (next === previous) return previous;
      seen.set(id, next);
      // Persist best-effort: an unwritable state dir (or a path that is a directory) must not
      // fail the viewer's RPC, the same way load() starts over on a torn file. The in-memory
      // cursor still moved, so only the restart survival is lost.
      try {
        mkdirSync(dirname(path), { recursive: true });
        // Write then rename, so a crash mid-write leaves the old file whole.
        writeFileSync(`${path}.tmp`, JSON.stringify(Object.fromEntries(seen)));
        renameSync(`${path}.tmp`, path);
      } catch {
        // Keep serving from memory; the next mark retries the write.
      }
      return previous;
    },
  };
}
