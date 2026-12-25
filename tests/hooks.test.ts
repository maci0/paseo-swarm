import { expect, mock, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as ts from "typescript";
import { pluginClientStub, pluginUiStub, reactNativeStub } from "./scratch";

// Rules of hooks, statically: a component or custom hook must call the same
// hooks on every render. A hook after an early return (or inside a branch,
// loop or short-circuit) runs on some renders only, and React throws #310
// ("Rendered more hooks than during the previous render") the moment the
// skipped path turns taken, e.g. Swarm's loading return before its links memo.
const root = join(import.meta.dir, "..");
const files = [
  "index.client.tsx",
  ...readdirSync(join(root, "client")).filter((f) => /\.tsx?$/.test(f)).map((f) => `client/${f}`),
];

const isFn = (n: ts.Node): n is ts.FunctionLikeDeclaration =>
  ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n);
const hookName = (n: ts.Node): string | null => {
  if (!ts.isCallExpression(n)) return null;
  const e = n.expression;
  const name = ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : "";
  return /^use[A-Z]/.test(name) ? name : null;
};
/** Component (PascalCase) or hook (useX) name, from the declaration or the variable a memo()/forwardRef() wraps. */
const ownerName = (fn: ts.FunctionLikeDeclaration): string => {
  if ((ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn)) && fn.name) return fn.name.text;
  let p: ts.Node = fn.parent;
  while (ts.isCallExpression(p)) p = p.parent;
  return ts.isVariableDeclaration(p) && ts.isIdentifier(p.name) ? p.name.text : "";
};
const CONDITIONAL = new Set([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken]);

