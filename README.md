<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo-dark.svg">
    <img src="docs/logo-light.svg" alt="paseo-swarm" width="400">
  </picture>
</h1>

A [Paseo](https://paseo.sh) plugin that shows agent swarms as a live overview, board, roster and mention graph, drawn as a party of pixel-art adventurers: Antigravity `/swarm` swarms, Paseo subagent trees, and the native subagents Claude, Codex, Grok and Antigravity start themselves.

![Hive view of a 49-member Claude swarm](assets/screenshot-hive.png)

![Overview of an Antigravity swarm: goal, tasks and threads from its narrator](assets/screenshot-overview.png)

Checked in the web app and in the Paseo Android app; not yet in the iOS app. See [OVERVIEW.md](OVERVIEW.md) for behavior, data sources and limits, and [docs/agy-comparison.md](docs/agy-comparison.md) for a feature-by-feature comparison with Antigravity's own Swarm pane.

## Install

Requires Paseo 0.20.2 or later on the daemon and on each client.

```sh
paseo plugin install github:maci0/paseo-swarm
```

Open it from the Swarms row in the sidebar or "Open swarms" in the Command Center.

## Development

```sh
bun install
bun run typecheck && bun test
paseo plugin install "$PWD"
paseo plugin reload paseo-swarm   # after edits
```

Layout: `server/` reads swarms (`agy.ts` from Antigravity files, `paseo.ts` and `timeline.ts` from agent timelines, `native.ts` for provider subagent calls) and renders GIFs (`gif.ts`); `server/art.ts` is generated from `assets/art/` by `scripts/embed-art.ts`. `shared/` holds the RPC contracts (`swarm.ts`), replay logic (`replay.ts`), the task and waiting model behind Overview, Members and Hive (`tasks.ts`), the narrator page's data and navigation checks (`narrator.ts`) and character casting (`cast.ts`). `server/overview.ts` checks Antigravity narrator views and plan.json; `server/channels.ts` routes `@#channel` posts by subscription; `server/seen.ts` keeps your read cursor per swarm; `server/agysend.ts` messages an agy CLI coordinator through `agy -r`. `client/stash.ts` keeps the last reply per screen in the browser for instant cold opens. `client/` draws the screens (one file per tab: `overview.tsx`, `board.tsx`, `members.tsx`, `graph.tsx`, `raw.tsx`), the narrator's view.html frame (`narrator.tsx`), sprites (`art.tsx`), web replay keys (`keys.ts`) and post Markdown (`markdown.ts`, `rich.tsx`). `tests/` covers parsing, narrator views and pages, file allow-listing, tasks and waiting, channel routing and unread counts, the read cursor, messaging agy coordinators (against a stand-in `tests/bin/agy`), array methods the Android app lacks, member activity and Paseo step labels, alerts, timeline merging, reuse of a built Paseo swarm until an agent changes or goes stuck, the kept-reply store, replay, casting, art coverage, sprite gating and stepping, tab memoization, Markdown and GIF encoding.
