import { ScrollView } from "@getpaseo/plugin/client/ui";
import { type ReactNode, memo, useCallback, useMemo, useState } from "react";
import { Linking, Pressable, Text, View } from "react-native";
import { boardHead, seriesHead } from "../shared/narrator";
import { DONE } from "../shared/replay";
import type { Member, Overview as NarratorView, Post, Swarm, ViewAction, ViewRef } from "../shared/swarm";
import type { BoardModel, Task, TaskState, Thread } from "../shared/tasks";
import { Character } from "./art";
import { type Art, Chip, type Colors, Tag, fmtTime } from "./bits";
import { NarratorPage } from "./narrator";

type Attention = NarratorView["attention"][number];

const OWNER_H = 22;
const TEAM_H = 36;
const LEAD_H = 56;
/** Board milestones shown when no narrator writes an Overview. */
const BOARD_MILESTONES = 8;
/** Longer task lists open folded, as agy's do. */
const TASKS_OPEN_MAX = 8;
/** Rows revealed per "Show more" step once the section is open. */
const TASKS_PAGE = 8;
/** Thread cards mounted per reveal step: plan threads are uncapped upstream, so threads page like tasks instead of mounting every card at once. */
const THREADS_PAGE = 8;
/** Narrator attention/milestone/risk cards mounted per reveal step. Those lists are uncapped
 * by the overview schema (only member/party lists carry .max), so a narrator page listing
 * hundreds mounted every card — each with Refs/Actions subtrees — in one render; they page
 * like threads instead. The section count still shows the full length. */
const VIEW_PAGE = 8;
/** Team chips and Alert cards mounted per reveal step. `members` is uncapped by the swarm
 * schema and upstream files cap only bytes (1 MiB members.json/board), so a roster of
 * thousands mounted every chip/card — each a Pressable+Character subtree — in one render;
 * they page like threads instead. Counts still show full lengths; short lists unchanged. */
const MEMBERS_PAGE = 8;
const EMPTY_POSTS: Post[] = [];

/** Taps from the Overview into the rest of the swarm screen. */
interface OverviewLinks {
  readonly onRef: (seq: number) => void;
  readonly onMember: (name: string) => void;
  readonly onOpenConv: (name: string) => void;
  /** Shows a file a view action links to (already on the server's allow-list). */
  readonly onFile: (path: string) => void;
  /** Opens the composer to the coordinator, prefilled as feedback on a narrator item when `id` is given; null when the swarm cannot be messaged. */
  readonly onFeedback: ((id?: string) => void) | null;
}

const openUrlWarned = new Set<string>();
/** Opens what a view action (or the narrator page) points at. A board_post target goes through exactSeq like every other seq here: a fractional/unsafe target (narrator JSON) would open no post or the wrong one, so it must be an exact safe seq and a 0 target opens nothing. */
export function runAction(a: ViewAction, links: OverviewLinks) {
  if (a.type === "open_conv") links.onOpenConv(a.target);
  else if (a.type === "board_post") { const seq = exactSeq(a.target); if (seq > 0) links.onRef(seq); }
  else if (a.type === "file") links.onFile(a.target);
  // openURL rejects on no-handler/cancelled and can also throw synchronously
  // before returning any promise (React Native's _validateURL invariant /
  // nullthrows on a missing native module): the void discards the promise, so
  // a rejection becomes an unhandled rejection (crash/log spam on some
  // runtimes), and a sync throw never reaches .catch at all — it escaped
  // runAction into the tap handler, killing the page over a link that simply
  // had no handler. Catch both lanes into the one warn-once print that it
  // decides nothing — silent swallowing made a refused open indistinguishable
  // from a missing handler regression — never let a tap kill the page.
  else {
    const refused = () => {
      if (!openUrlWarned.has(a.target)) {
        if (openUrlWarned.size >= 128) openUrlWarned.clear();
        openUrlWarned.add(a.target);
        console.error(`overview: openURL refused ${a.target}; link not opened (decides nothing)`);
      }
    };
    try {
      void Linking.openURL(a.target).catch(refused);
    } catch {
      refused();
    }
  }
}

function Section({ colors, title, count, children }: { colors: Colors; title: string; count?: number; children: ReactNode }) {
  return (
    <View style={{ marginTop: 20 }}>
      <Text accessibilityRole="header" style={{ color: colors.foregroundMuted, fontWeight: "700", fontSize: 12, marginBottom: 8 }}>
        {title.toUpperCase()}
        {count !== undefined ? ` ${count}` : ""}
      </Text>
      {children}
    </View>
  );
}

function linksHandlersEqual(a: OverviewLinks, b: OverviewLinks): boolean {
  // onFeedback identity too, not presence: a fresh closure over another
  // screen/target is a retargeted handler, and presence alone passed it.
  return a.onMember === b.onMember && a.onRef === b.onRef && a.onOpenConv === b.onOpenConv && a.onFile === b.onFile && a.onFeedback === b.onFeedback;
}

/**
 * Team's memo lanes: exactly the Summary slices Team reads — `members`/`coordinator`
 * (leadAndCrew + chips) and `model.closed`. Every other Swarm/BoardModel field is unread
 * there, so a fresh whole-object identity per reply (boardModel rebuilds its maps; the
 * wire re-parses members) misses the default shallow compare on every update while Team
 * re-renders the coordinator card and the whole crew chip row. Identity on each slice,
 * the same lanes overviewPropsEqual pins.
 */
export function teamPropsEqual(
  prev: { colors: Colors; art: Art; members: Swarm["members"]; coordinator: string; closed: boolean; who: string | null; setWho: (name: string | null) => void },
  next: { colors: Colors; art: Art; members: Swarm["members"]; coordinator: string; closed: boolean; who: string | null; setWho: (name: string | null) => void },
): boolean {
  return prev.colors === next.colors && prev.art === next.art && prev.members === next.members && prev.coordinator === next.coordinator && prev.closed === next.closed && prev.who === next.who && prev.setWho === next.setWho;
}

/** Alerts' memo lanes: the one slice Alerts reads (`members`, for its filter) plus the handlers its rows fire. */
export function alertsPropsEqual(
  prev: { colors: Colors; art: Art; members: Swarm["members"]; coordinator: string; links: OverviewLinks },
  next: { colors: Colors; art: Art; members: Swarm["members"]; coordinator: string; links: OverviewLinks },
): boolean {
  return prev.colors === next.colors && prev.art === next.art && prev.members === next.members && prev.coordinator === next.coordinator && linksHandlersEqual(prev.links, next.links);
}

/** PageStatus's memo lanes: `overview` (asOf/updatedAt), `head`, and the narrator member identity it names state from. */
export function pageStatusPropsEqual(
  prev: { colors: Colors; overview: Swarm["overview"]; head: number; narrator: Member | undefined },
  next: { colors: Colors; overview: Swarm["overview"]; head: number; narrator: Member | undefined },
): boolean {
  return prev.colors === next.colors && prev.overview === next.overview && prev.head === next.head && prev.narrator === next.narrator;
}

