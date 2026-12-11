# paseo-swarm

A Paseo plugin that shows agent swarms as a live board, roster and mention graph: Antigravity `/swarm` swarms, Paseo subagent trees, and the native subagents Claude, Codex and Antigravity start themselves.

See [OVERVIEW.md](OVERVIEW.md) for behavior, data sources and limits.

```bash
bun install
bun run typecheck && bun test
paseo plugin install "$PWD"
paseo plugin reload paseo-swarm   # after edits
```

Layout: `server/` reads swarms (`agy.ts` from Antigravity files, `paseo.ts` from agent timelines) and renders GIFs (`gif.ts`), `shared/swarm.ts` holds the RPC contracts, `shared/replay.ts` the replay logic both sides use, `client/` draws the screens, `tests/` covers parsing and replay.
