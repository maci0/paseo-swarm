// agy's narrator Overview: <swarm dir>/view.json, else <brain>/<narratorConv>/swarm_view/view.json.
// The file is untrusted model output, so every field is checked here the way agy's own pane
// re-validates it: unknown enums coerced, strings and lists clamped, bad actions dropped, refs to
// posts past the board head or to non-members dropped, and items left with no citation removed.
import type { Overview, ViewAction, ViewRef } from "../shared/swarm";
import { isRecord } from "./native";

/** agy ignores a larger view.json. */
export const VIEW_MAX_BYTES = 64 * 1024;
const TEXT_MAX = 400;
const LIST_MAX = 30;
const ID = /^[a-z0-9-]{1,40}$/;

const KINDS = ["decision", "failure", "review", "stuck", "quota", "error", "fyi"] as const;
const SEVERITIES = ["high", "med", "low"] as const;
const STATES = ["queued", "active", "blocked", "review", "done", "failed"] as const;
/** agy's ranking: decision > failure > review > stuck > quota/error > fyi. */
const RANK: Record<(typeof KINDS)[number], number> = { decision: 0, failure: 1, review: 2, stuck: 3, quota: 4, error: 4, fyi: 5 };

const str = (v: unknown, max = TEXT_MAX) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const list = (v: unknown) => (Array.isArray(v) ? v.slice(0, LIST_MAX) : []);
function oneOf<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.find((a) => a === v) ?? fallback;
}

function httpsUrl(v: unknown): URL | null {
  if (typeof v !== "string") return null;
  try {
    const url = new URL(v);
    return url.protocol === "https:" ? url : null;
  } catch {
    return null; // not a URL; the action is dropped
  }
}

export function sanitizeView(raw: unknown, roster: ReadonlySet<string>, head: number): Overview | null {
  if (!isRecord(raw) || Array.isArray(raw)) return null;
  const refsOf = (v: unknown): ViewRef[] =>
    list(v).flatMap((r): ViewRef[] => {
      if (!isRecord(r)) return [];
      if (typeof r.seq === "number" && Number.isInteger(r.seq) && r.seq > 0 && r.seq <= head) return [{ seq: r.seq }];
      if (typeof r.member === "string" && roster.has(r.member)) return [{ member: r.member }];
      return [];
    });
  const actionsOf = (v: unknown): ViewAction[] =>
    list(v).flatMap((a): ViewAction[] => {
      if (!isRecord(a)) return [];
      const label = str(a.label, 60);
      if (a.type === "open_conv" && typeof a.target === "string" && roster.has(a.target)) {
        return [{ type: "open_conv", target: a.target, label: label || `Open ${a.target}` }];
      }
      if (a.type === "board_post" && typeof a.target === "number" && Number.isInteger(a.target) && a.target > 0 && a.target <= head) {
        return [{ type: "board_post", target: a.target, label: label || `#${a.target}` }];
      }
      const url = a.type === "url" ? httpsUrl(a.target) : null;
      if (url) return [{ type: "url", target: url.href, label: label || url.host }];
      return []; // "file" targets need agy's allow-list; Paseo has no file opener for them.
    });
  const cited = <T extends { refs: ViewRef[] }>(items: T[]) => items.filter((i) => i.refs.length > 0);
  const idOf = (v: unknown, i: number, prefix: string) => (typeof v === "string" && ID.test(v) ? v : `${prefix}-${i}`);

  const attention = cited(
    list(raw.attention).flatMap((a, i) =>
      isRecord(a)
        ? [
            {
              id: idOf(a.id, i, "att"),
              kind: oneOf(a.kind, KINDS, "fyi"),
              severity: oneOf(a.severity, SEVERITIES, "low"),
              title: str(a.title),
              why: str(a.why),
              refs: refsOf(a.refs),
              actions: actionsOf(a.actions),
            },
          ]
        : [],
    ),
  ).sort((a, b) => RANK[a.kind] - RANK[b.kind]);
  const workstreams = cited(
    list(raw.workstreams).flatMap((w, i) =>
      isRecord(w)
        ? [
            {
              id: idOf(w.id, i, "ws"),
              title: str(w.title),
              owners: list(w.owners).filter((o): o is string => typeof o === "string" && roster.has(o)),
              state: oneOf(w.state, STATES, "active"),
              note: str(w.note),
              refs: refsOf(w.refs),
            },
          ]
        : [],
    ),
  );
  const notes = (v: unknown, prefix: string) =>
    cited(list(v).flatMap((n, i) => (isRecord(n) ? [{ id: idOf(n.id, i, prefix), text: str(n.text), refs: refsOf(n.refs) }] : [])));
  const goal = isRecord(raw.goal) && str(raw.goal.title) ? { title: str(raw.goal.title, 80), line: str(raw.goal.line, 120) } : null;
  const phase =
    isRecord(raw.phase) && str(raw.phase.label)
      ? { label: str(raw.phase.label, 40), index: Number(raw.phase.index) || 0, total: Number(raw.phase.total) || 0 }
      : null;
  const known = new Set(workstreams.map((w) => w.id));
  const threads = list(raw.threads).flatMap((t, i) =>
    isRecord(t) && str(t.title)
      ? [
          {
            id: idOf(t.id, i, "t"),
            title: str(t.title, 80),
            goal: str(t.goal),
            now: str(t.now),
            workstreams: list(t.workstreams).filter((w): w is string => typeof w === "string" && known.has(w)),
          },
        ]
      : [],
  );
  return {
    asOfSeq: typeof raw.as_of_seq === "number" ? raw.as_of_seq : 0,
    updatedAt: str(raw.updated_at, 40),
    headline: str(raw.headline),
    goal,
    runningSummary: str(raw.running_summary),
    phase,
    attention,
    workstreams,
    threads,
    milestones: notes(raw.milestones, "m"),
    risks: notes(raw.risks, "r"),
    feedbackAck: isRecord(raw.feedback_ack) ? str(raw.feedback_ack.text) : "",
    stale: false,
  };
}

const lastGood = new Map<string, Overview>();

/**
 * Parses `text` (the file at `path`, or null when absent). Keeps the last good parse per path
 * for a torn or oversized file, marked stale; a deleted file is forgotten.
 */
export function readView(path: string, text: string | null, roster: ReadonlySet<string>, head: number): Overview | null {
  if (text === null) {
    lastGood.delete(path);
    return null;
  }
  let parsed: Overview | null = null;
  if (Buffer.byteLength(text) <= VIEW_MAX_BYTES) {
    try {
      parsed = sanitizeView(JSON.parse(text), roster, head);
    } catch {
      parsed = null; // half-written; fall back to the last good parse below
    }
  }
  if (parsed) {
    lastGood.set(path, parsed);
    return parsed;
  }
  const prev = lastGood.get(path);
  return prev ? { ...prev, stale: true } : null;
}