/** Header's memo lanes: `overview`, the model's `goal`/`closed` slices, and `head` — every field Header reads, nothing it does not. */
export function headerPropsEqual(
  prev: { colors: Colors; overview: Swarm["overview"]; goal: BoardModel["goal"]; closed: boolean; plan: Swarm["plan"]; head: number },
  next: { colors: Colors; overview: Swarm["overview"]; goal: BoardModel["goal"]; closed: boolean; plan: Swarm["plan"]; head: number },
): boolean {
  return prev.colors === next.colors && prev.overview === next.overview && prev.goal === next.goal && prev.closed === next.closed && prev.plan === next.plan && prev.head === next.head;
}

/**
 * Tasks' memo lanes: `tasks`/`done`/`total` (the header figures, already all-tasks
 * units) and `byName` identity (owner chips read through it). `shown` is fresh per
 * update (orderByUrgency), so identity here misses exactly when the task set moved.
 */
export function tasksPropsEqual(
  prev: { colors: Colors; art: Art; coordinator: string; byName: ReadonlyMap<string, Member>; tasks: readonly Task[]; done: number; total: number; links: OverviewLinks },
  next: { colors: Colors; art: Art; coordinator: string; byName: ReadonlyMap<string, Member>; tasks: readonly Task[]; done: number; total: number; links: OverviewLinks },
): boolean {
  return prev.colors === next.colors && prev.art === next.art && prev.coordinator === next.coordinator && prev.byName === next.byName && prev.tasks === next.tasks && prev.done === next.done && prev.total === next.total && linksHandlersEqual(prev.links, next.links);
}

function Card({ colors, edge, children }: { colors: Colors; edge?: string; children: ReactNode }) {
  return (
    <View
      style={{
        padding: 12,
        marginBottom: 8,
        borderRadius: 8,
        backgroundColor: colors.surface1,
        borderLeftWidth: edge ? 3 : 0,
        borderLeftColor: edge,
      }}
    >
      {children}
    </View>
  );
}

const Refs = memo(function Refs({ colors, refs, links }: { colors: Colors; refs: readonly ViewRef[]; links: OverviewLinks }) {
  // Per-card reveal like the parent sections: the server caps each list at
  // LIST_MAX (30), so one card mounted all 30 chips (each a Pressable subtree)
  // in one render. Mount VIEW_PAGE chips and reveal the rest on tap; short
  // lists (the common 1-2 refs) render exactly as before.
  const [shown, setShown] = useState(VIEW_PAGE);
  if (refs.length === 0) return null;
  const visible = shown > 0 ? Math.min(shown, refs.length) : 0;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 6 }}>
      {Array.from({ length: visible }, (_, i) => {
        const r = refs[i]!;
        if (!("seq" in r)) return <Chip key={`m${r.member}`} colors={colors} label={`@${r.member}`} onPress={() => links.onMember(r.member)} />;
        const seq = exactSeq(r.seq);
        return seq > 0 ? <Chip key={`s${seq}`} colors={colors} label={`#${seq}`} onPress={() => links.onRef(seq)} /> : null;
      })}
      {visible < refs.length && (
        <Chip key="__more" colors={colors} label={`+${refs.length - visible} more`} onPress={() => setShown((n) => n + VIEW_PAGE)} />
      )}
    </View>
  );
}, (prev, next) => prev.colors === next.colors && prev.refs === next.refs && linksHandlersEqual(prev.links, next.links));

const Actions = memo(function Actions({ colors, actions, links }: { colors: Colors; actions: readonly ViewAction[]; links: OverviewLinks }) {
  const [shown, setShown] = useState(VIEW_PAGE);
  if (actions.length === 0) return null;
  const visible = shown > 0 ? Math.min(shown, actions.length) : 0;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
      {Array.from({ length: visible }, (_, i) => {
        const a = actions[i]!;
        return (
        <Pressable
          key={`${a.type}:${a.target}`}
          accessibilityRole={a.type === "url" ? "link" : "button"}
          onPress={() => runAction(a, links)}
          style={{ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6, backgroundColor: colors.accent }}
        >
          <Text style={{ color: colors.accentForeground, fontSize: 13, fontWeight: "600" }}>
            {a.label}
            {a.type === "url" ? " ↗" : a.type === "file" ? " ▤" : ""}
          </Text>
        </Pressable>
        );
      })}
      {visible < actions.length && (
        <Chip key="__more" colors={colors} label={`+${actions.length - visible} more`} onPress={() => setShown((n) => n + VIEW_PAGE)} />
      )}
    </View>
  );
}, (prev, next) => prev.colors === next.colors && prev.actions === next.actions && linksHandlersEqual(prev.links, next.links));

/**
 * Severity/state colors by exact switch, not record + `Object.hasOwn` per card/row:
 * a switch matches only the literal keys, so every other value — unknown severities
 * (a narrator version ahead of this client, cast past the schema) and inherited names
 * ("constructor", "__proto__") — falls to the same muted lane the server sanitizer
 * uses, instead of reading undefined and crashing the render. Same field per key.
 */
function severityColor(c: Colors, s: Attention["severity"]): string {
  switch (s) {
    case "high": return c.statusDanger;
    case "med": return c.statusWarning;
    default: return c.foregroundMuted;
  }
}
function stateColor(c: Colors, s: TaskState): string {
  // Unknown state (see severityColor): the neutral "queued" lane, never a
  // read through undefined that kills the whole Overview render.
  switch (s) {
    case "active": return c.statusSuccess;
    case "blocked":
    case "failed": return c.statusDanger;
    case "review": return c.statusWarning;
    default: return c.foregroundMuted;
  }
}

/** Display mark for a task state, by exact switch: "queued" and every unknown state (incl. inherited names) take the queued mark. */
function stateMark(s: TaskState): string {
  switch (s) {
    case "done": return "✓";
    case "active": return "●";
    case "review": return "◐";
    case "blocked": return "!";
    case "failed": return "✕";
    default: return "○";
  }
}
/**
 * Urgency bucket for a task state, 0..4: lists lead with what needs a hand —
 * blocked and failed, then running, in review, planned, done. An unknown state
 * (a board version ahead of this client: "paused", cast past the schema, or an
 * inherited name like "constructor") takes the active bucket (1), the same lane
 * server/overview's oneOf sanitizer assigns an unknown workstream state; a bare
 * record read there is undefined (or an inherited function) and crashed
 * orderByUrgency outright, so the switch default is the guard.
 */
