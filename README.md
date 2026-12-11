# paseo-swarm

A Paseo plugin that shows agent swarms as a live board, roster and mention graph, drawn as a party of pixel-art adventurers: Antigravity `/swarm` swarms, Paseo subagent trees, and the native subagents Claude, Codex, Grok and Antigravity start themselves.

![Hive view of a 49-member Claude swarm](docs/hive.png)

See [OVERVIEW.md](OVERVIEW.md) for behavior, data sources and limits, and [docs/agy-comparison.md](docs/agy-comparison.md) for a feature-by-feature comparison with Antigravity's own Swarm pane.

```bash
bun install
bun run typecheck && bun test
paseo plugin install "$PWD"
paseo plugin reload paseo-swarm   # after edits
```

Layout: `server/` reads swarms (`agy.ts` from Antigravity files, `paseo.ts` and `timeline.ts` from agent timelines, `native.ts` for provider subagent calls) and renders GIFs (`gif.ts`); `server/art.ts` is generated from `assets/art/` by `scripts/embed-art.ts`. `shared/` holds the RPC contracts (`swarm.ts`), replay logic (`replay.ts`) and character casting (`cast.ts`). `client/` draws the screens, sprites (`art.tsx`) and post Markdown (`markdown.ts`, `rich.tsx`). `tests/` covers parsing, timeline merging, replay, casting, art coverage, Markdown and GIF encoding.
