import { expect, mock, test } from "bun:test";
import * as React from "react";
import { QueryClient } from "@tanstack/react-query";
import { pluginClientStub, pluginUiStub, reactNativeStub } from "./scratch";
import type { Member, Post, Swarm } from "../shared/swarm";
import { type BoardModel, boardModel } from "../shared/tasks";
import type { Colors } from "../client/bits";
import { CHARACTERS } from "../shared/cast";

// Run by tests/ui.test.ts. No React renderer is installed, so `mount` below
// draws a tree with a small hook dispatcher: state, refs, memos and effects,
// without memo bailouts.
mock.module("react-native", () => reactNativeStub);
let rpc: (input: unknown) => Promise<unknown> = async () => ({});
mock.module("@getpaseo/plugin/client", () => ({
  ...pluginClientStub,
  useRpc: () => (input: unknown) => rpc(input),
  useActionScope: () => actionScope,
  useSubscription: (contract: { name: string }, input: unknown) => sub(contract, input),
}));
let actionScope: object | null = null;
let sub: (contract: { name: string }, input: unknown) => { status: string; error?: Error } = () => ({ status: "closed" });
mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
const { Board } = await import("../client/board");
const { Graph } = await import("../client/graph");
const { startMessage } = await import("../client/messages");
const { Members } = await import("../client/members");
const { Overview } = await import("../client/overview");
const { FileCard, Raw } = await import("../client/raw");
const { SwarmListScreen, SwarmScreen } = await import("../client/screens");

type Props = Record<string, any>;
interface Node {
  readonly type: string;
  readonly props: Props;
  readonly kids: (Node | string)[];
}
interface Slot {
  value?: any;
  deps?: readonly unknown[] | undefined;
  cleanup?: (() => void) | void;
}

const HOSTS = new Set(["View", "Text", "Pressable", "ScrollView", "TextInput", "Image", "FlatList", "HtmlFrame"]);
const internals = (React as Props).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
const queryClient = new QueryClient();

function mount(first: React.ReactElement) {
  let element = first;
  const store = new Map<string, Slot[]>();
  let live = new Set<string>();
  let effects: (() => void)[] = [];
  let dirty = false;
  const changed = (a: readonly unknown[] | undefined, b: readonly unknown[] | undefined) => {
    if (a === undefined || b === undefined) return true;
    expect(b.length, "a hook's dependency list changed length").toBe(a.length);
    return a.some((v, i) => !Object.is(v, b[i]));
  };

  const call = (path: string, fn: (p: Props) => unknown, props: Props): unknown => {
    live.add(path);
    const slots = store.get(path) ?? [];
    store.set(path, slots);
    let at = 0;
    const slot = () => (slots[at++] ??= {});
    const memo = (make: () => unknown, deps?: readonly unknown[]) => {
      const s = slot();
      if (changed(s.deps, deps)) Object.assign(s, { value: make(), deps });
      return s.value;
    };
    const effect = (run: () => (() => void) | void, deps?: readonly unknown[]) => {
      const s = slot();
      if (!changed(s.deps, deps)) return;
      s.deps = deps;
      effects.push(() => {
        s.cleanup?.();
        s.cleanup = run();
      });
    };
    const prev = internals.H;
    internals.H = {
      useState: (init: unknown) => {
        const s = slot();
        if (!("value" in s)) s.value = typeof init === "function" ? init() : init;
        s.deps ??= [
          (next: unknown) => {
            const value = typeof next === "function" ? next(s.value) : next;
            if (Object.is(value, s.value)) return;
            s.value = value;
            dirty = true;
          },
        ];
        return [s.value, s.deps[0]];
      },
      useRef: (init: unknown) => memo(() => ({ current: init }), []),
      useMemo: memo,
      useCallback: (f: unknown, deps?: readonly unknown[]) => memo(() => f, deps),
      useContext: (c: { _currentValue: unknown }) => c._currentValue ?? queryClient,
      useEffect: effect,
      useLayoutEffect: effect,
      useSyncExternalStore: (_sub: unknown, get: () => unknown) => (slot(), get()),
      useDebugValue: () => {},
    };
    try {
      return fn(props);
    } finally {
      internals.H = prev;
    }
  };

  const expand = (n: unknown, path: string): (Node | string)[] => {
    if (n === null || n === undefined || typeof n === "boolean") return [];
    if (typeof n === "string" || typeof n === "number") return [String(n)];
    if (Array.isArray(n)) {
      const keys = n.map((k) => k?.key).filter((k) => k !== null && k !== undefined);
      expect(new Set(keys).size, `duplicate React keys at ${path}: ${keys.join(" ")}`).toBe(keys.length);
      return n.flatMap((k, i) => expand(k, `${path}/${k?.key ?? i}`));
    }
    const el = n as { type: any; key: string | null; props: Props };
    if (el.type === React.Fragment) return expand(el.props.children, `${path}/f`);
    if (el.type._currentValue !== undefined) {
      const outer = el.type._currentValue;
      el.type._currentValue = el.props.value;
      try {
        return expand(el.props.children, `${path}/f`);
      } finally {
        el.type._currentValue = outer;
      }
    }
    const fn = typeof el.type === "function" ? el.type : el.type.type;
    const here = `${path}/${el.key ?? ""}<${fn.name}>`;
    if (!HOSTS.has(fn.name)) return expand(call(here, fn, el.props), here);
    const kids =
      fn.name === "FlatList"
        ? [el.props.ListHeaderComponent, ...el.props.data.map((item: unknown, index: number) => el.props.renderItem({ item, index })), el.props.ListFooterComponent]
        : el.props.children;
    return [{ type: fn.name, props: el.props, kids: expand(kids, here) }];
  };

  let tree: (Node | string)[] = [];
  const draw = () => {
    for (let pass = 0; ; pass++) {
      if (pass > 20) throw new Error("render did not settle");
      dirty = false;
      live = new Set();
      tree = expand(element, "");
      for (const path of [...store.keys()]) {
        if (live.has(path)) continue;
        for (const s of store.get(path)!) s.cleanup?.();
        store.delete(path);
      }
      if (dirty) continue;
      const run = effects;
      effects = [];
      for (const e of run) e();
      if (!dirty) return;
    }
  };
  const all = (): Node[] => {
    const out: Node[] = [];
    const walk = (ns: readonly (Node | string)[]) => {
      for (const n of ns) if (typeof n !== "string") { out.push(n); walk(n.kids); }
    };
    walk(tree);
    return out;
  };
  draw();
  return {
    all,
    get: (what: (n: Node) => boolean): Node => {
      const hit = all().find(what);
      if (!hit) throw new Error(`no such node in: ${text(tree)}`);
      return hit;
    },
    has: (what: (n: Node) => boolean) => all().some(what),
    act: (run: () => void) => { run(); draw(); },
    update: (next: React.ReactElement) => { element = next; draw(); },
    text: () => text(tree),
    unmount: () => { for (const slots of store.values()) for (const s of slots) s.cleanup?.(); },
  };
}
const text = (ns: readonly (Node | string)[]): string => ns.map((n) => (typeof n === "string" ? n : text(n.kids))).join("");
const labeled = (label: string) => (n: Node) => n.props.accessibilityLabel === label;
const pressable = (label: string) => (n: Node) => n.type === "Pressable" && text(n.kids) === label;

const colors = { accent: "#a" } as Colors;
const member = (name: string, over: Partial<Member> = {}): Member => ({
  name, role: "worker", model: "m1", state: "waiting", last: "", agentId: null, provider: "claude", native: false,
  needsYou: false, support: false, alert: null, activity: "", unread: null, channels: null, ...over,
});
const post = (seq: number, from: string, over: Partial<Post> = {}): Post => ({
  seq, from, to: [], all: false, via: [], text: `post ${seq}`, brief: false, channel: "", time: "2026-01-01T00:00:00Z", ...over,
});
const model = (over: Partial<BoardModel> = {}): BoardModel => ({
  closed: false, goal: null, tasks: [], threads: [], titles: new Map(), waiting: new Map(), ...over,
});
const swarmOf = (over: Partial<Swarm> = {}): Swarm => ({
  id: "s1", coordinator: "lead", members: [member("lead"), member("w1")], posts: [], controls: [], overview: null, plan: null, narratorPage: null, canSend: true, ...over,
} as Swarm);
const links = { onRef: () => {}, onMember: () => {}, onOpenConv: () => {}, onFile: () => {}, onFeedback: null };