function urgencyOf(s: TaskState): number {
  switch (s) {
    case "blocked":
    case "failed": return 0;
    case "review": return 2;
    case "queued": return 3;
    case "done": return 4;
    default: return 1;
  }
}
/** Urgency buckets 0..4 (blocked/failed share 0): counting-bucket placement keeps input order within a bucket, exactly the stable sort's output, without O(n log n) comparisons per update. The five literal buckets in orderByUrgency are those buckets. */
/** agy's narrator member finder, hoisted: PageStatus runs it on every subscription update. */
const NARRATOR = /narrator/i;
/** Whitespace fold for board text, hoisted: the done-milestones render runs it per post per update. */
const WHITESPACE = /\s+/g;
/**
 * Tasks in urgency order with the done count over the input, in one pass (the sort is stable, so
 * equal-urgency tasks keep input order). `who` null shows every task; else only theirs, with done
 * still counted over all input tasks. Callers rendering "{done} of {shown.length}" under a
 * filter must pair this all-tasks done with the all-tasks total, not the filtered length:
 * done over the wrong units paints done > total beside a 100% bar.
 */
export function orderByUrgency(tasks: readonly Task[], who: string | null): { shown: Task[]; done: number } {
  // Literal buckets: Array.from with a closure allocates a function plus
  // the Array.from machinery on every call for five empty arrays the
  // literal builds directly. Same buckets, same walk.
  const buckets: Task[][] = [[], [], [], [], []];
  let done = 0;
  let total = 0;
  for (const x of tasks) {
    if (x.state === "done") done++;
    if (who === null || x.owners.includes(who)) { buckets[urgencyOf(x.state)]!.push(x); total++; }
  }
  // Flatten into one pre-sized array: repeated push growth over the bucket walk
  // paid a realloc/copy per doubling on every subscription update.
  // Total is the number of pushes the walk made, counted there: summing
  // `b.length` over every bucket below would re-walk all five buckets per
  // update to recover a count the walk already had. Same total, same array.
  const shown: Task[] = new Array(total);
  let k = 0;
  for (const b of buckets) for (let i = 0; i < b.length; i++) shown[k++] = b[i]!;
  return { shown, done };
}
/**
 * The last BOARD_MILESTONES done-style posts, newest first. Walks newest-first and stops at
 * the cap, so a long board is not regex-tested whole on every subscription update.
 */
export function donePosts(posts: readonly Post[]): Post[] {
  const out: Post[] = [];
  try {
    for (let i = posts.length - 1; i >= 0 && out.length < BOARD_MILESTONES; i--) {
      const p = posts[i]!;
      // Capture before reset (testDone's contract minus the closure): a hostile
      // getter read after the reset would poison DONE.lastIndex before the test.
      const text = p.text;
      DONE.lastIndex = 0;
      if (DONE.test(text)) out.push(p);
    }
  } finally {
    DONE.lastIndex = 0;
  }
  return out;
}
/** Newest post by `name`, or undefined. Backward scan, not Array.prototype.findLast: that ES2023 method is missing from the phone engine (see tests/hermes.test.ts). */
export function latestFrom(posts: readonly Post[], name: string): Post | undefined {
  for (let i = posts.length - 1; i >= 0; i--) {
    const p = posts[i]!;
    if (p.from === name) return p;
  }
  return undefined;
}

/**
 * `donePosts` and `latestFrom` in one newest-first walk: the Summary ran both scans
 * over the whole board per subscription update when the coordinator had posted
 * nothing and few posts matched DONE. Stops when both results are settled (8 done
 * posts found and the newest coordinator post seen); each half alone is exactly
 * `donePosts(posts)` / `latestFrom(posts, name)`.
 */
export function doneAndLatest(posts: readonly Post[], name: string): { done: Post[]; latest: Post | undefined } {
  const done: Post[] = [];
  let latest: Post | undefined;
  try {
    for (let i = posts.length - 1; i >= 0; i--) {
      const p = posts[i]!;
      if (latest === undefined && p.from === name) latest = p;
      // Capture before reset, as above; skipped past the cap.
      if (done.length < BOARD_MILESTONES) {
        const text = p.text;
        DONE.lastIndex = 0;
        if (DONE.test(text)) done.push(p);
      }
      if (latest !== undefined && done.length >= BOARD_MILESTONES) break;
    }
  } finally {
    DONE.lastIndex = 0;
  }
  // No done post on the board: hand back the shared empty (the `view` branch in
  // Summary already does) instead of a fresh empty array per update. `done` is read
  // only for length/map in Summary; nothing mutates the result.
  return { done: done.length === 0 ? EMPTY_POSTS : done, latest };
}
/** The coordinator (first match) and the crew shown under them, in one pass. */
export function leadAndCrew(members: readonly Member[], coordinator: string): { lead: Member | undefined; crew: Member[] } {
  let lead: Member | undefined;
  const crew: Member[] = [];
  for (const m of members) {
    if (m.name === coordinator) lead ??= m;
    else if (!m.support) crew.push(m);
  }
  return { lead, crew };
}
interface ShownThread extends Thread {
  readonly shown: readonly Task[];
  /** Done count over all thread tasks (see orderByUrgency): pair with t.tasks.length, not t.shown.length. */
  readonly done: number;
}
/** Threads with at least one shown task, urgency-ordered, each with its all-tasks done count. */
export function shownThreads(threads: readonly Thread[], who: string | null): ShownThread[] {
  const out: ShownThread[] = [];
  for (const t of threads) {
    const { shown, done } = orderByUrgency(t.tasks, who);
    // Field-by-field wrapper: spreading `t` copies every Thread field (incl.
    // the tasks array ref) into a fresh object per thread on every update.
    if (shown.length > 0) out.push({ id: t.id, title: t.title, goal: t.goal, now: t.now, tasks: t.tasks, shown, done });
  }
  return out;
}

// Percent clamped to [0, 100]; non-finite or non-positive totals read as 0. Guards bar widths whose inputs reach here from narrator JSON (1e999 parses to
// Infinity), where NaN would otherwise render as a NaN% width. The phase bar clamped
// only above; Progress did not clamp at all. Division precedes the *100 so a ratio that
// fits never overflows through the multiply first. Safe-integer counts only: 1e21
// (integer at double precision, past 2^53) divided raw would paint a full bar beside a
// text count the bar cannot match, so float/unsafe inputs sanitize like shownCount.
/** Percent of already-sanitized counts (shownCount is idempotent, so sanitized inputs pass through unchanged). */
function pctOf(d: number, t: number): number {
  // !(x > 0) in place of x <= 0: a NaN count (a corrupted lane reaching
  // here unsanitized) fails every ordering comparison, so `d <= 0`
  // alone read NaN as positive and propagated it into a NaN% width,
  // while the negated form reads NaN as 0 — the same broken-counter
  // lane the reveal bounds below guard with `shown > 0`.
  return !(d > 0) || !(t > 0) ? 0 : Math.min(100, (d / t) * 100);
}
/**
 * A count as shown in text: a non-negative safe integer, floored when finite-positive
 * within safe range, else 0. The width above is guarded but the "done/total" text beside
 * it rendered raw narrator values, so Infinity/4 or NaN/4 showed even with a sane bar.
 * Done above total stays as written. Unsafe values (>2^53-1, e.g. 1e21) must not render:
 * they display in exponent form ("1e+21") and, as board seqs, `behind = head - asOf`
 * collapses by rounding (9007199254740993 reads back as ...992), minting phantom or
 * negative gaps the sanitizers upstream (validSeq/countOf) already refuse. Fractional
 * values floor as before, so bar and text always derive from the same shown counts.
 */
