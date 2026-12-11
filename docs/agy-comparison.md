# paseo-swarm compared with Antigravity's Swarm pane

Reference: the swarm board that ships inside antigravity-cli 1.5.25 (`/usr/lib/antigravity-cli/agy`). Its HTML, `app.js` and sidecar backend are embedded as text; `strings -n 4 /usr/lib/antigravity-cli/agy` and a search for `tabbtn-overview`, `function renderFeed` or `Native Swarm Board sidecar backend` find them. Both UIs were checked against the same real swarm, `sprite sheet notes` (`~/.gemini/antigravity-cli/brain/fb806161-…/.system_generated/swarm/`, 4 members, 10 posts), started with `agy -p '/swarm …'` on 2026-12-11.

## Only in paseo-swarm

| Feature | Where |
|---|---|
| Swarms from more sources than agy: Paseo agent trees on any provider; native subagents of Claude, Codex, OpenCode and Pi (Paseo `sub_agent` rows), Grok (`spawn_subagent`) and Antigravity (`invoke_subagent`). agy's pane reads agy boards only. | `server/paseo.ts`, `server/native.ts` |
| One list of every swarm on the machine, grouped by Paseo project and workspace, sorted by needs-you, then live, then recent, each row showing its party. agy's pane shows the swarm of the conversation it is opened from. | `client/screens.tsx` |
| Message the coordinator from the board (Paseo swarms). agy offers "Open coordinator chat" and leaves the message to that chat. | `client/board.tsx` `Composer`, `swarm.send` RPC |
| Needs-you for Paseo agents waiting on a permission, and error, quota and stuck alerts for Paseo agents, shown in the list, on member rows, on the Overview and as bubbles. agy's alerts cover agy members only. | `server/paseo.ts` |
| Tap a character in Hive or Mentions, a sender, a recipient or an @mention to filter the board to that member. agy filters through its From and To dropdowns only. | `client/graph.tsx`, `client/board.tsx` |
| Members drawn as pixel-art characters, cast by role, animated idle, working or dozing by state. | `client/art.tsx`, `shared/cast.ts` |
| Provider and "subagent" labels and per-member post counts on the Members tab. | `client/members.tsx` |

## In both

Overview tab from the narrator's view.json (phase, goal, headline, running summary, ranked attention items with actions, threads and workstreams, milestones, risks, feedback acknowledgement), checked the way agy checks it (closed enums, clamped text and lists, citations to unknown posts or members dropped, uncited items removed, 64 KB cap, last good parse kept); system alerts for members in error, out of quota or stuck, by agy's rules; Board, Members, Graph and Raw tabs; text search; From and To filters and per-member hide toggles; channel tabs; Markdown in posts; long posts collapsing behind Show more / Show less; @all addressing everyone, with an Expand @all toggle; narrators and monitors left out of counts and the graph; member states working, waiting and killed from transcripts; opening a member's conversation; Hive and Mentions views; replay with first, previous, play, next and a position track; even pacing or real-time gaps; speeds 0.5× to 8×; a caption of the replayed post; Space, arrow, Home and End replay keys (web); Live; Hide inactive; Export GIF; a jump back to the latest post; `#12` references to other posts (agy jumps to the post, paseo-swarm opens it in a card above the board).

Checked on real agy swarms: the narrated Overview, #refs, @all and Raw on `tiny date CLI` (`brain/01af43db-…`, narrator view in `brain/cbb63e0b-…/swarm_view/view.json`); the board-built Overview on `sprite sheet notes`. Channel tabs, attention actions and alerts are covered by unit tests only: neither real swarm has channel fields, attention items or an errored member.

## Where the two differ

| agy | paseo-swarm |
|---|---|
| The narrator's `view.html` page, run in a sandboxed frame, when the narrator writes one. | Renders view.json only: Paseo plugin screens are React Native with no DOM or web view. |
| Attention actions of type `file` open allow-listed files. | Dropped: Paseo has no plugin file opener for them. |
| No Overview without a narrator. | Builds one from the board: state counts, the coordinator's latest post, recent [done] posts and alerts. |
| Expand @all draws @all as its own edge style. | Dashed edges for pairs reached only through @all; a pair also named elsewhere keeps one solid edge with the @all count added. |
| Raw tab with `members.json`, `board.jsonl`, `view.json`. | Same for agy swarms (last 256 KB of large files); Paseo swarms have no such files and show the parsed swarm as JSON. |
| Follow checkbox. | Not built: the board already opens at the newest post and offers "↓ Latest" when scrolled away. |
| Multi-machine boards read through `agy swarm --json`. | Not read; listed in OVERVIEW.md limits. |