const graph = (over: Props = {}) =>
  React.createElement(Graph, {
    swarmId: "s1", colors, art: undefined, coordinator: "lead", members: [member("lead"), member("w1")],
    posts: Array.from({ length: 10 }, (_, i) => post(i + 1, i % 2 ? "w1" : "lead")), model: model(), onFocus: () => {}, ...over,
  });
const board = (over: Props = {}) =>
  React.createElement(Board, {
    colors, art: undefined, swarmId: "s1", coordinator: "lead", members: [member("lead"), member("w1")],
    posts: [post(1, "lead"), post(2, "w1")], controls: [], canSend: true, compose: null, exchange: null,
    focus: null, setFocus: () => {}, peek: null, setPeek: () => {}, newAfter: null, ...over,
  });

test("Graph: a press on the replay track scrubs on web, where the event is a click with offsetX", () => {
  const ui = mount(graph());
  const track = () => ui.get((n) => n.props.accessibilityRole === "adjustable");
  ui.act(() => track().props.onLayout({ nativeEvent: { layout: { width: 100 } } }));
  ui.act(() => track().props.onPress({ nativeEvent: { offsetX: 40 } }));
  expect(ui.text()).toContain("4 posts");
  ui.act(() => track().props.onPress({ nativeEvent: { locationX: 70 } }));
  expect(ui.text()).toContain("7 posts");
  // A keyboard activation carries no position and must not jump the replay to live.
  ui.act(() => track().props.onPress({ nativeEvent: { key: "Enter" } }));
  expect(ui.text()).toContain("7 posts");
  ui.unmount();
});

test("Graph: the replay track is a slider with a value and screen-reader steps", () => {
  const ui = mount(graph());
  const track = () => ui.get((n) => n.props.accessibilityRole === "adjustable").props;
  expect([track()["aria-valuemin"], track()["aria-valuenow"], track()["aria-valuemax"]]).toEqual([0, 10, 10]);
  expect(track().accessibilityActions.map((a: { name: string }) => a.name)).toEqual(["increment", "decrement"]);
  ui.act(() => track().onAccessibilityAction({ nativeEvent: { actionName: "decrement" } }));
  expect(track()["aria-valuenow"]).toBe(9);
  ui.act(() => track().onAccessibilityAction({ nativeEvent: { actionName: "increment" } }));
  expect(track()["aria-valuenow"]).toBe(10);
  ui.unmount();
});

test("Graph: a sender outside the roster is not called inactive", () => {
  const ui = mount(graph({ posts: [post(1, "you", { to: ["lead"] }), post(2, "lead")] }));
  ui.act(() => ui.get(pressable("Mentions")).props.onPress());
  ui.act(() => ui.get((n) => n.props.style?.margin === 8 && n.props.onLayout).props.onLayout({ nativeEvent: { layout: { width: 800 } } }));
  expect(ui.has(labeled("you, show posts"))).toBe(true);
  ui.unmount();
});

test("Graph: a member's status bubble and wait are in its spoken label", () => {
  const members = [member("lead"), member("w1", { needsYou: true, alert: "stuck" })];
  const ui = mount(graph({ members, model: model({ waiting: new Map([["w1", { on: "lead", seq: 2 }]]) }) }));
  expect(ui.has(labeled("w1, waiting, needs you, alert, waiting on lead, show posts"))).toBe(true);
  ui.act(() => ui.get(pressable("Mentions")).props.onPress());
  ui.act(() => ui.get((n) => n.props.style?.margin === 8 && n.props.onLayout).props.onLayout({ nativeEvent: { layout: { width: 800 } } }));
  expect(ui.has(labeled("w1, waiting, needs you, alert, waiting on lead, show posts"))).toBe(true);
  ui.unmount();
});

test("Graph: one @all post is spoken in the singular", () => {
  const ui = mount(graph({ posts: [post(1, "lead", { all: true }), post(2, "w1", { all: true }), post(3, "w1", { all: true })] }));
  ui.act(() => ui.get(pressable("Mentions")).props.onPress());
  ui.act(() => ui.get((n) => n.props.style?.margin === 8 && n.props.onLayout).props.onLayout({ nativeEvent: { layout: { width: 800 } } }));
  expect(ui.has(labeled("lead, waiting, 1 @all post, show posts"))).toBe(true);
  expect(ui.has(labeled("w1, waiting, 2 @all posts, show posts"))).toBe(true);
  ui.unmount();
});

test("Graph: the pacing toggle keeps one label so off does not say Even pacing not pressed", () => {
  const ui = mount(graph({ posts: [post(1, "lead"), post(2, "w1")] }));
  expect(spoken(ui.get(pressable("Real-time gaps")))).toBe("button pressed=false");
  ui.act(() => ui.get(pressable("Real-time gaps")).props.onPress());
  expect(spoken(ui.get(pressable("Real-time gaps")))).toBe("button pressed=true");
  ui.unmount();
});

test("Board: the Latest button goes when a filter empties the list, and stays gone on the fresh list", () => {
  const ui = mount(board());
  const latest = labeled("Jump to latest post");
  ui.act(() => ui.get((n) => n.type === "FlatList").props.onScroll({ nativeEvent: { contentOffset: { y: 900 } } }));
  expect(ui.has(latest)).toBe(true);
  const search = () => ui.get(labeled("Search posts"));
  ui.act(() => search().props.onChangeText("nothing has this"));
  expect(ui.has((n) => n.type === "FlatList")).toBe(false);
  ui.act(() => search().props.onChangeText(""));
  expect(ui.has((n) => n.type === "FlatList")).toBe(true);
  expect(ui.has(latest)).toBe(false);
  ui.unmount();
});

test("Board: Latest is placed against the list, clear of the reply card, composer and keyboard", () => {
  const ui = mount(board({ exchange: { at: 1, text: "hi", reply: "a reply", error: null, working: false } }));
  ui.act(() => ui.get((n) => n.type === "FlatList").props.onScroll({ nativeEvent: { contentOffset: { y: 900 } } }));
  const pane = ui.all().filter((n) => n.kids.some((k) => typeof k !== "string" && k.props.accessibilityLabel === "Jump to latest post"));
  expect(pane).toHaveLength(1);
  expect(pane[0]!.kids.map((k) => (k as Node).type)).toEqual(["FlatList", "Pressable"]);
  ui.unmount();
});

test("Board: the filter panel scrolls, so a large roster cannot push the board off a phone", () => {
  const ui = mount(board({ posts: Array.from({ length: 60 }, (_, i) => post(i + 1, `member-${i}`)) }));
  ui.act(() => ui.get(pressable("Filters")).props.onPress());
  const panel = ui.get((n) => n.type === "ScrollView" && text(n.kids).includes("Hide"));
  expect(panel.props.style.maxHeight).toBeGreaterThan(0);
  expect(text(panel.kids)).toContain("@member-59");
  ui.unmount();
});

test("Board: a screen reader gets the coordinator's reply, not only the button's name", () => {
  const ui = mount(board({ exchange: { at: 1, text: "hi", reply: "all tests pass", error: null, working: false } }));
  const reply = () => ui.get((n) => n.type === "Pressable" && text(n.kids).includes("all tests pass")).props;
  expect(reply().accessibilityLabel).toBeUndefined();
  expect(reply()["aria-expanded"]).toBe(false);
  ui.act(() => reply().onPress());
  expect(reply()["aria-expanded"]).toBe(true);
  ui.unmount();
});

test("Board: a turn that failed after the coordinator took the message is not called undelivered", () => {
  const ui = mount(board({ exchange: { at: 1, text: "hi", reply: null, error: "agy stopped before replying", working: false } }));
  expect(ui.text()).toContain("No reply: agy stopped before replying");
  expect(ui.text()).not.toContain("Not delivered");
  ui.unmount();
});

test("Board: a reference to a channel change shows it, and one to an unread older post says so", () => {
  const over = { posts: [post(500, "lead"), post(502, "w1")], controls: [{ seq: 501, from: "lead", text: "created #release", time: "", channel: "" }] };
  const peek = (seq: number, more: Props = over) => {
    const ui = mount(board({ ...more, peek: seq }));
    const card = ui.get((n) => n.type === "View" && n.props.style?.flexShrink === 1 && n.props.style?.maxHeight === undefined && n.kids.some((k) => typeof k !== "string" && k.kids.some((c) => typeof c !== "string" && c.props.accessibilityLabel === `Close post ${seq}`)));
    ui.unmount();
    return text(card.kids);
  };
  expect(peek(501)).toContain("#501 @lead");
  expect(peek(501)).toContain("created #release");
  expect(peek(12)).toContain("#12 is older than the posts shown here");
  expect(peek(900)).toContain("#900 is not on this board");
  expect(peek(1, { posts: [], controls: [] })).toContain("#1 is not on this board");
});