export function shownCount(v: number): number {
  const f = Math.floor(v);
  return f > 0 && f <= Number.MAX_SAFE_INTEGER ? f : 0;
}

/**
 * A board seq as an identity (post link, waiting-since, as-of cursor): only an exact
 * positive safe integer names a post. shownCount above is for counts (done/total,
 * phase), where a fractional narrated count floors harmlessly; flooring a seq
 * identity instead mints a different post (2.5 -> #2 opens post 2) and a phantom
 * `behind` (head 3, asOf 2.5 -> behind 1). Same exact rule as boardHead/validSeq.
 */
export function exactSeq(v: number): number {
  return Number.isSafeInteger(v) && v > 0 ? v : 0;
}

const Progress = memo(function Progress({ colors, done, total }: { colors: Colors; done: number; total: number }) {
  const d = shownCount(done);
  const t = shownCount(total);
  const pct = pctOf(d, t);
  return (
    <View style={{ flexDirection: "row", alignItems: "center" }}>
      <View style={{ width: 48, height: 4, borderRadius: 2, backgroundColor: colors.border, marginRight: 6 }}>
        <View style={{ width: `${pct}%`, height: 4, borderRadius: 2, backgroundColor: colors.statusSuccess }} />
      </View>
      <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
        {d}/{t}
      </Text>
    </View>
  );
});

const WaitingLine = memo(function WaitingLine({
  colors,
  waiting,
  links,
}: {
  colors: Colors;
  waiting: NonNullable<Task["waiting"]>;
  links: OverviewLinks;
}) {
  const seq = exactSeq(waiting.seq);
  return (
    <Text style={{ color: colors.statusWarning, fontSize: 12, marginTop: 2 }}>
      Waiting on{" "}
      <Text style={{ fontWeight: "700" }} onPress={() => links.onMember(waiting.on)}>
        @{waiting.on}
      </Text>
      {seq > 0 && (
        <>
          {" "}
          since{" "}
          <Text style={{ textDecorationLine: "underline" }} onPress={() => links.onRef(seq)}>
            #{seq}
          </Text>
        </>
      )}
    </Text>
  );
}, (prev, next) => prev.colors === next.colors && prev.waiting === next.waiting && linksHandlersEqual(prev.links, next.links));

