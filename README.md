# paseo-swarm

A [Paseo](https://paseo.sh) plugin that shows agent swarms as a live overview, board, roster and mention graph, drawn as a party of pixel-art adventurers: Antigravity `/swarm` swarms, Paseo subagent trees, and the native subagents Claude, Codex, OpenCode, Pi, Oh My Pi, Grok and Antigravity start themselves.

![Hive view of an Antigravity swarm: the coordinator at camp and its three members grouped under their finished thread](assets/screenshot-graph.png)

![Overview of an Antigravity swarm: goal, tasks and threads from its narrator](assets/screenshot-overview.png)

Checked in the web app, the Paseo Android app and the Paseo iOS app (in the simulator). See [OVERVIEW.md](OVERVIEW.md) for behavior, data sources and limits, and [docs/agy-comparison.md](docs/agy-comparison.md) for a feature-by-feature comparison with Antigravity's own Swarm pane.

## Install

Requires Paseo 0.20.2 or later on the daemon and on each client.

```sh
paseo plugin install github:maci0/paseo-swarm
```

The Swarms row in the sidebar opens the list in a popover (a bottom sheet on phones), with compact rows and an "All swarms" link to the full screen; "Open swarms" in the Command Center opens the full screen.

## Development

Requires Bun 1.4.5 (pinned identically in `.tool-versions`, `engines` and
`packageManager` in `package.json`, and CI; `bun run check`, the test
preload, and `bun run typecheck` refuse any other Bun). See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, the single-test loop, watch mode, and regenerating generated files.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run check   # typecheck + tests side by side; per-step times printed, per-test times in .gate/
bun run pack    # reproducible install tarball (pinned env/modes; see CONTRIBUTING.md)
paseo plugin install "$PWD"
paseo plugin reload paseo-swarm   # after edits
```

Layout: `server/` reads swarms (`agy.ts` from Antigravity files, `paseo.ts` and `timeline.ts` from agent timelines, `native.ts` for provider subagent calls), watches them for live subscriptions (`agy-watch.ts` with `fs.watch` and deadline timers, `paseo-watch.ts` with Paseo's owned agent-list and timeline subscriptions) and renders GIFs (`gif.ts`); `server/art.ts` is generated from `assets/art/` by `scripts/embed-art.ts`. `shared/` holds the RPC and subscription contracts (`swarm.ts`), replay logic (`replay.ts`), the task and waiting model behind Overview, Members and Hive (`tasks.ts`), the narrator page's data and navigation checks (`narrator.ts`) and character casting (`cast.ts`). `server/overview.ts` checks Antigravity narrator views and plan.json; `server/channels.ts` routes `@#channel` posts by subscription; `server/seen.ts` keeps your read cursor per swarm; `server/agysend.ts` messages an agy CLI coordinator over stdin (`agy -r <conversation> --input-format stream-json --output-format stream-json -p=`); `server/timers.ts` holds the shared timer and clock guards the watchers use. `client/stash.ts` keeps the last reply per screen in the browser for instant cold opens. `client/` draws the screens (one file per tab: `overview.tsx`, `board.tsx`, `members.tsx`, `graph.tsx`, `raw.tsx`, plus the list and screen shell in `screens.tsx` and shared bits in `bits.tsx`), the narrator's view.html frame (`narrator.tsx`), sprites (`art.tsx`), web replay keys (`keys.ts`) and post Markdown (`markdown.ts`, `rich.tsx`). `tests/` covers parsing, narrator views and pages, file allow-listing, tasks and waiting, channel routing and unread counts, the read cursor, messaging agy coordinators (against a stand-in `tests/bin/agy`), member activity and Paseo step labels, alerts, timeline merging, reuse of a built Paseo swarm until an agent changes or goes stuck, file and agent watchers with stuck/settle deadline timers and zero reads on unchanged swarms, the kept-reply store, replay, casting, art coverage, sprite gating and stepping, tab memoization, Markdown and GIF encoding, native-provider subagent mapping, and a phone-engine gate excluding the `Array.prototype` methods the phone apps lack (`toSorted`, `toReversed`, `toSpliced`, `findLast`, `findLastIndex`, `with`; `hermes.test.ts`).