test("Board and Overview: every tappable name and post number has a role, so web gives it keyboard focus", () => {
  const ui = mount(board());
  for (const n of ui.all()) if (n.props.onPress) expect(n.props.accessibilityRole, text(n.kids)).toBeTruthy();
  ui.unmount();
  const task = { id: "t1", title: "T", line: "", owners: ["w1"], state: "blocked", refs: [], progress: null, waiting: { on: "lead", seq: 3 } } as const;
  const over = mount(React.createElement(Overview, { colors, art: undefined, swarm: swarmOf(), model: model({ tasks: [task] }), links }));
  expect(over.text()).toContain("Waiting on @lead since #3");
  for (const n of over.all()) if (n.props.onPress) expect(n.props.accessibilityRole, text(n.kids)).toBeTruthy();
  over.unmount();
});

test("Members: the row's label says what the row shows", () => {
  const w1 = member("w1", { alert: "stuck", unread: 2, activity: "Run make", native: true, channels: ["release"] });
  const mon = member("mon", { support: true, role: "monitor", channels: ["*"] });
  const ui = mount(
    React.createElement(Members, {
      colors, art: undefined, coordinator: "lead", members: [member("lead"), w1, mon], posts: [post(1, "w1")], navigation: undefined,
      hostId: "h", onPosts: () => {}, onRef: () => {}, model: model({ titles: new Map([["w1", "Fix it"]]), waiting: new Map([["w1", { on: "lead", seq: 1 }]]) }),
    }),
  );
  expect(ui.has(labeled("w1, waiting, stuck, claude subagent, waiting on lead, 2 unread, #release, Fix it, m1, now: Run make"))).toBe(true);
  expect(ui.has(labeled("lead, waiting, coordinator, claude, worker, m1"))).toBe(true);
  expect(ui.has(labeled("mon, waiting, monitor, claude, all channels, monitor, m1"))).toBe(true);
  expect(ui.has((n) => text(n.kids) === "1 post")).toBe(true);
  ui.unmount();
});

test("Overview: a stopped member's spoken label says retired", () => {
  const swarm = swarmOf({ members: [member("lead"), member("w1", { state: "killed" })] });
  const ui = mount(React.createElement(Overview, { colors, art: undefined, swarm, model: model(), links }));
  expect(ui.has(labeled("w1, retired, show tasks"))).toBe(true);
  ui.unmount();
});

test("Overview: a member filter does not carry over to another swarm", () => {
  const tasks = (owner: string) => [{ id: owner, title: `Task of ${owner}`, line: "", owners: [owner], state: "active", refs: [], progress: null, waiting: null } as const];
  const draw = (id: string, owner: string) =>
    React.createElement(Overview, { colors, art: undefined, swarm: swarmOf({ id, members: [member("lead"), member(owner)] }), model: model({ tasks: tasks(owner) }), links });
  const ui = mount(draw("s1", "w1"));
  ui.act(() => ui.get(labeled("w1, waiting, show tasks")).props.onPress());
  expect(ui.text()).toContain("Tasks of @w1");
  ui.update(draw("s2", "x1"));
  expect(ui.text()).not.toContain("Tasks of @w1");
  expect(ui.text()).toContain("Task of x1");
  ui.unmount();
});

test("Overview and Members show what the coordinator asks, not its unrelated last post", () => {
  const swarm = swarmOf({ members: [member("lead", { needsYou: true, last: "All tests pass.", question: "Should I deploy now?" })] });
  const overview = mount(React.createElement(Overview, { colors, art: undefined, swarm, model: boardModel(swarm), links }));
  expect(overview.text()).toContain("asks: Should I deploy now?");
  expect(overview.text()).not.toContain("All tests pass.");
  overview.unmount();
  const members = mount(
    React.createElement(Members, { colors, art: undefined, coordinator: "lead", members: swarm.members, posts: [], navigation: undefined, hostId: "h", onPosts: () => {}, onRef: () => {}, model: boardModel(swarm) }),
  );
  expect(members.has(labeled("lead, waiting, needs you, coordinator, claude, worker, m1, asks: Should I deploy now?"))).toBe(true);
  expect(members.text()).not.toContain("All tests pass.");
  members.unmount();
});

test("Overview: the coordinator's status follows its alert bubble and its retirement", () => {
  const status = (lead: Partial<Member>, closed = false) => {
    const ui = mount(React.createElement(Overview, { colors, art: undefined, swarm: swarmOf({ members: [member("lead", lead)] }), model: model({ closed }), links }));
    const line = ui.get((n) => n.type === "Text" && text(n.kids).startsWith("Coordinator · "));
    ui.unmount();
    return text(line.kids);
  };
  // A Paseo agent waiting on a permission still reports status "running".
  expect(status({ state: "working", needsYou: true })).toBe("Coordinator · Needs you");
  expect(status({ state: "working" })).toBe("Coordinator · Working");
  expect(status({ state: "killed" })).toBe("Coordinator · Retired");
  // A non-running Paseo coordinator that still holds a pending permission after [done].
  expect(status({ needsYou: true }, true)).toBe("Coordinator · Needs you");
  expect(status({}, true)).toBe("Coordinator · Done");
});

test("Overview: the done posts carry no count, since only the last eight are listed", () => {
  const posts = Array.from({ length: 12 }, (_, i) => post(i + 1, "w1", { text: "[done] step" }));
  const ui = mount(React.createElement(Overview, { colors, art: undefined, swarm: swarmOf({ posts }), model: model(), links }));
  const heading = ui.get((n) => n.props.accessibilityRole === "header" && text(n.kids).includes("ON THE BOARD"));
  expect(text(heading.kids)).toBe("LAST FINISHED ON THE BOARD");
  ui.unmount();
});

test("Overview: a stale narrator view is named over the narrator's page and over the summary", () => {
  const view = {
    headline: "", runningSummary: "", feedbackAck: "", phase: null, goal: null, stale: true, updatedAt: "", asOfSeq: 2, workstreams: [], threads: [], milestones: [], risks: [], attention: [],
  } as unknown as Swarm["overview"];
  const ui = mount(React.createElement(Overview, { colors, art: undefined, swarm: swarmOf({ overview: view, narratorPage: "<p>hi</p>" }), model: model(), links }));
  const note = "The narrator's latest view could not be read; showing its last good version.";
  expect(ui.has((n) => n.type === "HtmlFrame")).toBe(true);
  expect(ui.text().split(note)).toHaveLength(2);
  ui.act(() => ui.get(pressable("Summary")).props.onPress());
  expect(ui.has((n) => n.type === "HtmlFrame")).toBe(false);
  expect(ui.text().split(note)).toHaveLength(2);
  ui.unmount();
});

test("Overview: a view that does not say how far it has read claims no position", () => {
  const draw = (asOfSeq: number, page: string | null) => {
    const view = {
      headline: "", runningSummary: "", feedbackAck: "", phase: null, goal: null, stale: false, updatedAt: "", asOfSeq, workstreams: [], threads: [], milestones: [], risks: [], attention: [],
    } as unknown as Swarm["overview"];
    const ui = mount(React.createElement(Overview, { colors, art: undefined, swarm: swarmOf({ overview: view, narratorPage: page, posts: [post(1, "lead"), post(2, "w1")] }), model: model(), links }));
    ui.unmount();
    return ui.text();
  };
  expect(draw(1, null)).toContain("Narrated as of #1 · 1 newer post on the board");
  expect(draw(1, "<p>hi</p>")).toContain("read #1 of 2 · 1 newer post · narrator's page, written by a model");
  for (const page of [null, "<p>hi</p>"]) {
    expect(draw(0, page)).not.toContain("#0");
    expect(draw(0, page)).not.toContain("newer post");
  }
});