const TaskRow = memo(function TaskRow({
  colors,
  art,
  coordinator,
  byName,
  task,
  links,
}: {
  colors: Colors;
  art: Art;
  coordinator: string;
  byName: ReadonlyMap<string, Member>;
  task: Task;
  links: OverviewLinks;
}) {
  return (
    <View style={{ flexDirection: "row", paddingVertical: 8, borderTopWidth: 1, borderTopColor: colors.border }}>
      <Text
        accessibilityLabel={task.state}
        style={{ color: stateColor(colors, task.state), width: 20, fontWeight: "700", textAlign: "center", marginTop: 1 }}
      >
        {stateMark(task.state)}
      </Text>
      <View style={{ flex: 1, marginLeft: 6 }}>
        <Text style={{ color: task.state === "done" ? colors.foregroundMuted : colors.foreground, fontWeight: "600" }}>{task.title}</Text>
        {task.line !== "" && (
          <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: 13, marginTop: 2 }}>
            {task.line}
          </Text>
        )}
        {task.waiting && <WaitingLine colors={colors} waiting={task.waiting} links={links} />}
      </View>
      <View style={{ alignItems: "flex-end", marginLeft: 8 }}>
        {task.progress && (
          <View style={{ marginBottom: 4 }}>
            <Progress colors={colors} done={task.progress.done} total={task.progress.total} />
          </View>
        )}
        {task.owners.map((o) => {
          const owner = byName.get(o);
          return (
            <Pressable
              key={o}
              accessibilityRole="button"
              accessibilityLabel={`Show posts of ${o}`}
              onPress={() => links.onMember(o)}
              style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 6, paddingVertical: 2, borderRadius: 12, backgroundColor: colors.surface2, marginBottom: 2 }}
            >
              <Character
                art={art}
                colors={colors}
                name={o}
                coordinator={coordinator}
                state={owner?.state ?? null}
                alert={Boolean(owner?.alert)}
                height={OWNER_H}
                listed
              />
              <Text style={{ color: colors.foreground, fontSize: 12, marginLeft: 4 }}>{o}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}, (prev, next) => prev.colors === next.colors && prev.art === next.art && prev.coordinator === next.coordinator && prev.byName === next.byName && prev.task === next.task && linksHandlersEqual(prev.links, next.links));

/** "N of M tasks done", folding to one revealed page at a time. `tasks` arrives urgency-ordered
 * Folding is lazy: a closed section mounts no rows, and opening reveals the
 * first TASKS_PAGE rows with a "Show more" step instead of mounting a long
 * list at once (the board already pages its posts the same way).
 * (Summary already ran orderByUrgency for the filter) with its done count over all tasks
 * and the all-tasks total, so this section does not sort or recount a second time.
 * Rendering all-tasks done over the filtered tasks.length would paint done > total
 * beside a 100% bar (wrong units); both figures are over every task. */
const Tasks = memo(function Tasks({
  colors,
  art,
  coordinator,
  byName,
  tasks,
  done,
  total,
  links,
}: {
  colors: Colors;
  art: Art;
  coordinator: string;
  byName: ReadonlyMap<string, Member>;
  tasks: readonly Task[];
  done: number;
  total: number;
  links: OverviewLinks;
}) {
  // Header count through the same shownCount as Progress below: raw props would render
  // "1e+21 of 4" / "NaN of 4" beside a sanitized bar (100% next to 1e+21/4). Callers pass
  // real counts today; sanitize at the render so header and bar always derive alike.
  const headerDone = shownCount(done);
  const headerTotal = shownCount(total);
  const [open, setOpen] = useState(tasks.length <= TASKS_OPEN_MAX);
  const [shown, setShown] = useState(TASKS_PAGE);
  if (tasks.length === 0) return null;
  // tasks is already created fresh per subscription update (orderByUrgency), so the
  // slice copy is only read back for length/map below. `slice` copied up to `shown`
  // task refs on every render; bound the reads instead. `visibleCount` is exactly
  // Math.min(shown, tasks.length) (slice would clamp a negative `shown` to 0 and an
  // over-run to the length), and mapping is indexed so no copy is allocated.
  const visibleCount = shown > 0 ? Math.min(shown, tasks.length) : 0;
  return (
    <View style={{ marginTop: 12, borderRadius: 8, backgroundColor: colors.surface1, paddingHorizontal: 12 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((v) => !v)}
        style={{ flexDirection: "row", alignItems: "center", paddingVertical: 10 }}
      >
        <Text style={{ color: colors.foreground, flex: 1 }}>
          <Text style={{ fontWeight: "700" }}>
            {headerDone} of {headerTotal}
          </Text>{" "}
          tasks done
        </Text>
        <Progress colors={colors} done={done} total={total} />
        <Text style={{ color: colors.foregroundMuted, marginLeft: 8 }}>{open ? "▴" : "▾"}</Text>
      </Pressable>
      {open &&
        Array.from({ length: visibleCount }, (_, i) => {
          const t = tasks[i]!;
          return <TaskRow key={t.id} colors={colors} art={art} coordinator={coordinator} byName={byName} task={t} links={links} />;
        })}
      {open && visibleCount < tasks.length && (
        <Pressable
          accessibilityRole="button"
          onPress={() => setShown((n) => n + TASKS_PAGE)}
          style={{ paddingVertical: 8, alignItems: "center" }}
        >
          <Text style={{ color: colors.accent, fontSize: 13, fontWeight: "600" }}>
            Show more ({tasks.length - visibleCount} more)
          </Text>
        </Pressable>
      )}
    </View>
  );
}, tasksPropsEqual);

/** The coordinator, then every crew member; picking one narrows tasks and threads to theirs. */
const Team = memo(function Team({
  colors,
  art,
  swarm,
  model,
  who,
  setWho,
}: {
  colors: Colors;
  art: Art;
  swarm: Swarm;
  model: BoardModel;
  who: string | null;
  setWho: (name: string | null) => void;
}) {
  const { lead, crew } = useMemo(() => leadAndCrew(swarm.members, swarm.coordinator), [swarm.members, swarm.coordinator]);
  const [crewShown, setCrewShown] = useState(MEMBERS_PAGE);
  const crewVisible = crewShown > 0 ? Math.min(crewShown, crew.length) : 0;
  const leadStatus = model.closed ? "Done" : lead?.state === "working" ? "Working" : lead?.needsYou ? "Needs you" : "Waiting";
  return (
    <Section colors={colors} title="The team">
      <Card colors={colors}>
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <Character
            art={art}
            colors={colors}
            name={swarm.coordinator}
            coordinator={swarm.coordinator}
            state={model.closed ? "done" : (lead?.state ?? null)}
            needsYou={lead?.needsYou}
            alert={Boolean(lead?.alert)}
            height={LEAD_H}
          />
          <View style={{ marginLeft: 12, flex: 1 }}>
            <Text style={{ color: colors.foreground, fontWeight: "700" }}>@{swarm.coordinator}</Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>Coordinator · {leadStatus}</Text>
          </View>
        </View>
      </Card>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ selected: who === null }}
          onPress={() => setWho(null)}
          style={{ padding: 6, borderRadius: 8, borderWidth: 2, borderColor: who === null ? colors.accent : "transparent", alignItems: "center" }}
        >
          <View style={{ height: TEAM_H, justifyContent: "center" }}>
            <Text style={{ color: colors.foreground, fontWeight: "700" }}>All</Text>
          </View>
          <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{crew.length}</Text>
        </Pressable>
        {Array.from({ length: crewVisible }, (_, i) => {
          const m = crew[i]!;
          const on = who === m.name;
          return (
            <Pressable
              key={m.name}
              accessibilityRole="button"
              accessibilityLabel={`Show tasks of ${m.name}`}
              accessibilityState={{ selected: on }}
              onPress={() => setWho(on ? null : m.name)}
              style={{ padding: 6, borderRadius: 8, borderWidth: 2, borderColor: on ? colors.accent : "transparent", alignItems: "center", width: 76 }}
            >
              <Character
                art={art}
                colors={colors}
                name={m.name}
                coordinator={swarm.coordinator}
                state={model.closed ? "done" : m.state}
                needsYou={m.needsYou}
                alert={m.alert !== null}
                height={TEAM_H}
                dim={m.state === "killed"}
              />
              <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11, marginTop: 2, maxWidth: 70 }}>
                @{m.name}
              </Text>
            </Pressable>
          );
        })}
        {crewVisible < crew.length && (
          <Pressable accessibilityRole="button" onPress={() => setCrewShown((n) => n + MEMBERS_PAGE)} style={{ padding: 6, borderRadius: 8, alignItems: "center" }}>
            <Text style={{ color: colors.accent, fontSize: 13, fontWeight: "600" }}>+{crew.length - crewVisible} more</Text>
          </Pressable>
        )}
      </View>
    </Section>
  );
}, (prev, next) =>
  // teamPropsEqual's lanes read in place, in its order: building the two wrapper
  // objects paid two allocations (and unconditional reads of every lane) per
  // compare to hand the same values over. Same reads, same short-circuit.
  prev.colors === next.colors && prev.art === next.art && prev.swarm.members === next.swarm.members && prev.swarm.coordinator === next.swarm.coordinator && prev.model.closed === next.model.closed && prev.who === next.who && prev.setWho === next.setWho);

/** Members needing the user or raising an alert: agy's system alerts, shown with or without a narrator. */
const Alerts = memo(function Alerts({ colors, art, swarm, links }: { colors: Colors; art: Art; swarm: Swarm; links: OverviewLinks }) {
  const hits = useMemo(() => swarm.members.filter((m) => m.state !== "killed" && (m.needsYou || m.alert)), [swarm.members]);
  const [shown, setShown] = useState(MEMBERS_PAGE);
  if (hits.length === 0) return null;
  const visible = shown > 0 ? Math.min(shown, hits.length) : 0;
  return (
    <Section colors={colors} title="Alerts" count={hits.length}>
      {Array.from({ length: visible }, (_, i) => {
        const m = hits[i]!;
        return (
        <Pressable key={m.name} accessibilityRole="button" onPress={() => links.onMember(m.name)}>
          <Card colors={colors} edge={m.needsYou || m.alert !== "stuck" ? colors.statusDanger : colors.statusWarning}>
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              <Character
                art={art}
                colors={colors}
                name={m.name}
                coordinator={swarm.coordinator}
                state={m.state}
                needsYou={m.needsYou}
                alert={m.alert !== null}
                height={32}
                listed
              />
              <View style={{ flex: 1, marginLeft: 10 }}>
                <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap" }}>
                  <Text style={{ color: colors.foreground, fontWeight: "700", marginRight: 4 }}>@{m.name}</Text>
                  {m.needsYou && <Tag colors={colors} text="needs you" color={colors.statusDanger} />}
                  {m.alert && <Tag colors={colors} text={m.alert} color={m.alert === "stuck" ? colors.statusWarning : colors.statusDanger} />}
                </View>
                {m.last !== "" && (
                  <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: 13, marginTop: 2 }}>
                    {m.last}
                  </Text>
                )}
              </View>
            </View>
          </Card>
        </Pressable>
        );
      })}
      {visible < hits.length && (
        <Pressable accessibilityRole="button" onPress={() => setShown((n) => n + MEMBERS_PAGE)} style={{ paddingVertical: 8, alignItems: "center" }}>
          <Text style={{ color: colors.accent, fontSize: 13, fontWeight: "600" }}>Show more ({hits.length - visible} more)</Text>
        </Pressable>
      )}
    </Section>
  );
}, (prev, next) =>
  // alertsPropsEqual's lanes read in place, in its order: same wrapper-allocation
  // cut as Team above; identical reads and short-circuit verdicts.
  prev.colors === next.colors && prev.art === next.art && prev.swarm.members === next.swarm.members && prev.swarm.coordinator === next.swarm.coordinator && linksHandlersEqual(prev.links, next.links));