function violations(rel: string): string[] {
  const sf = ts.createSourceFile(rel, readFileSync(join(root, rel), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const line = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
  const out: string[] = [];
  const checkOwner = (fn: ts.FunctionLikeDeclaration) => {
    const owner = ownerName(fn);
    if (!/^(use[A-Z]|[A-Z])/.test(owner) || !fn.body || !ts.isBlock(fn.body)) return;
    let earlyReturn: number | null = null;
    const scan = (n: ts.Node, why: string | null) => {
      if (isFn(n)) return; // callbacks are their own scope
      const hook = hookName(n);
      if (hook && why) out.push(`${rel}:${line(n)} ${owner} calls ${hook} ${why}`);
      let childWhy = why;
      if (!childWhy && (ts.isIfStatement(n) || ts.isConditionalExpression(n) || ts.isSwitchStatement(n) || ts.isIterationStatement(n, false))) childWhy = "conditionally";
      if (!childWhy && ts.isBinaryExpression(n) && CONDITIONAL.has(n.operatorToken.kind)) childWhy = "conditionally";
      n.forEachChild((c) => {
        // An if's test and a short-circuit's left side always run.
        const always = (ts.isIfStatement(n) && c === n.expression) || (ts.isBinaryExpression(n) && c === n.left);
        scan(c, always ? why : childWhy);
      });
    };
    for (const s of fn.body.statements) {
      scan(s, earlyReturn === null ? null : `after the return on line ${earlyReturn}`);
      let r: ts.Node | undefined;
      const findReturn = (n: ts.Node) => { if (!r && !isFn(n)) { if (ts.isReturnStatement(n)) r = n; else n.forEachChild(findReturn); } };
      findReturn(s);
      if (earlyReturn === null && r) earlyReturn = line(r);
    }
  };
  const walk = (n: ts.Node) => {
    if (isFn(n)) checkOwner(n);
    n.forEachChild(walk);
  };
  walk(sf);
  return out;
}

test("client components and hooks call every hook unconditionally, before any return", () => {
  expect(files.length).toBeGreaterThan(1);
  expect(files.flatMap(violations)).toEqual([]);
});

interface El {
  readonly type: unknown;
  readonly props: Record<string, unknown>;
}

/**
 * Renders the named client components over stubbed hooks, state kept per tree position; every other
 * component stays an unexpanded element. Returns the elements in tree order.
 */
async function screens(replies: (key: string) => unknown) {
  const slots = new Map<string, unknown>();
  const calls: [string, unknown][] = [];
  /** Effects of the last render, in call order, and every subscription's status for the next one. */
  const effects: { run: () => unknown; deps: readonly unknown[] | undefined }[] = [];
  const stream: { state: { status: string; error?: Error } } = { state: { status: "open" } };
  const keys: string[] = [];
  let path = "";
  let n = 0;
  const slot = <T>(init: () => T): [string, T] => {
    const k = `${path}#${n++}`;
    if (!slots.has(k)) slots.set(k, init());
    return [k, slots.get(k) as T];
  };
  const init = (v: unknown) => (typeof v === "function" ? (v as () => unknown)() : v);
  const real = await import("react");
  mock.module("react", () => ({
    ...real,
    useState: (v: unknown) => {
      const [k, value] = slot(() => init(v));
      return [value, (next: unknown) => slots.set(k, typeof next === "function" ? (next as (p: unknown) => unknown)(slots.get(k)) : next)];
    },
    useRef: (v: unknown) => slot(() => ({ current: v }))[1],
    useMemo: (f: () => unknown) => f(),
    useCallback: (f: unknown) => f,
    useContext: () => true,
    useEffect: (run: () => unknown, deps?: readonly unknown[]) => void effects.push({ run, deps }),
    useLayoutEffect: () => {},
    useSyncExternalStore: (_s: unknown, get: () => unknown) => get(),
  }));
  mock.module("react-native", () => reactNativeStub);
  mock.module("@getpaseo/plugin/client", () => ({
    ...pluginClientStub,
    useActionScope: () => ({}),
    useSubscription: () => stream.state,
    useRpc: (c: { name: string }) => async (input: unknown) => {
      calls.push([c.name, input]);
      return { previous: 0 };
    },
  }));
  mock.module("@getpaseo/plugin/client/ui", () => pluginUiStub);
  mock.module("@tanstack/react-query", () => ({
    useQueryClient: () => ({ getQueryData: () => null }),
    useMutation: () => ({}),
    useQuery: ({ queryKey }: { queryKey: readonly string[] }) => {
      keys.push(queryKey.join(":"));
      return { data: replies(queryKey.join(":")), dataUpdatedAt: 1 };
    },
  }));
  const mod = await import("../client/screens");
  const expand = new Set(["ScreenGate", "Swarm", "SwarmList", "SwarmPeek", "SwarmScreen", "WorkspaceHeader", "SubscriptionMount", "Subscribed", "SwarmRow", "PostRow", "Rich", "Spans"]);
  const render = (root: unknown): El[] => {
    const out: El[] = [];
    effects.length = 0;
    const walk = (node: unknown, at: string): void => {
      if (Array.isArray(node)) {
        node.forEach((c, i) => {
          walk(c, `${at}/${i}`);
        });
        return;
      }
      if (typeof node !== "object" || node === null) return;
      const el = node as El;
      out.push(el);
      const fn = (typeof el.type === "object" && el.type !== null && "type" in el.type ? el.type.type : el.type) as { name?: string };
      if (typeof fn === "function" && expand.has(fn.name ?? "")) {
        path = `${at}/${fn.name}`;
        n = 0;
        walk((fn as (p: unknown) => unknown)(el.props), path);
      } else walk(el.props.children, `${at}/c`);
    };
    walk(root, "");
    return out;
  };
  return { mod, keys, render, calls, effects, stream };
}
const named = (els: El[], name: string) =>
  els.find((e) => ((e.type as { type?: { name?: string } } | null)?.type?.name ?? (e.type as { name?: string } | null)?.name) === name);
const theme = { colors: {} };

test("list and swarm caches are keyed by host; a folded group still announces who needs you", async () => {
  const s = { id: "a", title: "A", source: "paseo", workspace: "repo", coordinator: "lead", party: [], providers: [], members: 1, posts: 1, working: 1, needsYou: 1, alerts: 0, updated: "" };
  const { mod, keys, render } = await screens((key) => (key.startsWith("swarm.list:paseo") ? { swarms: [s] } : key.startsWith("swarm.list") ? { swarms: [] } : undefined));
  const props = { theme, layout: { compact: false }, host: { id: "h1" }, params: { id: "a" }, openScreen: () => {}, close: () => {} };
  const els = render({ type: mod.SwarmPeek, props });
  render({ type: mod.SwarmScreen, props });
  expect(keys.filter((k) => /^swarm\.(list|get):/.test(k))).toEqual(["swarm.list:antigravity:h1", "swarm.list:paseo:h1", "swarm.get:a:h1"]);
  expect(els.map((e) => e.props.accessibilityLabel).filter(Boolean)).toContain("repo, 1 swarm, 1 live, 1 needs you");
});

test("a list row's label says what the row shows", async () => {
  const s = { id: "a", title: "A", source: "paseo", workspace: "repo", coordinator: "lead", party: [], providers: ["claude", "codex"], members: 3, posts: 12, working: 1, needsYou: 1, alerts: 2, updated: "sometime" };
  const { mod, render } = await screens((key) => (key.startsWith("swarm.list") ? { swarms: key.startsWith("swarm.list:paseo") ? [s] : [] } : undefined));
  const els = render({ type: mod.SwarmPeek, props: { theme, layout: { compact: false }, host: { id: "h1" }, openScreen: () => {}, close: () => {} } });
  expect(els.map((e) => e.props.accessibilityLabel).filter(Boolean)).toContain("A, 1 working, 1 needs you, 2 alerts, Paseo, claude, codex, 3 members, 12 posts, sometime");
});

test("feedback opens the composer focused, and the board reopens without focus", async () => {
  const swarm = { id: "a", title: "A", coordinator: "lead", members: [], posts: [], controls: [], threads: [], canSend: true, overview: null, plan: null };
  const { mod, render } = await screens((key) => (key.startsWith("swarm.get") ? { swarm } : undefined));
  const props = { theme, layout: { compact: false }, host: { id: "h1" }, params: { id: "a" }, openScreen: () => {} };
  const draw = () => render({ type: mod.SwarmScreen, props });
  const press = (i: number) => (draw().filter((e) => e.props.accessibilityRole === "tab")[i]!.props.onPress as () => void)();
  const compose = () => named(draw(), "Board")!.props.compose;
  (named(draw(), "Overview")!.props.links as { onFeedback: (id: string) => void }).onFeedback("a1");
  expect(compose()).toBe(1);
  const { useMessage } = await import("../client/messages");
  expect(useMessage("a").text).toBe("user feedback on card a1: ");
  press(0);
  press(1);
  expect(compose()).toBeNull();
});

test("tapping an @mention in a post filters the board to that member", async () => {
  const post = { seq: 1, from: "a", to: [], all: false, via: [], text: "please ask @lead about it", brief: false, channel: "", time: "" };
  const { render } = await screens(() => undefined);
  const { Board } = await import("../client/board");
  const focused: (string | null)[] = [];
  const board = (Board as unknown as { type: (p: unknown) => El }).type;
  const props = { colors: {}, swarmId: "s", coordinator: "lead", members: [], posts: [post], controls: [], canSend: false, compose: null, exchange: null, focus: null, setFocus: (n: string | null) => focused.push(n), peek: null, setPeek: () => {}, newAfter: null };
  const list = named(render(board(props)), "FlatList")!;
  const row = (list.props.renderItem as (x: unknown) => unknown)({ item: (list.props.data as unknown[])[0] });
  const link = render(row).find((e) => e.props.accessibilityRole === "link")!;
  (link.props.onPress as () => void)();
  expect(focused).toEqual(["lead"]);
});

test("posts that arrive during a visit are marked read when it ends", async () => {
  const at = (id: string, ...seqs: number[]) => ({ id, title: "A", coordinator: "lead", members: [], posts: seqs.map((seq) => ({ seq })), controls: [], canSend: false, overview: { attention: [], workstreams: [], threads: [] }, plan: null });
  let swarm = at("a", 1);
  const { mod, render, calls, effects } = await screens((key) => (key.startsWith("swarm.get") ? { swarm } : undefined));
  // React's order: the cleanups of every changed effect, then those effects.
  const kept: { deps: readonly unknown[] | undefined; end: unknown }[] = [];
  const commit = (id: string) => {
    render({ type: mod.SwarmScreen, props: { theme, layout: { compact: false }, host: { id: "h1" }, params: { id }, openScreen: () => {} } });
    const changed = effects.map((e, i) => !kept[i] || !e.deps || e.deps.some((d, j) => !Object.is(d, kept[i]!.deps?.[j])));
    changed.forEach((c, i) => {
      if (c && typeof kept[i]?.end === "function") (kept[i]!.end as () => void)();
    });
    effects.forEach((e, i) => {
      if (changed[i]) kept[i] = { deps: e.deps, end: e.run() };
    });
  };
  commit("a");
  swarm = at("a", 1, 2, 3);
  commit("a");
  expect(calls).toEqual([["swarm.seen", { id: "a", seq: 1 }]]);
  swarm = at("b", 9);
  commit("b");
  expect(calls.slice(1)).toEqual([["swarm.seen", { id: "a", seq: 3 }], ["swarm.seen", { id: "b", seq: 9 }]]);
});

test("a failed refresh stays on screen while the stream is retried", async () => {
  const swarm = { id: "a", title: "A", coordinator: "lead", members: [], posts: [], controls: [], canSend: false, overview: null, plan: null };
  const { mod, render, effects, stream } = await screens((key) => (key.startsWith("swarm.get") ? { swarm } : undefined));
  const draw = (id: string) => {
    const els = render({ type: mod.SwarmScreen, props: { theme, layout: { compact: false }, host: { id: "h1" }, params: { id }, openScreen: () => {} } });
    return els.map((e) => e.props.error).filter((e) => e instanceof Error);
  };
  const settle = () => {
    // The retry timer an ended stream arms is dropped at once.
    for (const e of [...effects]) {
      const end = e.run();
      if (typeof end === "function") (end as () => void)();
    }
  };
  stream.state = { status: "error", error: new Error("daemon gone") };
  draw("a");
  settle();
  expect(draw("a")).toHaveLength(1);
  stream.state = { status: "connecting" };
  draw("a");
  settle();
  expect(draw("a")).toHaveLength(1);
  draw("b");
  expect(draw("b")).toHaveLength(0);
});