test("Overview: a native subagent that failed is not a done task, and its post is not marked as a success", () => {
  const swarm = swarmOf({
    members: [member("lead"), member("w1", { state: "killed", native: true }), member("w2", { state: "killed", native: true })],
    posts: [post(1, "w1", { to: ["lead"], text: "[failed] out of memory" }), post(2, "w2", { to: ["lead"], text: "[completed] built" })],
  });
  const palette = { statusDanger: "red", statusSuccess: "green" } as Colors;
  const ui = mount(React.createElement(Overview, { colors: palette, art: undefined, swarm, model: boardModel(swarm), links }));
  expect(ui.text()).toContain("1 of 2 tasks done");
  expect(ui.has(labeled("failed"))).toBe(true);
  const edge = (seq: number) => ui.get((n) => n.type === "View" && n.props.style?.borderLeftWidth === 3 && text(n.kids).startsWith(`#${seq} `)).props.style.borderLeftColor;
  expect(edge(1)).toBe("red");
  expect(edge(2)).toBe("green");
  ui.unmount();
});

test("Overview: a native subagent cut off before it reported is not a done task", () => {
  const swarm = swarmOf({
    members: [member("lead"), member("w1", { state: "killed", native: true })],
    posts: [post(1, "lead", { to: ["w1"], text: "build it", brief: true })],
  });
  const ui = mount(React.createElement(Overview, { colors, art: undefined, swarm, model: boardModel(swarm), links }));
  expect(ui.text()).toContain("0 of 1 tasks done");
  expect(ui.has(labeled("failed"))).toBe(true);
  ui.unmount();
});

test("Overview: a killed member before posting counts as stopped, not done", () => {
  const swarm = swarmOf({
    members: [member("lead"), member("w1", { state: "killed" }), member("w2", { state: "killed" })],
    posts: [post(1, "lead", { to: ["w1"], text: "build it", brief: true }), post(2, "w2", { to: ["lead"], text: "[done] built" })],
  });
  const ui = mount(React.createElement(Overview, { colors, art: undefined, swarm, model: boardModel(swarm), links }));
  expect(ui.text()).toContain("1 of 2 tasks done · 1 stopped");
  expect(ui.has(labeled("stopped"))).toBe(true);
  expect(ui.text()).toContain("■");
  ui.unmount();
});

test("Graph: a thread's card has the Working color only while one of its owners works", () => {
  const palette = { statusSuccess: "green", statusWarning: "amber", foregroundMuted: "grey" } as Colors;
  const border = (state: Member["state"], task: "active" | "failed" | "done", owner = "w1") => {
    const tasks = [{ id: "t1", title: "T", line: "", owners: [owner], state: task, refs: [], progress: null, waiting: null }] as const;
    const members = ["lead", "w1"].map((n) => member(n, { state: n === owner ? state : "waiting" }));
    const ui = mount(graph({ colors: palette, members, model: model({ tasks, threads: [{ id: "h1", title: "Build thread", goal: "", now: "", tasks }] }) }));
    const card = ui.get((n) => n.props.style?.borderWidth === 2 && text(n.kids).startsWith("Build thread"));
    ui.unmount();
    return card.props.style.borderColor;
  };
  expect(border("working", "active")).toBe("green");
  expect(border("working", "active", "lead")).toBe("green");
  expect(border("waiting", "failed")).toBe("amber");
  expect(border("killed", "failed")).toBe("grey");
  expect(border("working", "done")).toBe("grey");
});

test("Graph: a narrator or monitor owner does not color a thread card", () => {
  const palette = { statusSuccess: "green", statusWarning: "amber", foregroundMuted: "grey" } as Colors;
  const border = (supportState: Member["state"], extraOwners: readonly string[] = []) => {
    const tasks = [{ id: "t1", title: "T", line: "", owners: ["narrator", ...extraOwners], state: "active", refs: [], progress: null, waiting: null }] as const;
    const members = [member("lead"), member("w1", { state: "killed" }), member("narrator", { state: supportState, support: true, role: "narrator" })];
    const ui = mount(graph({ colors: palette, members, model: model({ tasks, threads: [{ id: "h1", title: "Build thread", goal: "", now: "", tasks }] }) }));
    const card = ui.get((n) => n.props.style?.borderWidth === 2 && text(n.kids).startsWith("Build thread"));
    ui.unmount();
    return card.props.style.borderColor;
  };
  expect(border("working")).toBe("grey");
  expect(border("waiting")).toBe("grey");
  expect(border("working", ["w1"])).toBe("grey");
});

test("Graph: the legend names only the lines the view draws", () => {
  const ui = mount(graph());
  expect(ui.text()).toContain("Waiting");
  // The accent line in Hive is the coordinator's card, not a message.
  expect(ui.text()).not.toContain("Message just sent");
  ui.act(() => ui.get(pressable("Mentions")).props.onPress());
  expect(ui.text()).toContain("Message just sent");
  expect(ui.text()).not.toContain("Waiting");
  ui.unmount();
});

test("Swarm: a kept reply without a swarm reads as loading until a live one says it is gone", () => {
  const items = new Map([["paseo-swarm:last:swarm.get:gone:h1", JSON.stringify({ swarm: null, exchange: null })]]);
  const g = globalThis as Props;
  const had = Object.getOwnPropertyDescriptor(g, "localStorage");
  Object.defineProperty(g, "localStorage", {
    configurable: true,
    value: { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v), removeItem: (k: string) => void items.delete(k) },
  });
  const props = { theme: { colors }, layout: { compact: false }, params: { id: "gone" }, host: { id: "h1" }, openScreen: () => {} } as Props;
  const ui = mount(React.createElement(SwarmScreen as React.FC<Props>, props));
  try {
    expect(ui.text()).toBe("Loading…");
    ui.act(() => queryClient.setQueryData(["swarm.get", "gone", "h1"], { swarm: null, exchange: null }));
    expect(ui.text()).toBe("Swarm not found.");
  } finally {
    ui.unmount();
    if (had) Object.defineProperty(g, "localStorage", had);
    else delete g.localStorage;
  }
});

test("Overview: a citation or action the narrator repeats keeps unique keys", () => {
  const view = {
    headline: "", runningSummary: "", feedbackAck: "", phase: null, stale: false, updatedAt: "", asOfSeq: 2, workstreams: [], milestones: [], risks: [],
    attention: [{
      id: "a1", kind: "decision", severity: "high", title: "Pick", why: "",
      refs: [{ seq: 2 }, { seq: 2 }, { member: "w1" }, { member: "w1" }],
      actions: [{ type: "board_post", target: 2, label: "Show" }, { type: "board_post", target: 2, label: "Open" }],
    }],
  } as unknown as Swarm["overview"];
  const ui = mount(React.createElement(Overview, { colors, art: undefined, swarm: swarmOf({ overview: view, posts: [post(1, "lead"), post(2, "w1")] }), model: model(), links }));
  expect(ui.all().filter(pressable("#2"))).toHaveLength(2);
  ui.unmount();
});

// react-native-web drops accessibilityState and reads only aria-*, so a state given the first way is never spoken there.
const spoken = (n: Node) => [n.props.accessibilityRole, ...["selected", "pressed", "expanded"].filter((k) => n.props[`aria-${k}`] !== undefined).map((k) => `${k}=${n.props[`aria-${k}`]}`)].join(" ");

test("Chips: tabs in a tablist are selected, toggles pressed, and a panel's button expanded", () => {
  const ui = mount(board({ posts: [post(1, "lead"), post(2, "w1", { channel: "release" })] }));
  const chip = (label: string) => spoken(ui.get(pressable(label)));
  expect(chip("All channels")).toBe("tab selected=true");
  expect(chip("#release")).toBe("tab selected=false");
  expect(chip("Filters")).toBe("button expanded=false");
  ui.act(() => ui.get(pressable("Filters")).props.onPress());
  expect(chip("Filters")).toBe("button expanded=true");
  expect(chip("@all")).toBe("button pressed=false");
  ui.act(() => ui.get(pressable("@all")).props.onPress());
  expect(chip("@all")).toBe("button pressed=true");
  // React Native has no aria-pressed.
  expect(ui.get(pressable("@all")).props.accessibilityState).toEqual({ selected: true });
  ui.unmount();

  const view = { headline: "", runningSummary: "", feedbackAck: "", phase: null, stale: false, updatedAt: "", asOfSeq: 1, attention: [], workstreams: [], threads: [], milestones: [], risks: [] } as unknown as Swarm["overview"];
  const over = mount(React.createElement(Overview, { colors, art: undefined, swarm: swarmOf({ overview: view, narratorPage: "<p>x</p>" }), model: model(), links }));
  over.act(() => over.get(pressable("Summary")).props.onPress());
  expect([spoken(over.get(pressable("Narrator's page"))), spoken(over.get(pressable("Summary")))]).toEqual(["tab selected=false", "tab selected=true"]);
  expect(spoken(over.get(labeled("w1, waiting, show tasks")))).toBe("button pressed=false");
  over.unmount();

  const hive = mount(graph());
  expect([spoken(hive.get(pressable("Hive"))), spoken(hive.get(pressable("Mentions")))]).toEqual(["button pressed=true", "button pressed=false"]);
  hive.unmount();
});