/** agy's narrator status words, from the narrator member's state. */
const NARRATOR_STATE: Record<Swarm["members"][number]["state"], string> = { working: "updating", waiting: "watching", killed: "stopped" };

export { boardHead };

/**
 * Board head over `posts`+`controls` for one render: the parent memoizes it on
 * [swarm.posts, swarm.controls] and passes the number down, so Header and
 * PageStatus no longer each full-scan both series per subscription update
 * (two O(board) passes where one number suffices — the scan itself is
 * seriesHead's, unchanged).
 */
export function boardHeadOf(posts: Swarm["posts"], controls: Swarm["controls"]): number {
  const p = seriesHead(posts);
  const c = seriesHead(controls);
  return p > c ? p : c;
}

/** First support member matching the narrator regex (role or name), or undefined. Memoized by the parent on [swarm.members]; PageStatus used to rescan per update. */
export function narratorOf(members: readonly Member[]): Member | undefined {
  for (let i = 0; i < members.length; i++) { const m = members[i]!; if (m.support && (NARRATOR.test(m.role) || NARRATOR.test(m.name))) return m; }
  return undefined;
}

/** Over the narrator's page, as agy shows it: who wrote it, whether it is current, and that a model wrote it. */
const PageStatus = memo(function PageStatus({ colors, swarm, head, narrator }: { colors: Colors; swarm: Swarm; head: number; narrator: Member | undefined }) {
  const view = swarm.overview;
  if (!view) return null;
  const asOf = exactSeq(view.asOfSeq);
  const behind = head - asOf;
  return (
    <Text style={{ color: colors.foregroundMuted, fontSize: 12, marginTop: 12 }}>
      {narrator ? `@${narrator.name} ${NARRATOR_STATE[narrator.state]} · ` : ""}
      read #{asOf} of {head}
      {view.updatedAt ? ` · updated ${fmtTime(view.updatedAt)}` : ""}
      {behind > 0 ? ` · ${behind} newer post${behind === 1 ? "" : "s"}` : ""}
      {" · narrator's page, written by a model"}
    </Text>
  );
}, (prev, next) =>
  // pageStatusPropsEqual's lanes read in place, in its order (see Team above).
  prev.colors === next.colors && prev.swarm.overview === next.swarm.overview && prev.head === next.head && prev.narrator === next.narrator);

/** Phase, goal, headline and how current the narration is; or, without a narrator, where this page comes from. */
const Header = memo(function Header({ colors, swarm, model, head }: { colors: Colors; swarm: Swarm; model: BoardModel; head: number }) {
  const view = swarm.overview;
  const asOf = view ? exactSeq(view.asOfSeq) : 0;
  const behind = view ? head - asOf : 0;
  const phaseIndex = view?.phase ? shownCount(view.phase.index) : 0;
  const phaseTotal = view?.phase ? shownCount(view.phase.total) : 0;
  const phasePct = pctOf(phaseIndex, phaseTotal);
  return (
    <>
      {view?.stale && (
        <Card colors={colors} edge={colors.statusWarning}>
          <Text style={{ color: colors.foreground, fontSize: 13 }}>The narrator's latest view could not be read; showing its last good version.</Text>
        </Card>
      )}
      {view?.phase && (
        <View style={{ flexDirection: "row", alignItems: "center", marginBottom: 8 }}>
          <Tag colors={colors} text={phaseTotal ? `${view.phase.label} ${phaseIndex}/${phaseTotal}` : view.phase.label} color={colors.accent} />
          {phaseTotal > 0 && (
            <View style={{ flex: 1, height: 4, borderRadius: 2, marginLeft: 8, backgroundColor: colors.border }}>
              <View
                style={{ width: `${phasePct}%`, height: 4, borderRadius: 2, backgroundColor: colors.accent }}
              />
            </View>
          )}
        </View>
      )}
      {model.goal && (
        <>
          <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontWeight: "700" }}>GOAL</Text>
          <Text style={{ color: colors.foreground, fontWeight: "700", fontSize: 17 }}>{model.goal.title}</Text>
          {model.goal.line !== "" && <Text style={{ color: colors.foregroundMuted, marginTop: 2 }}>{model.goal.line}</Text>}
        </>
      )}
      {view ? (
        <>
          {view.headline !== "" && <Text style={{ color: colors.foreground, marginTop: 10, fontSize: 15 }}>{view.headline}</Text>}
          {view.runningSummary !== "" && <Text style={{ color: colors.foregroundMuted, marginTop: 6 }}>{view.runningSummary}</Text>}
          <Text style={{ color: colors.foregroundMuted, fontSize: 12, marginTop: 6 }}>
            Narrated as of #{asOf}
            {view.updatedAt ? ` · ${fmtTime(view.updatedAt)}` : ""}
            {behind > 0 ? ` · ${behind} newer post${behind === 1 ? "" : "s"} on the board` : ""}
          </Text>
          {view.feedbackAck !== "" && (
            <Card colors={colors} edge={colors.accent}>
              <Text style={{ color: colors.foreground, fontSize: 13 }}>{view.feedbackAck}</Text>
            </Card>
          )}
        </>
      ) : (
        <Text style={{ color: colors.foregroundMuted, fontSize: 13, marginTop: model.goal ? 8 : 0 }}>
          No narrator view, so tasks are read off the board
          {swarm.plan ? " and the coordinator's plan.json" : ""}: one per member, named by its brief.
          {model.closed ? " The coordinator closed the swarm with [done]." : ""}
        </Text>
      )}
    </>
  );
}, (prev, next) =>
  // headerPropsEqual's lanes read in place, in its order (see Team above).
  prev.colors === next.colors && prev.swarm.overview === next.swarm.overview && prev.model.goal === next.model.goal && prev.model.closed === next.model.closed && prev.swarm.plan === next.swarm.plan && prev.head === next.head);

interface OverviewProps {
  readonly colors: Colors;
  readonly art: Art;
  readonly swarm: Swarm;
  readonly model: BoardModel;
  readonly links: OverviewLinks;
}

/**
 * `Swarm` builds a fresh `links` object on every subscription update, closing only over `swarm` and stable
 * screen setters. Skip re-rendering `Overview` when data, theme, art and feedback reach are unchanged.
 * Handler identity decides (linksHandlersEqual, as the section lanes do): presence
 * of `onFeedback` alone cannot tell "same screen's fresh wrapper" from "another
 * screen's handlers", and skipping the latter leaves stale press targets wired in.
 */
