# paseo-swarm

A Paseo plugin that draws your agents as a live tree: Paseo subagents plus the native subagents Claude, Codex and Antigravity start themselves.

See [OVERVIEW.md](OVERVIEW.md) for behavior and limits.

```bash
bun install
bun run typecheck && bun test
paseo plugin install "$PWD"
paseo plugin reload paseo-swarm   # after edits
```