test("Every tablist holds only tabs", () => {
  const ui = mount(board({ posts: [post(1, "lead"), post(2, "w1", { channel: "release" })] }));
  for (const list of ui.all().filter((n) => n.props.accessibilityRole === "tablist"))
    for (const k of list.kids) expect((k as Node).props.accessibilityRole).toBe("tab");
  ui.unmount();
});

test("Raw and FileCard: two hosts do not share a cached file", () => {
  const raw = mount(React.createElement(Raw, { colors, hostId: "h1", swarmId: "s1" }));
  const card = mount(React.createElement(FileCard, { colors, hostId: "h1", swarmId: "s1", path: "/b/x.md", onClose: () => {} }));
  const keys = queryClient.getQueryCache().getAll().map((q) => q.queryKey);
  expect(keys).toContainEqual(["swarm.raw", "s1", "h1"]);
  expect(keys).toContainEqual(["swarm.file", "s1", "/b/x.md", "h1"]);
  raw.unmount();
  card.unmount();
});

test("Raw: a failed refresh keeps the file on screen", async () => {
  const key = ["swarm.raw", "s9", "h1"];
  queryClient.setQueryData(key, { files: [{ name: "a.json", text: "old text", truncated: false }] });
  await queryClient.fetchQuery({ queryKey: key, queryFn: () => Promise.reject(new Error("gone")), retry: false }).catch(() => {});
  const ui = mount(React.createElement(Raw, { colors, hostId: "h1", swarmId: "s9" }));
  expect(ui.text()).toContain("Could not refresh: gone");
  expect(ui.text()).toContain("old text");
  ui.unmount();
});

test("FileCard: a file that can no longer be read is not also described as cut", async () => {
  const key = ["swarm.file", "s9", "/b/big.log", "h1"];
  queryClient.setQueryData(key, { name: "big.log", text: "head", truncated: true });
  const draw = () => {
    const ui = mount(React.createElement(FileCard, { colors, hostId: "h1", swarmId: "s9", path: "/b/big.log", onClose: () => {} }));
    ui.unmount();
    return ui.text();
  };
  expect(draw()).toContain("showing only its start");
  await queryClient.fetchQuery({ queryKey: key, queryFn: () => Promise.reject(new Error("gone")), retry: false }).catch(() => {});
  expect(draw()).toContain("Could not read big.log: gone");
  expect(draw()).not.toContain("showing only its start");
});

test("Graph: the sheets hook keeps its dependency list when Mentions needs more characters", () => {
  const ui = mount(graph({ posts: [post(1, "lead"), post(2, "outside-reviewer")] }));
  ui.act(() => ui.get(pressable("Mentions")).props.onPress());
  ui.unmount();
});

test("Graph: one post is counted in the singular", () => {
  const ui = mount(graph({ posts: [post(1, "lead")] }));
  expect(ui.has((n) => text(n.kids) === "1 post")).toBe(true);
  ui.unmount();
});

// react-native-web focuses links, tabs and text buttons, but presses a tab only on Enter and the others only on click.
const keyDown = (n: Node, key: string, repeat = false) => n.props.onKeyDown?.({ key, repeat, preventDefault() {} });

test("Links press on Enter, tabs on Space and text buttons on both", () => {
  const refs: number[] = [];
  const names: (string | null)[] = [];
  const ui = mount(board({
    posts: [post(1, "lead"), post(2, "w1", { channel: "release", text: "see #1, ask @lead" })],
    setPeek: (n: number) => refs.push(n), setFocus: (n: string | null) => names.push(n),
  }));
  const link = (label: string) => ui.get((n) => n.props.accessibilityRole === "link" && text(n.kids) === label);
  ui.act(() => keyDown(link("#1"), "Enter"));
  // Held down.
  ui.act(() => keyDown(link("#1"), "Enter", true));
  ui.act(() => keyDown(link("@lead"), "Enter"));
  expect([refs, names]).toEqual([[1], ["lead"]]);
  // The names in a post's header are buttons: both keys press them.
  const sender = ui.get((n) => n.type === "Text" && labeled("Show posts of w1")(n));
  ui.act(() => keyDown(sender, "Enter"));
  ui.act(() => keyDown(sender, " "));
  ui.act(() => keyDown(sender, " ", true));
  expect(names).toEqual(["lead", "w1", "w1"]);
  ui.act(() => keyDown(ui.get(pressable("#release")), " "));
  expect(ui.get(pressable("#release")).props["aria-selected"]).toBe(true);
  ui.unmount();

  const seen: unknown[] = [];
  const task = { id: "t1", title: "T", line: "", owners: ["w1"], state: "blocked", refs: [], progress: null, waiting: { on: "lead", seq: 3 } } as const;
  const over = mount(React.createElement(Overview, {
    colors, art: undefined, swarm: swarmOf(), model: model({ tasks: [task] }),
    links: { ...links, onRef: (n: number) => seen.push(n), onMember: (n: string) => seen.push(n) },
  }));
  for (const n of over.all()) if (n.props.accessibilityRole === "link") keyDown(n, "Enter");
  expect(seen).toEqual(["lead", 3]);
  over.unmount();
});

test("Board: only a mention that names someone on the board is a link", () => {
  const ui = mount(board({ posts: [post(1, "you"), post(2, "w1", { text: "Hi @all, @override it, ask @lead and @you" })] }));
  const linked = ui.all().filter((n) => n.props.accessibilityRole === "link").map((n) => text(n.kids));
  expect(linked).toEqual(["@lead", "@you"]);
  expect(ui.text()).toContain("Hi @all, @override it");
  ui.unmount();
});

test("Board: a mention in another case is a link to the member it calls, and an exact name wins", () => {
  const names: (string | null)[] = [];
  const members = [member("lead"), member("w1"), member("Bo"), member("bo")];
  const ui = mount(board({ members, posts: [post(1, "lead", { to: ["w1"], text: "ask @W1, @bo or @Bo" })], setFocus: (n: string | null) => names.push(n) }));
  for (const label of ["@W1", "@bo", "@Bo"]) ui.act(() => ui.get((n) => n.props.accessibilityRole === "link" && text(n.kids) === label).props.onPress());
  expect(names).toEqual(["w1", "bo", "Bo"]);
  ui.unmount();
});

test("Overview: a task owner who needs you shows the alert bubble", () => {
  const sheet = (uri: string) => ({ uri, rows: 3, cols: 6, frameW: 10, frameH: 10 });
  const art = Object.fromEntries([...CHARACTERS, "commander", "bubbles"].map((n) => [n, sheet(n)]));
  const task = { id: "t1", title: "T", line: "", owners: ["w1"], state: "active", refs: [], progress: null, waiting: null } as const;
  const swarm = swarmOf({ members: [member("lead"), member("w1", { needsYou: true })] });
  const ui = mount(React.createElement(Overview, { colors, art, swarm, model: model({ tasks: [task] }), links }));
  const chip = ui.get(labeled("w1, needs you, show posts"));
  const images = (n: Node): string[] => [...(n.type === "Image" ? [n.props.source.uri] : []), ...n.kids.flatMap((k) => (typeof k === "string" ? [] : images(k)))];
  expect(images(chip)).toContain("bubbles");
  ui.unmount();
});

test("Board: an opened coordinator reply scrolls, so a long one leaves the composer on screen", () => {
  const ui = mount(board({ exchange: { at: 1, text: "hi", reply: "word ".repeat(800), error: null, working: false } }));
  const pane = ui.get((n) => n.type === "ScrollView" && text(n.kids).includes("in chat:"));
  expect(pane.props.style.maxHeight).toBeGreaterThan(0);
  ui.unmount();
});

test("Composer: a prefilled draft opens with the caret after its text", () => {
  const text = "user feedback on card a2: ";
  startMessage("drafted", text);
  const ui = mount(board({ swarmId: "drafted", compose: 1 }));
  expect(ui.get(labeled("Message lead")).props.value).toBe(text);
  expect(ui.get(labeled("Message lead")).props.selection).toEqual({ start: text.length, end: text.length });
  ui.unmount();
});

