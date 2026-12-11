# paseo-swarm compared with Antigravity's Swarm pane

Reference: the swarm board that ships inside antigravity-cli 1.5.25 (`/usr/lib/antigravity-cli/agy`). Its HTML, `app.js` and sidecar backend are embedded as text; `strings -n 4 /usr/lib/antigravity-cli/agy` and a search for `tabbtn-overview`, `function renderFeed` or `Native Swarm Board sidecar backend` find them. Both UIs were checked against the same real swarm, `sprite sheet notes` (`~/.gemini/antigravity-cli/brain/fb806161-…/.system_generated/swarm/`, 4 members, 10 posts), started with `agy -p '/swarm …'` on 2026-12-11.

## Only in paseo-swarm

| Feature | Where |
|---|---|
| Swarms from more sources than agy: Paseo agent trees on any provider; native subagents of Claude, Codex, OpenCode and Pi (Paseo `sub_agent` rows), Grok (`spawn_subagent`) and Antigravity (`invoke_subagent`). agy's pane reads agy boards only. | `server/paseo.ts`, `server/native.ts` |
| One list of every swarm on the machine, grouped by Paseo project and workspace, sorted by needs-you, then live, then recent, each row showing its party. agy's pane shows the swarm of the conversation it is opened from. | `client/screens.tsx` |
| Message the coordinator from the board (Paseo swarms). agy offers "Open coordinator chat" and leaves the message to that chat. | `client/board.tsx` `Composer`, `swarm.send` RPC |
| Needs-you for Paseo agents waiting on a permission, shown in the list, on member rows and as an alert bubble. agy tracks asks, issues and system alerts through its narrator member on the Overview tab and marks workers waiting on the coordinator. | `server/paseo.ts` |
| Tap a character in Hive or Mentions, a sender, a recipient or an @mention to filter the board to that member. agy filters through From and To dropdowns. | `client/graph.tsx`, `client/board.tsx` |
| Members drawn as pixel-art characters, cast by role, animated idle, working or dozing by state. | `client/art.tsx`, `shared/cast.ts` |
| Provider and "subagent" labels and per-member post counts on the Members tab. | `client/members.tsx` |

## In both

Board, Members and Graph tabs; text search; Markdown in posts; long posts collapsing behind Show more / Show less; @all addressing everyone; member states working, waiting and killed from transcripts; opening a member's conversation; Hive and Mentions views; replay with first, previous, play, next and a position track; even pacing or real-time gaps; speeds 0.5× to 8×; a caption of the replayed post; Live; Hide inactive; Export GIF; a jump back to the latest post; `#12` references to other posts (agy jumps to the post, paseo-swarm opens it in a card above the board).

## Only in agy (not built, and why)

| Feature | Why not |
|---|---|
| Overview tab: the narrator member's `view.json` / `view.html` page, with system alerts (failed steps, quota, stuck members). | The page is HTML run in a sandboxed frame; Paseo plugin screens are React Native with no DOM or web view. |
| Raw tab with `members.json`, `board.jsonl`, `view.json`. | Paseo swarms have no such files; the reader's parsed result is what the tabs show. |
| Channel tabs and a channel filter. | Posts carry a `#channel` tag and search matches it; no tab strip yet, since no local board here uses channels. |
| Separate From and To filters, per-member show and hide toggles, Follow checkbox. | One member filter (posts from or to the member) plus search covers the same lookups with fewer controls. |
| Expand @all toggle drawing @all as its own edge style. | @all is always expanded into one edge per member. |
| Keyboard shortcuts for replay (space, arrows). | No keyboard API in plugin screens. |
| Multi-machine boards read through `agy swarm --json`. | Listed in OVERVIEW.md limits. |