export function overviewPropsEqual(prev: OverviewProps, next: OverviewProps): boolean {
  return (
    prev.colors === next.colors &&
    prev.art === next.art &&
    prev.swarm === next.swarm &&
    prev.model === next.model &&
    linksHandlersEqual(prev.links, next.links)
  );
}

export const Overview = memo(function Overview({ colors, art, swarm, model, links }: OverviewProps) {
  const [who, setWho] = useState<string | null>(null);
  const [mode, setMode] = useState<"page" | "summary">("page");
  const [failed, setFailed] = useState<{ page: string; reason: string } | null>(null);
  const view = swarm.overview;
  const page = swarm.narratorPage;
  const pageFailed = failed !== null && failed.page === page;
  const showPage = Boolean(view && page) && !pageFailed && mode === "page";
  const onAction = useCallback((a: ViewAction) => runAction(a, links), [links]);
  const onFail = useCallback((reason: string) => setFailed({ page: page ?? "", reason }), [page]);
  // One board-head scan per posts/controls change, shared by PageStatus (page
  // mode) and Header via Summary (summary mode): each used to full-scan both
  // series itself on every subscription update.
  const head = useMemo(() => boardHeadOf(swarm.posts, swarm.controls), [swarm.posts, swarm.controls]);
  const narrator = useMemo(() => narratorOf(swarm.members), [swarm.members]);
  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, paddingBottom: 32 }}>
      {view && page && !pageFailed && (
        <View accessibilityRole="tablist" style={{ flexDirection: "row", gap: 6, marginBottom: 12 }}>
          <Chip colors={colors} label="Narrator's page" on={mode === "page"} onPress={() => setMode("page")} />
          <Chip colors={colors} label="Summary" on={mode === "summary"} onPress={() => setMode("summary")} />
        </View>
      )}
      {view && page && pageFailed && (
        <Card colors={colors} edge={colors.statusWarning}>
          <Text style={{ color: colors.foreground, fontSize: 13 }}>The narrator's page failed ({failed?.reason}); showing the summary.</Text>
        </Card>
      )}
      {showPage ? (
        <>
          <Alerts colors={colors} art={art} swarm={swarm} links={links} />
          <PageStatus colors={colors} swarm={swarm} head={head} narrator={narrator} />
          <View style={{ marginTop: 6, borderRadius: 8, overflow: "hidden", borderWidth: 1, borderColor: colors.border }}>
            <NarratorPage
              // Remount per page: a stale frame's ERROR must not fail the new page via the shared onFail.
              key={page}
              colors={colors}
              swarm={swarm}
              onAction={onAction}
              onFeedback={links.onFeedback ?? undefined}
              onFail={onFail}
            />
          </View>
          {view?.feedbackAck ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: 12, marginTop: 8 }}>Last change: “{view.feedbackAck}”</Text>
          ) : null}
          {links.onFeedback && (
            <Pressable accessibilityRole="button" onPress={() => links.onFeedback?.()} style={{ marginTop: 8, alignSelf: "flex-start" }}>
              <Text style={{ color: colors.accent, fontSize: 12 }}>Want this view different? Tell the coordinator.</Text>
            </Pressable>
          )}
        </>
      ) : (
        <Summary colors={colors} art={art} swarm={swarm} model={model} links={links} who={who} setWho={setWho} head={head} />
      )}
    </ScrollView>
  );
}, overviewPropsEqual);