test("Composer: unsent text comes back with the Board tab, also after a send that failed meanwhile", async () => {
  const field = (ui: ReturnType<typeof mount>) => ui.get(labeled("Message lead")).props;
  let ui = mount(board({ swarmId: "unsent" }));
  ui.act(() => field(ui).onChangeText("hello"));
  ui.unmount();
  ui = mount(board({ swarmId: "unsent-2" }));
  expect(field(ui).value).toBe("");
  ui.unmount();
  ui = mount(board({ swarmId: "unsent" }));
  expect(field(ui).value).toBe("hello");

  const settle: ((ok: boolean) => void)[] = [];
  rpc = () => new Promise((resolve, reject) => settle.push((ok) => (ok ? resolve({}) : reject(new Error("mid-turn")))));
  try {
    for (const [ok, left] of [[false, "hello"], [true, ""]] as const) {
      ui.act(() => ui.get(labeled("Send")).props.onPress());
      ui.unmount();
      // Reopened mid-send, it shows the send and takes no second one.
      ui = mount(board({ swarmId: "unsent" }));
      expect(ui.text()).toContain("Sending…");
      expect(ui.get(labeled("Sending")).props.disabled).toBe(true);
      ui.unmount();
      while (settle.length === 0) await Bun.sleep(1);
      settle.shift()!(ok);
      await Bun.sleep(5);
      ui = mount(board({ swarmId: "unsent" }));
      expect(field(ui).value).toBe(left);
    }
  } finally {
    rpc = async () => ({});
    ui.unmount();
  }
});

test("Composer: a send that fails after the Board tab was reopened shows there", async () => {
  let fail = (_: Error) => {};
  rpc = () => new Promise((_, reject) => (fail = reject));
  let ui = mount(board({ swarmId: "reopened" }));
  try {
    ui.act(() => ui.get(labeled("Message lead")).props.onChangeText("hello"));
    ui.act(() => ui.get(labeled("Send")).props.onPress());
    ui.unmount();
    ui = mount(board({ swarmId: "reopened" }));
    await Bun.sleep(5);
    fail(new Error("mid-turn"));
    await Bun.sleep(5);
    ui.act(() => {});
    expect(ui.get(labeled("Message lead")).props.value).toBe("hello");
    expect(ui.text()).toContain("Send failed: mid-turn");
  } finally {
    rpc = async () => ({});
    ui.unmount();
  }
});

test("Composer: a send the daemon never answered is not called failed", async () => {
  // As the SDK's DaemonConnectionError reports them.
  const lost = Object.assign(new Error("Connection lost"), { code: "DAEMON_CONNECTION_LOST", outcome: "unknown" });
  const late = Object.assign(new Error("No response to plugin.rpc.invoke.request after 60000ms"), { code: "DAEMON_REQUEST_TIMEOUT" });
  for (const [i, err] of [lost, late].entries()) {
    rpc = () => Promise.reject(err);
    const ui = mount(board({ swarmId: `unanswered-${i}` }));
    try {
      ui.act(() => ui.get(labeled("Message lead")).props.onChangeText("hello"));
      ui.act(() => ui.get(labeled("Send")).props.onPress());
      await Bun.sleep(5);
      ui.act(() => {});
      expect(ui.text()).toContain(`No answer, so the message may have arrived: ${err.message}`);
      expect(ui.text()).not.toContain("Send failed");
      expect(ui.get(labeled("Message lead")).props.value).toBe("hello");
    } finally {
      rpc = async () => ({});
      ui.unmount();
    }
  }
});

test("Composer: a send that fails while another tab is open shows when the board is back", async () => {
  let fail = (_: Error) => {};
  rpc = () => new Promise((_, reject) => (fail = reject));
  let ui = mount(board({ swarmId: "away" }));
  try {
    ui.act(() => ui.get(labeled("Message lead")).props.onChangeText("hello"));
    ui.act(() => ui.get(labeled("Send")).props.onPress());
    ui.unmount();
    await Bun.sleep(5);
    fail(new Error("mid-turn"));
    await Bun.sleep(5);
    ui = mount(board({ swarmId: "away" }));
    expect(ui.get(labeled("Message lead")).props.value).toBe("hello");
    expect(ui.text()).toContain("Send failed: mid-turn");
    // Cleared text takes its error with it.
    ui.act(() => ui.get(labeled("Message lead")).props.onChangeText(""));
    ui.unmount();
    ui = mount(board({ swarmId: "away" }));
    expect(ui.text()).not.toContain("Send failed");
  } finally {
    rpc = async () => ({});
    ui.unmount();
  }
});

test("Composer: a second press sends nothing, and an edit made mid-send stays", async () => {
  const sent: unknown[] = [];
  let done = (_: unknown) => {};
  rpc = (input) => new Promise((resolve) => { sent.push(input); done = resolve; });
  const ui = mount(board({ swarmId: "edited" }));
  try {
    const type = (value: string) => ui.act(() => ui.get(labeled("Message lead")).props.onChangeText(value));
    type("first");
    const press = ui.get(labeled("Send")).props.onPress;
    ui.act(() => { press(); press(); });
    type("second");
    done({});
    await Bun.sleep(5);
    ui.act(() => {});
    expect(sent).toEqual([{ id: "edited", text: "first" }]);
    expect(ui.get(labeled("Message lead")).props.value).toBe("second");
    expect(ui.get(labeled("Send")).props.disabled).toBe(false);
  } finally {
    rpc = async () => ({});
    ui.unmount();
  }
});

test("Composer: a sent message retyped while in flight does not come back", async () => {
  let done = (_: unknown) => {};
  rpc = () => new Promise((resolve) => (done = resolve));
  let ui = mount(board({ swarmId: "retyped" }));
  try {
    const type = (value: string) => ui.act(() => ui.get(labeled("Message lead")).props.onChangeText(value));
    type("hello");
    ui.act(() => ui.get(labeled("Send")).props.onPress());
    type("hello!");
    type("hello");
    await Bun.sleep(5);
    done({});
    await Bun.sleep(5);
    ui.unmount();
    ui = mount(board({ swarmId: "retyped" }));
    expect(ui.get(labeled("Message lead")).props.value).toBe("");
  } finally {
    rpc = async () => ({});
    ui.unmount();
  }
});

test("Graph: a Space that another control claimed does not start the replay", () => {
  const g = globalThis as Props;
  const { addEventListener, removeEventListener } = g;
  let press = (_: Props) => {};
  g.addEventListener = (_type: string, fn: typeof press) => (press = fn);
  g.removeEventListener = () => {};
  const ui = mount(graph());
  try {
    const space = (defaultPrevented: boolean) => ui.act(() => press({ key: " ", target: null, defaultPrevented, preventDefault() {} }));
    space(true);
    expect(ui.all().some(labeled("Play"))).toBe(true);
    space(false);
    expect(ui.all().some(labeled("Pause"))).toBe(true);
  } finally {
    ui.unmount();
    Object.assign(g, { addEventListener, removeEventListener });
  }
});

test("Graph: a held Space plays once and is claimed, so the page does not scroll", () => {
  const g = globalThis as Props;
  const { addEventListener, removeEventListener } = g;
  let press = (_: Props) => {};
  g.addEventListener = (_type: string, fn: typeof press) => (press = fn);
  g.removeEventListener = () => {};
  const ui = mount(graph());
  try {
    let claimed = 0;
    const space = (repeat: boolean) => ui.act(() => press({ key: " ", target: null, repeat, preventDefault: () => claimed++ }));
    space(false);
    space(true);
    expect(ui.all().some(labeled("Pause"))).toBe(true);
    expect(claimed).toBe(2);
  } finally {
    ui.unmount();
    Object.assign(g, { addEventListener, removeEventListener });
  }
});

test("Graph: Home and First post show the first post", () => {
  const ui = mount(graph());
  const first = () => ui.get(labeled("First post")).props;
  ui.act(() => first().onPress());
  expect(ui.text()).toContain("#1 @lead");
  expect(first().disabled).toBe(true);
  ui.unmount();
});

test("Board: a body keeps a leading @name that calls nobody", () => {
  const ui = mount(board({ posts: [post(1, "lead", { text: "@w1\u8bf7\u68c0\u67e5" }), post(2, "lead", { to: ["w1"], text: "@w1 check it" })] }));
  expect(ui.text()).toContain("@w1\u8bf7\u68c0\u67e5");
  expect(ui.text()).not.toContain("@w1 check it");
  expect(ui.text()).toContain("check it");
  ui.unmount();
});

