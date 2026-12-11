// The viewer's read cursor per swarm, kept in a JSON file so the Board's "New" divider survives a
// daemon or plugin restart. The file is ours but still read as untrusted: anything that is not
// a swarm id mapped to a non-negative integer is dropped.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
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
  // Per-instance temp name: two stores on one path (re-registered plugin, second
  // subscriber) must not write/rename the same `${path}.tmp` over each other.
  const tmpPath = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  return {
    mark(id, seq) {
      // Same invariant load() enforces on read, applied on write: a non-integer or
      // negative seq (NaN poisons Math.max forever and serializes as null) or an
      // empty id must not enter the map, or it persists as a junk cursor.
      if (!id || !Number.isInteger(seq) || seq < 0) return seen.get(id) ?? null;
      // Merge on-disk state first: another SeenStore instance may have advanced
      // (or created) cursors since this one loaded. Without this merge, a stale
      // instance overwrites the file with its old map and loses those cursors.
      // mark() is fully synchronous, so no interleaving within one process; this
      // closes the sequential lost-update between instances and across restarts.
      for (const [k, v] of load(path)) {
        const cur = seen.get(k);
        if (cur === undefined || v > cur) seen.set(k, v);
      }
      const previous = seen.get(id) ?? null;
      const next = Math.max(previous ?? 0, seq);
      if (next === previous) return previous;
      seen.set(id, next);
      // Persist best-effort: an unwritable state dir (or a path that is a directory) must not
      // fail the viewer's RPC, the same way load() starts over on a torn file. The in-memory
      // cursor still moved, so only the restart survival is lost.
      // A failed write/rename removes the temp file so retries cannot accumulate orphans.
      try {
        mkdirSync(dirname(path), { recursive: true });
        // Write, fsync, then rename (the scripts/embed-art.ts pattern): a crash
        // mid-write leaves the old file whole, and fsync before the rename keeps a
        // power loss from renaming in a torn/empty file over the last good cursor.
        writeFileSync(tmpPath, JSON.stringify(Object.fromEntries(seen)));
        const fd = openSync(tmpPath, "r");
        try {
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        renameSync(tmpPath, path);
      } catch {
        try {
          unlinkSync(tmpPath);
        } catch {
          // temp never created or already renamed
        }
        // Keep serving from memory; the next mark retries the write.
      }
      return previous;
    },
  };
}
