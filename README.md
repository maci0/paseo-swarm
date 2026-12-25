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

Requires Bun 1.5.0 (pinned identically in `.tool-versions`, `engines` and
`packageManager` in `package.json`, and CI; `bun run check`, the test
preload, and `bun run typecheck` refuse any other Bun). See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, the single-test loop, watch mode, and regenerating generated files.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run check   # lints, typecheck and tests, as in CI; per-test times in .gate/
bun run pack    # reproducible install tarball (pinned env/modes; see CONTRIBUTING.md)
paseo plugin install "$PWD"
paseo plugin reload paseo-swarm   # after edits
```

### Layout

`server/` reads swarms on the daemon's machine and pushes updates:

- `agy.ts` reads Antigravity files, `paseo.ts` and `timeline.ts` read agent timelines, `native.ts` maps provider subagent calls.
- `agy-watch.ts` watches folders with `fs.watch` and deadline timers; `paseo-watch.ts` uses Paseo's agent-list and timeline subscriptions; `timers.ts` holds the timer and clock guards both use.
- `overview.ts` checks narrator views and plan.json, `channels.ts` routes `@#channel` posts by subscription, `seen.ts` keeps your read cursor per swarm.
- `agysend.ts` messages an agy CLI coordinator over stdin (`agy -r <conversation> --input-format stream-json --output-format stream-json -p=`).
- `gif.ts` renders GIFs. `art.ts` is generated from `assets/art/` by `scripts/embed-art.ts`.

`shared/` is used by both sides: `swarm.ts` holds the RPC and subscription schemas, `replay.ts` the replay logic, `tasks.ts` the task and waiting model behind Overview, Members and Hive, `narrator.ts` the narrator page's data and navigation checks, `cast.ts` the character casting.

`client/` draws the screens:

- `screens.tsx` has the list and the swarm screen; each tab has its own file: `overview.tsx`, `board.tsx`, `members.tsx`, `graph.tsx`, `raw.tsx`. `bits.tsx` holds shared parts, `messages.ts` the message being written to each swarm.
- `narrator.tsx` frames the narrator's view.html, `art.tsx` draws sprites, `keys.ts` handles the web replay keys, `markdown.ts` and `rich.tsx` render posts.
- `stash.ts` keeps the last reply per screen in the browser, so a cold open draws at once.

`tests/` has the tests, with a stand-in agy CLI in `tests/bin/agy`. `hermes.test.ts` refuses the `Array.prototype` methods the phone apps lack (`toSorted`, `toReversed`, `toSpliced`, `findLast`, `findLastIndex`, `with`).

`scripts/` has the gate, the lints and the art and packaging tools; `bun run help` lists them.