test("Board: only leading names the header lists leave the body", () => {
  const shown = (text: string, over: Partial<Post> = {}) => {
    const ui = mount(board({ posts: [post(1, "lead", { text, ...over })] }));
    const out = ui.text();
    ui.unmount();
    return out;
  };
  // A file, a package or a decorator opens a prompt as often as a member does.
  expect(shown("@src/index.ts explain", { to: ["w1"] })).toContain("@src/index.ts explain");
  expect(shown("@dataclass is missing")).toContain("@dataclass is missing");
  expect(shown("@w1 @dataclass is missing", { to: ["w1"] })).toContain("@dataclass is missing");
  expect(shown("@all go on", { to: ["w1"] })).toContain("@all go on");
  // The server lists "server" and "w1" here, but the text runs on from the name.
  expect(shown("@server/index.ts leaks a watcher", { to: ["server"] })).toContain("@server/index.ts leaks a watcher");
  expect(shown("@w1's patch is wrong", { to: ["w1"] })).toContain("@w1's patch is wrong");
  expect(shown("@w1 :tada: shipped", { to: ["w1"] })).toContain(":tada: shipped");
  expect(shown("@w1 , @w2 : begin", { to: ["w1", "w2"] })).not.toContain(": begin");
  // Names match as the server matches them: any case, and "@parser" for the copy parser-2.
  expect(shown("@All, @W1: @parser. begin", { all: true, to: ["w1", "parser-2"] })).not.toMatch(/@All|@W1|@parser\./);
  // A dash after the name is a separator, not a bullet; one on the next line starts a list.
  for (const text of ["@w1 - done", "@w1 -- done", "@w1 \u2014 done", "@w1\u2014done", "@w1: - done"]) expect(shown(text, { to: ["w1"] })).toMatch(/[^\s\u2022-]\s*done/);
  expect(shown("@w1\n- done", { to: ["w1"] })).toContain("\u2022");
  expect(shown("@w1 --force it", { to: ["w1"] })).toContain("--force it");
  // An indented list keeps its first item level with the rest.
  const ui = mount(board({ posts: [post(1, "lead", { to: ["w1"], text: "@w1\n  - one\n  - two" })] }));
  const indents = ui.all().filter((n) => n.kids.length === 2 && text(n.kids.slice(0, 1)) === "\u2022").map((n) => n.props.style.paddingLeft);
  expect(indents).toEqual([14, 14]);
  ui.unmount();
});

test("Board: a chosen channel that leaves a long board can still be cleared", () => {
  const inRelease = post(1, "lead", { channel: "release" });
  const ui = mount(board({ posts: [inRelease, post(2, "w1")] }));
  ui.act(() => ui.get(pressable("#release")).props.onPress());
  ui.update(board({ posts: [post(2, "w1")] }));
  expect(ui.text()).toContain("No matching posts.");
  ui.act(() => ui.get(pressable("All channels")).props.onPress());
  expect(ui.text()).toContain("post 2");
  ui.unmount();
});

test("Graph: a paused replay cursor past the end returns to live when posts shrink, and Play is disabled on an empty swarm", () => {
  const five = Array.from({ length: 5 }, (_, i) => post(i + 1, i % 2 ? "w1" : "lead"));
  const ui = mount(graph({ posts: five }));
  const track = () => ui.get((n) => n.props.accessibilityRole === "adjustable").props;
  ui.act(() => ui.get(labeled("Previous post")).props.onPress());
  expect([track()["aria-valuenow"], track()["aria-valuemax"]]).toEqual([4, 5]);
  // Board shrinks while paused (e.g. past the 1 MiB or 6000-row cap).
  ui.update(graph({ posts: five.slice(0, 3) }));
  expect([track()["aria-valuenow"], track()["aria-valuemax"]]).toEqual([3, 3]);
  expect(track().accessibilityLabel).toBe("Replay position 3 of 3");
  expect(ui.get(pressable("Live")).props["aria-pressed"]).toBe(true);
  // Stepping back from live after the shrink goes to post 2, not to live.
  ui.act(() => ui.get(labeled("Previous post")).props.onPress());
  expect(track()["aria-valuenow"]).toBe(2);
  // Shrinking to empty returns to live and disables Play.
  ui.update(graph({ posts: [] }));
  expect([track()["aria-valuenow"], track()["aria-valuemax"]]).toEqual([0, 0]);
  expect(ui.get(pressable("Live")).props["aria-pressed"]).toBe(true);
  expect(ui.get(labeled("Play")).props.disabled).toBe(true);
  ui.unmount();
});

test("SwarmList: a failed source is not also shown as loading", () => {
  actionScope = {};
  const listProps = { theme: { colors }, layout: { compact: false }, host: { id: "h-err" }, openScreen: () => {}, params: {} } as Props;
  const down = new Error("down");
  const paseoDown = new Error("paseo down");
  const run = (mode: "both-fail" | "paseo-fail-agy-loading" | "paseo-fail-agy-empty") => {
    queryClient.removeQueries({ queryKey: ["swarm.list"] });
    if (mode === "paseo-fail-agy-empty") {
      queryClient.setQueryData(["swarm.list", "antigravity", "h-err"], { swarms: [] });
    }
    sub = (_contract, input) => {
      const source = (input as { source?: string }).source;
      if (mode === "both-fail") return { status: "error", error: down };
      if (source === "paseo") return { status: "error", error: paseoDown };
      return { status: "open" };
    };
    const ui = mount(React.createElement(SwarmListScreen as React.FC<Props>, listProps));
    const out = ui.text();
    ui.unmount();
    return out;
  };
  try {
    const bothFail = run("both-fail");
    expect(bothFail).toContain("Could not load swarms: down");
    expect(bothFail).not.toContain("Loading");

    const paseoFailAgyLoading = run("paseo-fail-agy-loading");
    expect(paseoFailAgyLoading).toContain("Could not load swarms: paseo down");
    expect(paseoFailAgyLoading).toContain("Loading Antigravity swarms…");
    expect(paseoFailAgyLoading).not.toContain("Loading Paseo swarms…");

    const paseoFailAgyEmpty = run("paseo-fail-agy-empty");
    expect(paseoFailAgyEmpty).toContain("Could not load swarms: paseo down");
    expect(paseoFailAgyEmpty).not.toContain("Loading");
  } finally {
    actionScope = null;
    sub = () => ({ status: "closed" });
    queryClient.removeQueries({ queryKey: ["swarm.list"] });
  }
});

