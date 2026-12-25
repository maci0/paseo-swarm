import { ScrollView } from "@getpaseo/plugin/client/ui";
import { type ReactNode, memo, useCallback, useMemo, useState } from "react";
import { Linking, Pressable, Text, View } from "react-native";
import { boardHead, narratorOf } from "../shared/narrator";
import { DONE, saysFailed } from "../shared/replay";
import type { Member, Overview as NarratorView, Post, Swarm, ViewAction, ViewRef } from "../shared/swarm";
import type { BoardModel, Task, TaskState, Thread } from "../shared/tasks";
import { Character } from "./art";
import { type Art, Chip, type Colors, STATE_LABEL, Tag, flagsLabel, fmtTime, pressKey, pressedState, saysLine } from "./bits";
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
/** Thread cards per "Show more" step; a plan's threads are not capped. */
const THREADS_PAGE = 8;
/** Attention, milestone and risk cards, citations and actions per "Show more" step. */
const VIEW_PAGE = 8;
/** Team and alert cards per "Show more" step; the member list is not capped. */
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
/**
 * Opens what a view action (or the narrator page) points at. A board_post target that is not an exact seq opens
 * nothing.
 */
export function runAction(a: ViewAction, links: OverviewLinks) {
  if (a.type === "open_conv") links.onOpenConv(a.target);
  else if (a.type === "board_post") { const seq = exactSeq(a.target); if (seq > 0) links.onRef(seq); }
  else if (a.type === "file") links.onFile(a.target);
  // openURL can reject or throw synchronously when nothing handles the link; neither may break the page.
  // Reported once per link.
  else {
    const refused = () => {
      if (!openUrlWarned.has(a.target)) {
        if (openUrlWarned.size >= 128) openUrlWarned.clear();
        openUrlWarned.add(a.target);
        console.error(`overview: openURL refused ${a.target}; link not opened`);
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
  return a.onMember === b.onMember && a.onRef === b.onRef && a.onOpenConv === b.onOpenConv && a.onFile === b.onFile && a.onFeedback === b.onFeedback;
}

/**
 * The comparators below hold on the slices a section reads: the swarm and model objects are new on every reply.
 */
export function teamPropsEqual(
  prev: { colors: Colors; art: Art; members: Swarm["members"]; coordinator: string; closed: boolean; who: string | null; setWho: (name: string | null) => void },
  next: { colors: Colors; art: Art; members: Swarm["members"]; coordinator: string; closed: boolean; who: string | null; setWho: (name: string | null) => void },
): boolean {
  return prev.colors === next.colors && prev.art === next.art && prev.members === next.members && prev.coordinator === next.coordinator && prev.closed === next.closed && prev.who === next.who && prev.setWho === next.setWho;
}

export function alertsPropsEqual(
  prev: { colors: Colors; art: Art; members: Swarm["members"]; coordinator: string; links: OverviewLinks },
  next: { colors: Colors; art: Art; members: Swarm["members"]; coordinator: string; links: OverviewLinks },
): boolean {
  return prev.colors === next.colors && prev.art === next.art && prev.members === next.members && prev.coordinator === next.coordinator && linksHandlersEqual(prev.links, next.links);
}

export function pageStatusPropsEqual(
  prev: { colors: Colors; overview: Swarm["overview"]; head: number; narrator: Member | undefined },
  next: { colors: Colors; overview: Swarm["overview"]; head: number; narrator: Member | undefined },
): boolean {
  return prev.colors === next.colors && prev.overview === next.overview && prev.head === next.head && prev.narrator === next.narrator;
}

export function headerPropsEqual(
  prev: { colors: Colors; overview: Swarm["overview"]; goal: BoardModel["goal"]; closed: boolean; plan: Swarm["plan"]; head: number },
  next: { colors: Colors; overview: Swarm["overview"]; goal: BoardModel["goal"]; closed: boolean; plan: Swarm["plan"]; head: number },
): boolean {
  return prev.colors === next.colors && prev.overview === next.overview && prev.goal === next.goal && prev.closed === next.closed && prev.plan === next.plan && prev.head === next.head;
}

export function tasksPropsEqual(
  prev: { colors: Colors; art: Art; coordinator: string; byName: ReadonlyMap<string, Member>; tasks: readonly Task[]; done: number; stopped: number; total: number; links: OverviewLinks },
  next: { colors: Colors; art: Art; coordinator: string; byName: ReadonlyMap<string, Member>; tasks: readonly Task[]; done: number; stopped: number; total: number; links: OverviewLinks },
): boolean {
  return prev.colors === next.colors && prev.art === next.art && prev.coordinator === next.coordinator && prev.byName === next.byName && prev.tasks === next.tasks && prev.done === next.done && prev.stopped === next.stopped && prev.total === next.total && linksHandlersEqual(prev.links, next.links);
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
  const [shown, setShown] = useState(VIEW_PAGE);
  if (refs.length === 0) return null;
  const visible = shown > 0 ? Math.min(shown, refs.length) : 0;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 6 }}>
      {Array.from({ length: visible }, (_, i) => {
        const r = refs[i]!;
        // The index too: a narrator may cite the same post or member twice.
        if (!("seq" in r)) return <Chip key={`${i}m${r.member}`} colors={colors} label={`@${r.member}`} onPress={() => links.onMember(r.member)} />;
        const seq = exactSeq(r.seq);
        return seq > 0 ? <Chip key={`${i}s${seq}`} colors={colors} label={`#${seq}`} onPress={() => links.onRef(seq)} /> : null;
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
          key={`${i}:${a.type}:${a.target}`}
          accessibilityRole={a.type === "url" ? "link" : "button"}
          onPress={() => runAction(a, links)}
          {...(a.type === "url" ? pressKey("Enter", () => runAction(a, links)) : {})}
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
 * The server coerces unknown severities and states; a value this client does not know takes the default lane.
 */
function severityColor(c: Colors, s: Attention["severity"]): string {
  switch (s) {
    case "high": return c.statusDanger;
    case "med": return c.statusWarning;
    default: return c.foregroundMuted;
  }
}
function stateColor(c: Colors, s: TaskState): string {
  switch (s) {
    case "active": return c.statusSuccess;
    case "blocked":
    case "failed": return c.statusDanger;
    case "review": return c.statusWarning;
    default: return c.foregroundMuted;
  }
}

function stateMark(s: TaskState): string {
  switch (s) {
    case "done": return "✓";
    case "stopped": return "■";
    case "active": return "●";
    case "review": return "◐";
    case "blocked": return "!";
    case "failed": return "✕";
    default: return "○";
  }
}
/**
 * Order of the task list, 0 first: what needs a hand, then running, in review, planned, done/stopped. An unknown state
 * counts as active, as on the server.
 */
function urgencyOf(s: TaskState): number {
  switch (s) {
    case "blocked":
    case "failed": return 0;
    case "review": return 2;
    case "queued": return 3;
    case "done":
    case "stopped": return 4;
    default: return 1;
  }
}
const WHITESPACE = /\s+/g;
/**
 * Tasks owned by `who` (all when null) in urgency order, board order within a state. `done` counts every task,
 * not only the shown ones: pair it with the full total.
 */
export function orderByUrgency(tasks: readonly Task[], who: string | null): { shown: Task[]; done: number } {
  const buckets: Task[][] = [[], [], [], [], []];
  let done = 0;
  let total = 0;
  for (const x of tasks) {
    if (x.state === "done") done++;
    if (who === null || x.owners.includes(who)) { buckets[urgencyOf(x.state)]!.push(x); total++; }
  }
  const shown: Task[] = new Array(total);
  let k = 0;
  for (const b of buckets) for (let i = 0; i < b.length; i++) shown[k++] = b[i]!;
  return { shown, done };
}
/**
 * The last BOARD_MILESTONES done-style posts, newest first, and the newest post by `name`. A loop, since the phone
 * engine has no Array.prototype.findLast.
 */
export function doneAndLatest(posts: readonly Post[], name: string): { done: Post[]; latest: Post | undefined } {
  const done: Post[] = [];
  let latest: Post | undefined;
  for (let i = posts.length - 1; i >= 0; i--) {
    const p = posts[i]!;
    if (latest === undefined && p.from === name) latest = p;
    if (done.length < BOARD_MILESTONES && DONE.test(p.text)) done.push(p);
    if (latest !== undefined && done.length >= BOARD_MILESTONES) break;
  }
  return { done: done.length === 0 ? EMPTY_POSTS : done, latest };
}
/** The coordinator, and the crew shown under them (no narrators or monitors). */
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
  /** Over all of the thread's tasks: pair with tasks.length, not shown.length. */
  readonly done: number;
}
/** Threads with at least one task owned by `who` (all when null). */
export function shownThreads(threads: readonly Thread[], who: string | null): ShownThread[] {
  const out: ShownThread[] = [];
  for (const t of threads) {
    const { shown, done } = orderByUrgency(t.tasks, who);
    if (shown.length > 0) out.push({ id: t.id, title: t.title, goal: t.goal, now: t.now, tasks: t.tasks, shown, done });
  }
  return out;
}

/** Bar width in percent, 0 to 100. Takes `shownCount` results. */
function pctOf(d: number, t: number): number {
  // The negated tests also read NaN as 0.
  return !(d > 0) || !(t > 0) ? 0 : Math.min(100, (d / t) * 100);
}
/** A narrated count as shown in text: floored, or 0 when it is not a positive safe integer. */
export function shownCount(v: number): number {
  const f = Math.floor(v);
  return f > 0 && f <= Number.MAX_SAFE_INTEGER ? f : 0;
}

/** A board seq, or 0 when the value cannot name a post. Never floored: 2.5 would open post 2. */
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
      <Text accessibilityRole="link" style={{ fontWeight: "700" }} onPress={() => links.onMember(waiting.on)} {...pressKey("Enter", () => links.onMember(waiting.on))}>
        @{waiting.on}
      </Text>
      {seq > 0 && (
        <>
          {" "}
          since{" "}
          <Text accessibilityRole="link" style={{ textDecorationLine: "underline" }} onPress={() => links.onRef(seq)} {...pressKey("Enter", () => links.onRef(seq))}>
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
      <View style={{ alignItems: "flex-end", marginLeft: 8, maxWidth: "45%" }}>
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
              accessibilityLabel={`${o}${flagsLabel(owner?.needsYou === true, Boolean(owner?.alert))}, show posts`}
              onPress={() => links.onMember(o)}
              style={{ flexDirection: "row", alignItems: "center", maxWidth: "100%", paddingHorizontal: 6, paddingVertical: 2, borderRadius: 12, backgroundColor: colors.surface2, marginBottom: 2 }}
            >
              <Character
                art={art}
                colors={colors}
                name={o}
                coordinator={coordinator}
                state={owner?.state ?? null}
                needsYou={owner?.needsYou}
                alert={Boolean(owner?.alert)}
                height={OWNER_H}
                listed
              />
              <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 12, marginLeft: 4, flexShrink: 1 }}>{o}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}, (prev, next) => prev.colors === next.colors && prev.art === next.art && prev.coordinator === next.coordinator && prev.byName === next.byName && prev.task === next.task && linksHandlersEqual(prev.links, next.links));

/** "N of M tasks done" over all tasks, and the shown tasks a page at a time. */
const Tasks = memo(function Tasks({
  colors,
  art,
  coordinator,
  byName,
  tasks,
  done,
  stopped,
  total,
  links,
}: {
  colors: Colors;
  art: Art;
  coordinator: string;
  byName: ReadonlyMap<string, Member>;
  tasks: readonly Task[];
  done: number;
  stopped: number;
  total: number;
  links: OverviewLinks;
}) {
  const headerDone = shownCount(done);
  const headerStopped = shownCount(stopped);
  const headerTotal = shownCount(total);
  const [open, setOpen] = useState(tasks.length <= TASKS_OPEN_MAX);
  const [shown, setShown] = useState(TASKS_PAGE);
  if (tasks.length === 0) return null;
  const visibleCount = shown > 0 ? Math.min(shown, tasks.length) : 0;
  return (
    <View style={{ marginTop: 12, borderRadius: 8, backgroundColor: colors.surface1, paddingHorizontal: 12 }}>
      <Pressable
        accessibilityRole="button"
        aria-expanded={open}
        onPress={() => setOpen((v) => !v)}
        style={{ flexDirection: "row", alignItems: "center", paddingVertical: 10 }}
      >
        <Text style={{ color: colors.foreground, flex: 1 }}>
          <Text style={{ fontWeight: "700" }}>
            {headerDone} of {headerTotal}
          </Text>{" "}
          tasks done
          {headerStopped > 0 ? ` · ${headerStopped} stopped` : ""}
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
  members,
  coordinator,
  closed,
  who,
  setWho,
}: {
  colors: Colors;
  art: Art;
  members: Swarm["members"];
  coordinator: string;
  closed: boolean;
  who: string | null;
  setWho: (name: string | null) => void;
}) {
  const { lead, crew } = useMemo(() => leadAndCrew(members, coordinator), [members, coordinator]);
  const [crewShown, setCrewShown] = useState(MEMBERS_PAGE);
  const crewVisible = crewShown > 0 ? Math.min(crewShown, crew.length) : 0;
  // needsYou before "Done" and "Working": a Paseo agent waiting on a permission still reports itself running, and
  // a non-running one could still hold a pending permission after [done].
  const leadStatus = lead?.needsYou && lead.state !== "killed"
    ? "Needs you"
    : closed
      ? "Done"
      : lead?.state === "killed"
        ? "Retired"
        : lead?.state === "working"
          ? "Working"
          : "Waiting";
  return (
    <Section colors={colors} title="The team">
      <Card colors={colors}>
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <Character
            art={art}
            colors={colors}
            name={coordinator}
            coordinator={coordinator}
            state={closed ? "done" : (lead?.state ?? null)}
            needsYou={lead?.needsYou}
            alert={Boolean(lead?.alert)}
            height={LEAD_H}
          />
          <View style={{ marginLeft: 12, flex: 1 }}>
            <Text style={{ color: colors.foreground, fontWeight: "700" }}>@{coordinator}</Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>Coordinator · {leadStatus}</Text>
          </View>
        </View>
      </Card>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Pressable
          accessibilityRole="button"
          {...pressedState(who === null)}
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
              accessibilityLabel={`${m.name}, ${closed ? "done" : STATE_LABEL[m.state]}${flagsLabel(m.needsYou, m.alert !== null)}, show tasks`}
              {...pressedState(on)}
              onPress={() => setWho(on ? null : m.name)}
              style={{ padding: 6, borderRadius: 8, borderWidth: 2, borderColor: on ? colors.accent : "transparent", alignItems: "center", width: 76 }}
            >
              <Character
                art={art}
                colors={colors}
                name={m.name}
                coordinator={coordinator}
                state={closed ? "done" : m.state}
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
}, teamPropsEqual);

/** Members needing the user or raising an alert: agy's system alerts, shown with or without a narrator. */
const Alerts = memo(function Alerts({ colors, art, members, coordinator, links }: { colors: Colors; art: Art; members: Swarm["members"]; coordinator: string; links: OverviewLinks }) {
  const hits = useMemo(() => members.filter((m) => m.state !== "killed" && (m.needsYou || m.alert)), [members]);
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
                coordinator={coordinator}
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
                {saysLine(m) !== "" && (
                  <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: 13, marginTop: 2 }}>
                    {saysLine(m)}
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
}, alertsPropsEqual);

/** agy's narrator status words, from the narrator member's state. */
const NARRATOR_STATE: Record<Swarm["members"][number]["state"], string> = { working: "updating", waiting: "watching", killed: "stopped" };

/** Over the narrator's page, as agy shows it: who wrote it, whether it is current, and that a model wrote it. */
const PageStatus = memo(function PageStatus({ colors, overview: view, head, narrator }: { colors: Colors; overview: Swarm["overview"]; head: number; narrator: Member | undefined }) {
  if (!view) return null;
  // 0 when the view does not say how far it has read.
  const asOf = exactSeq(view.asOfSeq);
  const behind = head - asOf;
  return (
    <Text style={{ color: colors.foregroundMuted, fontSize: 12, marginTop: 12 }}>
      {narrator ? `@${narrator.name} ${NARRATOR_STATE[narrator.state]} · ` : ""}
      {asOf > 0 ? `read #${asOf} of ${head} · ` : ""}
      {view.updatedAt ? `updated ${fmtTime(view.updatedAt)} · ` : ""}
      {asOf > 0 && behind > 0 ? `${behind} newer post${behind === 1 ? "" : "s"} · ` : ""}
      narrator's page, written by a model
    </Text>
  );
}, pageStatusPropsEqual);

/** Phase, goal, headline and how current the narration is; or, without a narrator, where this page comes from. */
const Header = memo(function Header({
  colors,
  overview: view,
  goal,
  closed,
  plan,
  head,
}: {
  colors: Colors;
  overview: Swarm["overview"];
  goal: BoardModel["goal"];
  closed: boolean;
  plan: Swarm["plan"];
  head: number;
}) {
  const asOf = view ? exactSeq(view.asOfSeq) : 0;
  const behind = view ? head - asOf : 0;
  const phaseIndex = view?.phase ? shownCount(view.phase.index) : 0;
  const phaseTotal = view?.phase ? shownCount(view.phase.total) : 0;
  const phasePct = pctOf(phaseIndex, phaseTotal);
  return (
    <>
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
      {goal && (
        <>
          <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontWeight: "700" }}>GOAL</Text>
          <Text style={{ color: colors.foreground, fontWeight: "700", fontSize: 17 }}>{goal.title}</Text>
          {goal.line !== "" && <Text style={{ color: colors.foregroundMuted, marginTop: 2 }}>{goal.line}</Text>}
        </>
      )}
      {view ? (
        <>
          {view.headline !== "" && <Text style={{ color: colors.foreground, marginTop: 10, fontSize: 15 }}>{view.headline}</Text>}
          {view.runningSummary !== "" && <Text style={{ color: colors.foregroundMuted, marginTop: 6 }}>{view.runningSummary}</Text>}
          <Text style={{ color: colors.foregroundMuted, fontSize: 12, marginTop: 6 }}>
            {asOf > 0 ? `Narrated as of #${asOf}` : "Narrated"}
            {view.updatedAt ? ` · ${fmtTime(view.updatedAt)}` : ""}
            {asOf > 0 && behind > 0 ? ` · ${behind} newer post${behind === 1 ? "" : "s"} on the board` : ""}
          </Text>
          {view.feedbackAck !== "" && (
            <View style={{ marginTop: 10 }}>
              <Card colors={colors} edge={colors.accent}>
                <Text style={{ color: colors.foreground, fontSize: 13 }}>{view.feedbackAck}</Text>
              </Card>
            </View>
          )}
        </>
      ) : (
        <Text style={{ color: colors.foregroundMuted, fontSize: 13, marginTop: goal ? 8 : 0 }}>
          No narrator view to show, so tasks are read off the board
          {plan ? " and the coordinator's plan.json" : ""}: one per member, named by its brief.
          {closed ? " The coordinator closed the swarm with [done]." : ""}
        </Text>
      )}
    </>
  );
}, headerPropsEqual);

interface OverviewProps {
  readonly colors: Colors;
  readonly art: Art;
  readonly swarm: Swarm;
  readonly model: BoardModel;
  readonly links: OverviewLinks;
}

/** Compares the handlers, not the `links` wrapper. */
export function overviewPropsEqual(prev: OverviewProps, next: OverviewProps): boolean {
  return (
    prev.colors === next.colors &&
    prev.art === next.art &&
    prev.swarm === next.swarm &&
    prev.model === next.model &&
    linksHandlersEqual(prev.links, next.links)
  );
}

function OverviewBody({ colors, art, swarm, model, links }: OverviewProps) {
  const [who, setWho] = useState<string | null>(null);
  const [mode, setMode] = useState<"page" | "summary">("page");
  const [failed, setFailed] = useState<{ page: string; reason: string } | null>(null);
  const view = swarm.overview;
  const page = swarm.narratorPage;
  const pageFailed = failed !== null && failed.page === page;
  const showPage = Boolean(view && page) && !pageFailed && mode === "page";
  const onAction = useCallback((a: ViewAction) => runAction(a, links), [links]);
  const onFail = useCallback((reason: string) => setFailed({ page: page ?? "", reason }), [page]);
  const head = useMemo(() => boardHead(swarm), [swarm.posts, swarm.controls]);
  const narrator = useMemo(() => narratorOf(swarm.members), [swarm.members]);
  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, paddingBottom: 32 }}>
      {view && page && !pageFailed && (
        <View accessibilityRole="tablist" style={{ flexDirection: "row", gap: 6, marginBottom: 12 }}>
          <Chip colors={colors} label="Narrator's page" tab on={mode === "page"} onPress={() => setMode("page")} />
          <Chip colors={colors} label="Summary" tab on={mode === "summary"} onPress={() => setMode("summary")} />
        </View>
      )}
      {view && page && pageFailed && (
        <Card colors={colors} edge={colors.statusWarning}>
          <Text style={{ color: colors.foreground, fontSize: 13 }}>The narrator's page failed ({failed?.reason}); showing the summary.</Text>
        </Card>
      )}
      {view?.stale && (
        <Card colors={colors} edge={colors.statusWarning}>
          <Text style={{ color: colors.foreground, fontSize: 13 }}>The narrator's latest view could not be read; showing its last good version.</Text>
        </Card>
      )}
      {showPage ? (
        <>
          <Alerts colors={colors} art={art} members={swarm.members} coordinator={swarm.coordinator} links={links} />
          <PageStatus colors={colors} overview={view} head={head} narrator={narrator} />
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
}

/** Keyed by swarm: one screen can be retargeted to another swarm, whose filter, page mode and folds are its own. */
export const Overview = memo(function Overview(props: OverviewProps) {
  return <OverviewBody key={props.swarm.id} {...props} />;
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
  const stoppedTasks = useMemo(() => model.tasks.reduce((n, t) => n + (t.state === "stopped" ? 1 : 0), 0), [model.tasks]);
  const threads = useMemo(() => shownThreads(model.threads, who), [model.threads, who]);
  const { done, latest } = useMemo(
    () => (view ? { done: EMPTY_POSTS, latest: undefined } : doneAndLatest(swarm.posts, swarm.coordinator)),
    [view, swarm.posts, swarm.coordinator],
  );
  const latestSeq = latest ? exactSeq(latest.seq) : 0;
  const [threadsShown, setThreadsShown] = useState(THREADS_PAGE);
  const visibleThreads = threadsShown > 0 ? Math.min(threadsShown, threads.length) : 0;
  // One reveal counter for attention, milestones and risks.
  const [viewShown, setViewShown] = useState(VIEW_PAGE);
  const viewBound = viewShown > 0 ? viewShown : 0;
  const attentionVisible = view ? Math.min(viewBound, view.attention.length) : 0;
  const milestonesVisible = view ? Math.min(viewBound, view.milestones.length) : 0;
  const risksVisible = view ? Math.min(viewBound, view.risks.length) : 0;
  return (
    <>
      <Header colors={colors} overview={view} goal={model.goal} closed={model.closed} plan={swarm.plan} head={head} />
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
      <Alerts colors={colors} art={art} members={swarm.members} coordinator={swarm.coordinator} links={links} />
      {view && view.attention.length > 0 && (
        <Section colors={colors} title="Needs attention" count={view.attention.length}>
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
      <Tasks key={who ?? ""} colors={colors} art={art} coordinator={swarm.coordinator} byName={byName} tasks={shownTasks.shown} done={shownTasks.done} stopped={stoppedTasks} total={model.tasks.length} links={links} />
      {threads.length > 0 && (
        <Section colors={colors} title="Threads" count={threads.length}>
          {Array.from({ length: visibleThreads }, (_, i) => {
            const t = threads[i]!;
            return (
            <Card key={t.id} colors={colors}>
              <View style={{ marginBottom: 6 }}>
                <View style={{ flexDirection: "row", alignItems: "center" }}>
                  <Text style={{ color: colors.foreground, fontWeight: "700", flex: 1 }}>{t.title}</Text>
                  <Progress colors={colors} done={t.done} total={t.tasks.length} />
                </View>
                {t.goal !== "" && <Text style={{ color: colors.foregroundMuted, fontSize: 13, marginTop: 2 }}>{t.goal}</Text>}
                {t.now !== "" && (
                  <Text style={{ color: colors.foreground, fontSize: 13, marginTop: 4 }}>
                    <Text style={{ color: colors.foregroundMuted }}>Now: </Text>
                    {t.now}
                  </Text>
                )}
              </View>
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
        <Section colors={colors} title="Last finished on the board">
          {done.map((p) => {
            const seq = exactSeq(p.seq);
            return seq > 0 ? (
            <Pressable key={seq} accessibilityRole="button" onPress={() => links.onRef(seq)}>
              <Card colors={colors} edge={saysFailed(p.text) ? colors.statusDanger : colors.statusSuccess}>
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
      <Team colors={colors} art={art} members={swarm.members} coordinator={swarm.coordinator} closed={model.closed} who={who} setWho={setWho} />
    </>
  );
}