function Summary({
  colors,
  art,
  swarm,
  model,
  links,
  who,
  setWho,
  head,
}: {
  colors: Colors;
  art: Art;
  swarm: Swarm;
  model: BoardModel;
  links: OverviewLinks;
  who: string | null;
  setWho: (name: string | null) => void;
  head: number;
}) {
  const view = swarm.overview;
  const byName = useMemo(() => {
    const out = new Map<string, Member>();
    for (const m of swarm.members) out.set(m.name, m);
    return out;
  }, [swarm.members]);
  const shownTasks = useMemo(() => orderByUrgency(model.tasks, who), [model.tasks, who]);
  const threads = useMemo(() => shownThreads(model.threads, who), [model.threads, who]);
  const { done, latest } = useMemo(
    () => (view ? { done: EMPTY_POSTS, latest: undefined } : doneAndLatest(swarm.posts, swarm.coordinator)),
    [view, swarm.posts, swarm.coordinator],
  );
  const latestSeq = latest ? exactSeq(latest.seq) : 0;
  const [threadsShown, setThreadsShown] = useState(THREADS_PAGE);
  // Math.min(Math.max(threadsShown, 0), threads.length) verbatim, once per render: the
  // thread-card map and the "Show more" count both read it instead of re-clamping.
  const visibleThreads = threadsShown > 0 ? Math.min(threadsShown, threads.length) : 0;
  // Same reveal bound for the three uncapped narrator lists below: one counter,
  // one clamped visible count per list (a list shorter than the bound clamps to
  // its length, so short pages render exactly as before). `viewBound` is that
  // clamp's `viewShown` half, hoisted verbatim once per render: each list then
  // takes `Math.min(viewBound, len)` inline instead of re-running the helper
  // closure (max + min ×3 per use: map length, guard and count) for each list.
  const [viewShown, setViewShown] = useState(VIEW_PAGE);
  const viewBound = viewShown > 0 ? viewShown : 0;
  // Per-list visible counts, hoisted verbatim once per render: each narrator
  // list below recomputed Math.min(viewBound, len) three times (map length,
  // guard, "Show more" count) on every subscription update. Same values,
  // computed once; view is null without a narrator, so counts read 0 then.
  const attentionVisible = view ? Math.min(viewBound, view.attention.length) : 0;
  const milestonesVisible = view ? Math.min(viewBound, view.milestones.length) : 0;
  const risksVisible = view ? Math.min(viewBound, view.risks.length) : 0;
  return (
    <>
      <Header colors={colors} swarm={swarm} model={model} head={head} />
      {latest && latestSeq > 0 && (
        <Pressable accessibilityRole="button" onPress={() => links.onRef(latestSeq)} style={{ marginTop: 12 }}>
          <Card colors={colors} edge={colors.accent}>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
              Latest from @{latest.from} · #{latestSeq} · {fmtTime(latest.time)}
            </Text>
            <Text numberOfLines={4} style={{ color: colors.foreground, marginTop: 4 }}>
              {latest.text}
            </Text>
          </Card>
        </Pressable>
      )}
      <Alerts colors={colors} art={art} swarm={swarm} links={links} />
      {view && view.attention.length > 0 && (
        <Section colors={colors} title="Needs attention" count={view.attention.length}>
          {/* One pass, not Array.from(...).map(...): the Array.from built a ref array only for .map to walk again. Same elements, keys and order. */}
          {Array.from({ length: attentionVisible }, (_, i) => {
            const a = view.attention[i]!;
            const sev = severityColor(colors, a.severity);
            return (
            <Card key={a.id} colors={colors} edge={sev}>
              <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap" }}>
                <Tag colors={colors} text={a.kind} color={sev} />
                <Text style={{ color: colors.foreground, fontWeight: "700", marginLeft: 4, flexShrink: 1 }}>{a.title}</Text>
              </View>
              {a.why !== "" && <Text style={{ color: colors.foregroundMuted, fontSize: 13, marginTop: 4 }}>{a.why}</Text>}
              <Refs colors={colors} refs={a.refs} links={links} />
              <Actions colors={colors} actions={a.actions} links={links} />
              {links.onFeedback && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Feedback on ${a.title}`}
                  onPress={() => links.onFeedback?.(a.id)}
                  style={{ alignSelf: "flex-start", marginTop: 8 }}
                >
                  <Text style={{ color: colors.accent, fontSize: 13, fontWeight: "600" }}>💬 Feedback</Text>
                </Pressable>
              )}
            </Card>
            );
          })}
          {attentionVisible < view.attention.length && (
            <Pressable accessibilityRole="button" onPress={() => setViewShown((n) => n + VIEW_PAGE)} style={{ paddingVertical: 8, alignItems: "center" }}>
              <Text style={{ color: colors.accent, fontSize: 13, fontWeight: "600" }}>
                Show more ({view.attention.length - attentionVisible} more)
              </Text>
            </Pressable>
          )}
        </Section>
      )}
      {who && (
        <View style={{ flexDirection: "row", marginTop: 12 }}>
          <Chip colors={colors} label={`Tasks of @${who} ✕`} on onPress={() => setWho(null)} />
        </View>
      )}
      <Tasks key={who ?? ""} colors={colors} art={art} coordinator={swarm.coordinator} byName={byName} tasks={shownTasks.shown} done={shownTasks.done} total={model.tasks.length} links={links} />
      {threads.length > 0 && (
        <Section colors={colors} title="Threads" count={threads.length}>
          {/* Indexed over the same min bound slice(0, threadsShown) gave: no per-render copy of the thread refs.
              visibleThreads is that bound verbatim, hoisted so the map length and the "Show more" count below read one value. */}
          {Array.from({ length: visibleThreads }, (_, i) => {
            const t = threads[i]!;
            return (
            <Card key={t.id} colors={colors}>
              <View style={{ flexDirection: "row", alignItems: "center" }}>
                <Text style={{ color: colors.foreground, fontWeight: "700", flex: 1 }}>{t.title}</Text>
                <Progress colors={colors} done={t.done} total={t.tasks.length} />
              </View>
              {t.goal !== "" && <Text style={{ color: colors.foregroundMuted, fontSize: 13, marginTop: 2 }}>{t.goal}</Text>}
              {t.now !== "" && (
                <Text style={{ color: colors.foreground, fontSize: 13, marginTop: 4, marginBottom: 6 }}>
                  <Text style={{ color: colors.foregroundMuted }}>Now: </Text>
                  {t.now}
                </Text>
              )}
              {/* Indexed to min(TASKS_PAGE, t.shown.length), exactly slice(0, TASKS_PAGE): no copy of the task refs per render. */}
              {Array.from({ length: t.shown.length < TASKS_PAGE ? t.shown.length : TASKS_PAGE }, (_, i) => {
                const x = t.shown[i]!;
                return <TaskRow key={x.id} colors={colors} art={art} coordinator={swarm.coordinator} byName={byName} task={x} links={links} />;
              })}
              {t.shown.length > TASKS_PAGE && (
                <Text style={{ color: colors.foregroundMuted, fontSize: 12, marginTop: 4 }}>
                  +{t.shown.length - TASKS_PAGE} more in the task list above
                </Text>
              )}
            </Card>
            );
          })}
          {threadsShown < threads.length && (
            <Pressable accessibilityRole="button" onPress={() => setThreadsShown((n) => n + THREADS_PAGE)} style={{ paddingVertical: 8, alignItems: "center" }}>
              <Text style={{ color: colors.accent, fontSize: 13, fontWeight: "600" }}>Show more ({threads.length - visibleThreads} more)</Text>
            </Pressable>
          )}
        </Section>
      )}
      {view && view.milestones.length > 0 && (
        <Section colors={colors} title="Milestones" count={view.milestones.length}>
          {Array.from({ length: milestonesVisible }, (_, i) => {
            const m = view.milestones[i]!;
            return (
            <Card key={m.id} colors={colors} edge={colors.statusSuccess}>
              <Text style={{ color: colors.foreground }}>{m.text}</Text>
              <Refs colors={colors} refs={m.refs} links={links} />
            </Card>
            );
          })}
          {milestonesVisible < view.milestones.length && (
            <Pressable accessibilityRole="button" onPress={() => setViewShown((n) => n + VIEW_PAGE)} style={{ paddingVertical: 8, alignItems: "center" }}>
              <Text style={{ color: colors.accent, fontSize: 13, fontWeight: "600" }}>
                Show more ({view.milestones.length - milestonesVisible} more)
              </Text>
            </Pressable>
          )}
        </Section>
      )}
      {done.length > 0 && (
        <Section colors={colors} title="Done on the board" count={done.length}>
          {done.map((p) => {
            const seq = exactSeq(p.seq);
            return seq > 0 ? (
            <Pressable key={seq} accessibilityRole="button" onPress={() => links.onRef(seq)}>
              <Card colors={colors} edge={colors.statusSuccess}>
                <Text numberOfLines={2} style={{ color: colors.foreground }}>
                  <Text style={{ color: colors.foregroundMuted }}>
                    #{seq} @{p.from}{" "}
                  </Text>
                  {p.text.replace(WHITESPACE, " ")}
                </Text>
              </Card>
            </Pressable>
            ) : null;
          })}
        </Section>
      )}
      {view && view.risks.length > 0 && (
        <Section colors={colors} title="Risks" count={view.risks.length}>
          {Array.from({ length: risksVisible }, (_, i) => {
            const r = view.risks[i]!;
            return (
            <Card key={r.id} colors={colors} edge={colors.statusWarning}>
              <Text style={{ color: colors.foreground }}>{r.text}</Text>
              <Refs colors={colors} refs={r.refs} links={links} />
            </Card>
            );
          })}
          {risksVisible < view.risks.length && (
            <Pressable accessibilityRole="button" onPress={() => setViewShown((n) => n + VIEW_PAGE)} style={{ paddingVertical: 8, alignItems: "center" }}>
              <Text style={{ color: colors.accent, fontSize: 13, fontWeight: "600" }}>
                Show more ({view.risks.length - risksVisible} more)
              </Text>
            </Pressable>
          )}
        </Section>
      )}
      <Team colors={colors} art={art} swarm={swarm} model={model} who={who} setWho={setWho} />
    </>
  );
}