test("Graph: stepping to live while playing stops playback without leaving a timer armed", () => {
  const five = Array.from({ length: 5 }, (_, i) => post(i + 1, i % 2 ? "w1" : "lead"));
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const liveTimers = new Set<ReturnType<typeof setTimeout>>();
  globalThis.setTimeout = ((...args: Parameters<typeof origSetTimeout>) => {
    const t = origSetTimeout(...args);
    liveTimers.add(t);
    return t;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((t: ReturnType<typeof setTimeout> | undefined) => {
    if (t !== undefined) liveTimers.delete(t);
    origClearTimeout(t);
  }) as typeof clearTimeout;
  const ui = mount(graph({ posts: five }));
  try {
    ui.act(() => ui.get(labeled("Play")).props.onPress());
    expect(ui.has(labeled("Pause"))).toBe(true);
    for (let i = 0; i < 5; i++) ui.act(() => ui.get(labeled("Next post")).props.onPress());
    expect(ui.get(pressable("Live")).props["aria-pressed"]).toBe(true);
    expect(ui.has(labeled("Pause"))).toBe(false);
    expect(ui.has(labeled("Play"))).toBe(true);
    expect(liveTimers.size).toBe(0);
  } finally {
    ui.unmount();
    for (const t of liveTimers) origClearTimeout(t);
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
});

test("SwarmScreen: retargeting A -> B -> A resets the New divider cursor", async () => {
  const prevRpc = rpc;
  const posts = Array.from({ length: 5 }, (_, i) => post(i + 1, i % 2 ? "w1" : "lead"));
  const seenCalls = new Map<string, number>();
  rpc = async (input) => {
    const id = (input as { id?: string }).id ?? "";
    const n = (seenCalls.get(id) ?? 0) + 1;
    seenCalls.set(id, n);
    if (id === "sA") return { previous: n === 1 ? 2 : 5 };
    throw new Error("seen failed");
  };
  queryClient.setQueryData(["swarm.get", "sA", "h-new"], { swarm: swarmOf({ id: "sA", posts }), exchange: null });
  queryClient.setQueryData(["swarm.get", "sB", "h-new"], { swarm: swarmOf({ id: "sB", posts }), exchange: null });
  const screen = (id: string) =>
    React.createElement(SwarmScreen as React.FC<Props>, { theme: { colors }, layout: { compact: false }, params: { id }, host: { id: "h-new" }, openScreen: () => {} } as Props);
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const ui = mount(screen("sA"));
  try {
    await flush();
    ui.act(() => ui.get(pressable("Board 5")).props.onPress());
    expect(ui.text()).toContain("New · 3 since your last visit");

    ui.update(screen("sB"));
    await flush();

    ui.update(screen("sA"));
    ui.act(() => ui.get(pressable("Board 5")).props.onPress());
    expect(ui.text()).not.toContain("New ·");
    await flush();
    ui.act(() => {});
    expect(ui.text()).not.toContain("New ·");
  } finally {
    ui.unmount();
    rpc = prevRpc;
    queryClient.removeQueries({ queryKey: ["swarm.get"] });
  }
});

test("Board: active channel and filter chips stay visible and selected when their posts leave", () => {
  const ui = mount(
    board({
      posts: [
        post(1, "alice", { to: ["bob"], channel: "release" }),
        post(2, "charlie"),
        post(3, "lead"),
      ],
    }),
  );
  ui.act(() => ui.get(pressable("#release")).props.onPress());
  ui.act(() => ui.get(pressable("Filters")).props.onPress());
  ui.act(() => ui.get(pressable("@alice")).props.onPress());
  ui.act(() => ui.get(pressable("@bob")).props.onPress());
  // Hide row is the second @charlie after From row.
  const hideCharlie = () => ui.all().filter(pressable("@charlie"))[1]!;
  ui.act(() => hideCharlie().props.onPress());
  expect(ui.get(pressable("Filters 3")).props["aria-expanded"]).toBe(true);

  ui.update(board({ posts: [post(3, "lead")] }));
  expect(spoken(ui.get(pressable("#release")))).toBe("tab selected=true");
  expect(ui.all().filter(pressable("@alice")).map(spoken)).toContain("button pressed=true");
  expect(ui.all().filter(pressable("@bob")).map(spoken)).toContain("button pressed=true");
  expect(ui.all().filter(pressable("@charlie")).map(spoken)).toContain("button pressed=true");

  // Clearing each chip individually restores the remaining post without wiping the others.
  ui.act(() => ui.get(pressable("#release")).props.onPress());
  expect(ui.has(pressable("#release"))).toBe(false);
  expect(ui.has(pressable("All channels"))).toBe(false);
  ui.act(() => ui.get((n) => n.type === "Pressable" && text(n.kids) === "@alice" && n.props["aria-pressed"] === true).props.onPress());
  ui.act(() => ui.get((n) => n.type === "Pressable" && text(n.kids) === "@bob" && n.props["aria-pressed"] === true).props.onPress());
  expect(ui.text()).toContain("post 3");
  expect(ui.text()).toContain("Filters 1");
  ui.act(() => ui.get((n) => n.type === "Pressable" && text(n.kids) === "@charlie" && n.props["aria-pressed"] === true).props.onPress());
  expect(ui.text()).toContain("Filters");
  expect(ui.text()).not.toContain("Filters 1");
  ui.unmount();
});

test("SwarmList: leaving the screen cancels a pending hover prefetch", () => {
  const calls: unknown[] = [];
  const prevRpc = rpc;
  rpc = async (input) => {
    calls.push(input);
    return { swarm: null, exchange: null, sheets: {} };
  };
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const dwell = new Map<number, () => void>();
  let next = 1;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    if (ms !== 250) return realSet(fn, ms);
    dwell.set(next, fn);
    return next++;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: unknown) => {
    if (typeof id !== "number" || !dwell.delete(id)) realClear(id as ReturnType<typeof setTimeout>);
  }) as typeof clearTimeout;
  const row = { id: "sw-hover", title: "Hovered", source: "paseo", workspace: "repo", coordinator: "lead", party: [], providers: ["claude"], members: 1, posts: 1, working: 0, needsYou: 0, alerts: 0, updated: "2026-01-01T00:00:00Z" };
  queryClient.setQueryData(["swarm.list", "antigravity", "h-hover"], { swarms: [] });
  queryClient.setQueryData(["swarm.list", "paseo", "h-hover"], { swarms: [row] });
  const screen = () => React.createElement(SwarmListScreen as React.FC<Props>, { theme: { colors }, layout: { compact: false }, params: {}, host: { id: "h-hover" }, openScreen: () => {} } as Props);
  const prevScope = actionScope;
  actionScope = {};
  const ui = mount(screen());
  try {
    calls.length = 0;
    ui.act(() => ui.get((n) => n.type === "Pressable" && String(n.props.accessibilityLabel ?? "").startsWith("Hovered,")).props.onHoverIn());
    expect(dwell.size).toBe(1);
    actionScope = null;
    ui.update(screen());
    expect(dwell.size).toBe(0);
    expect(calls).toEqual([]);
  } finally {
    ui.unmount();
    actionScope = prevScope;
    rpc = prevRpc;
    globalThis.setTimeout = realSet;
    globalThis.clearTimeout = realClear;
    queryClient.removeQueries({ queryKey: ["swarm.list"] });
  }
});

test("Board: a 4-backtick fence keeps an inner 3-backtick snippet as code", () => {
  const snippet = "```ts\nconst x = 1;\n```";
  const ui = mount(board({ posts: [post(1, "lead", { text: `\`\`\`\`markdown\n${snippet}\n\`\`\`\`\nafter` })] }));
  const rich = ui.get((n) => n.type === "View" && text(n.kids).includes("const x = 1;") && n.kids.some((k) => typeof k !== "string" && k.type === "Text" && k.props.style?.fontFamily));
  const codeBlocks = ui.all().filter((n) => n.type === "Text" && n.props.selectable && n.props.style?.fontFamily);
  expect(rich).toBeTruthy();
  expect(codeBlocks).toHaveLength(1);
  expect(text(codeBlocks[0]!.kids)).toBe(snippet);
  expect(ui.text()).toContain("after");
  ui.unmount();
});

test("Board: a code block with a very long single line collapses behind Show more", () => {
  const ui = mount(board({ posts: [post(1, "lead", { text: `\`\`\`\n${"a".repeat(400)}\n\`\`\`` })] }));
  ui.act(() => ui.get((n) => n.type === "View" && typeof n.props.onLayout === "function").props.onLayout({ nativeEvent: { layout: { width: 360 } } }));
  expect(ui.has(pressable("Show more"))).toBe(true);
  ui.act(() => ui.get(pressable("Show more")).props.onPress());
  expect(ui.has(pressable("Show less"))).toBe(true);
  ui.unmount();
});

test("Board: a mention inside an open Peek card is a link that filters the board", () => {
  const focused: (string | null)[] = [];
  const ui = mount(board({
    posts: [post(1, "lead", { text: "ask @w1 and @override" }), post(2, "w1", { text: "see #1" })],
    peek: 1,
    setFocus: (n: string | null) => focused.push(n),
  }));
  const card = ui.get((n) => n.type === "View" && n.props.style?.flexShrink === 1 && n.props.style?.maxHeight === undefined && n.kids.some((k) => typeof k !== "string" && k.kids.some((c) => typeof c !== "string" && c.props.accessibilityLabel === "Close post 1")));
  const linksInCard: Node[] = [];
  const walk = (ns: readonly (Node | string)[]) => {
    for (const n of ns) if (typeof n !== "string") { if (n.props.accessibilityRole === "link") linksInCard.push(n); walk(n.kids); }
  };
  walk(card.kids);
  expect(linksInCard.map((n) => text(n.kids))).toEqual(["@w1"]);
  ui.act(() => linksInCard[0]!.props.onPress());
  ui.act(() => keyDown(linksInCard[0]!, "Enter"));
  expect(focused).toEqual(["w1", "w1"]);
  ui.unmount();
});

test("Board: filter chips name their row for screen readers", () => {
  const ui = mount(board({ posts: [post(1, "alice", { to: ["bob"] })] }));
  ui.act(() => ui.get(pressable("Filters")).props.onPress());
  expect(ui.has(labeled("From @alice"))).toBe(true);
  expect(ui.has(labeled("To @all"))).toBe(true);
  expect(ui.has(labeled("To no one"))).toBe(true);
  expect(ui.has(labeled("To @bob"))).toBe(true);
  expect(ui.has(labeled("Hide @alice"))).toBe(true);
  ui.unmount();
});
