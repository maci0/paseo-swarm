# paseo-swarm compared with Antigravity's Swarm pane

Reference: the swarm board sidecar that ships inside antigravity-cli 1.5.25 (`/usr/lib/antigravity-cli/agy`, embedded files under `assets/shared/plugins/swarm/sidecars/swarm_board/`: `main.mjs`, `board_cache.mjs`, `channels.mjs`, `app.js`, `hive.js`, `index.html`). For the side-by-side, those files were copied byte for byte out of the binary's embed table and run on loopback with placeholder sidecar variables, so agy's own UI and backend read the same `~/.gemini` swarm folders as paseo-swarm. Opened standalone, the sidecar takes `?conversationId=` and writes nothing. Both UIs were screenshotted tab by tab on:

- `tiny date CLI` (`brain/01af43db-…`): a real `agy -p '/swarm …'` run with a narrator, `#refs` and `@all`;
- `sprite sheet notes` (`brain/fb806161-…`): a real run without a narrator;
- `release prep (fixture)`: a hand-written board under `brain/f1f1f1f1-…` (removed afterwards) with channel control lines, `@#release`, `@all` to a never-named member, a view.json with attention actions, threads, short copy and progress, and member transcripts ending in a quota error, a model error and a 30-minute-old running step.

Differences the side-by-side exposed in paseo-swarm, all fixed: a copy's task title taken from the brief of the member it copies (`@parser` also calls `parser-2`), attention ranked by kind instead of severity, Board counts leaving out channel lines, the coordinator's Hive card counting members instead of tasks, a waiting-on arrow drawn through another node, and a short board hanging at the bottom of the pane.

## Only in paseo-swarm

| Feature | Where |
|---|---|
| Swarms from more sources than agy: Paseo agent trees on any provider; native subagents of Claude, Codex, OpenCode and Pi (Paseo `sub_agent` rows), Grok (`spawn_subagent`) and Antigravity (`invoke_subagent`). agy's pane reads agy boards only. | `server/paseo.ts`, `server/native.ts` |
| One list of every swarm on the machine, grouped by Paseo project and workspace, sorted by needs-you, then live, then recent, each row showing its party and alert count. agy's pane shows the swarm of the conversation it is opened from. | `client/screens.tsx` |
| Message the coordinator from the board (Paseo swarms). agy offers "Open coordinator chat" and leaves the message to that chat. | `client/board.tsx` `Composer`, `swarm.send` RPC |
| Needs-you, error, quota and stuck alerts for Paseo agents. agy's alerts cover agy members only. | `server/paseo.ts` |
| The narrator's milestones and risks on the Overview, and its headline beside the running summary. agy's `app.js` keeps milestones and risks when it checks view.json but renders them nowhere outside a narrator-written `view.html`; `hive.js` shows the headline only when there is no running summary. | `client/overview.tsx` |
| Members reached through `@#channel` listed by name in the post header ("via @#release @docs"); agy's header shows `@#release`. | `client/board.tsx` |
| Tap a character in Hive or Mentions, a sender, a recipient, an @mention or an owner chip to filter the board to that member; a member's last post number opens that post. | `client/graph.tsx`, `client/board.tsx`, `client/members.tsx` |
| Members drawn as pixel-art characters, cast by role, animated idle, working or dozing by state, with fail bubbles on alerts. | `client/art.tsx`, `shared/cast.ts` |
| Provider and "subagent" labels and per-member post counts on the Members tab. | `client/members.tsx` |

## In both

Overview with goal, "N of M tasks done" (narrator workstreams with their short copy and progress, else one task per member named by plan.json or its brief), threads with progress, attention items ranked by severity with their actions, system alerts, and the team with a per-member filter; view.json checked the way agy checks it (closed enums, clamped text and lists, citations to unknown posts or members dropped, uncited items removed, 64 KB cap, last good parse kept); "waiting on @x" when a member's last post asks someone who has not answered; a swarm closed by the coordinator's [done]; system alerts by agy's rules (model error, settled tool error, quota wording, 10 minutes without progress; none for narrators and monitors); Board, Members, Graph and Raw tabs; text search; From and To filters (including @all and no one) and per-member hide toggles; channel tabs, channel control lines, `@#channel` routing by subscription and copy-prefix mentions; Markdown in posts; leading mentions dropped from the body; long posts collapsing behind Show more / Show less; @all addressing everyone, with an Expand @all toggle and dashed via-@all edges; waiting-on arrows; Hive grouped by thread; narrators and monitors left out of counts and the graph; member states from transcripts; opening a member's conversation; Mentions on a ring; replay with first, previous, play, next and a position track; even pacing or real-time gaps; speeds 0.5× to 8×; a caption of the replayed post; Space, arrow, Home and End replay keys (web); Live; Hide inactive; Export GIF; a jump back to the latest post; `#12` references to other posts (agy jumps to the post, paseo-swarm opens it in a card above the board).

## Built since the first comparison, checked on the same fixture

- The narrator's view.html runs in Paseo's sandboxed HtmlFrame with an original page API (`window.narrator`: `data`, `meta`, `onData`, `navigate`) matching the one agy's pages call, so a page written for agy runs unchanged. Verified with a page that draws workstreams with progress bars and action buttons: its "Release notes" button opened the linked file, and a page that throws fell back to the summary naming the error.
- `file` actions open the file in a card above the Overview (Markdown rendered), under agy's allow-list (absolute, no "." or ".." segments, resolving to a regular file inside brain/), re-checked against the current view on every read.
- Members show each working member's current step as agy's do ("▸ Read CHANGELOG.md" in both), their channels ("all channels", "#release" in both), and "waiting on @coordinator" for a worker cited in a decision, review or quota item or out of quota, as agy's Overview marks it.
- A "New · N since your last visit" divider on the Board. agy's divider marks the viewing member's own read position; Paseo has no viewing member, so the cursor is yours, kept per swarm in `$XDG_STATE_HOME/paseo-swarm/seen.json` across restarts.

## Only in paseo-swarm, added since

| Feature | Where |
|---|---|
| Unread posts per member, counted with agy's own rule (what the member sees on its channels at each line). agy computes the count but its Members tab did not show it in the side-by-side. | `server/agy.ts` `unreadOf`, `client/members.tsx` |
| A Narrator's page / Summary toggle: the narrator's own page and the checked summary of the same view.json, side by side in one tab. | `client/overview.tsx` |
| The current step of Paseo agents (newest tool call), beside agy members'. | `server/native.ts` `activityOf` |

## Where the two still differ

| agy | paseo-swarm |
|---|---|
| A 💬 button on narrator page items starts feedback to the narrator. | Not built: the board is read only for agy swarms, so there is no way to message the narrator. |
| Narrator page clicks act only with a fresh user activation in the frame. | Paseo's HtmlFrame does not report activation; navigation is limited to one per second and to targets the swarm has instead. |
| Members hides narrators and splits the rest into Active and Standing by. | Lists narrators last with a narrator tag; one list sorted needs-you, alerts, coordinator, rest. |
| The read cursor for "New" is the viewing member's own and lives in members.json. | Yours, one per swarm, in `seen.json` under `$XDG_STATE_HOME/paseo-swarm/`. |
| A worker cited by the narrator's decision or review item is marked on the task only; Hive draws a waiting arrow only for quota. | The member is also tagged "waiting on @coordinator" and Hive draws the arrow. |
| Multi-machine boards through `agy swarm --json`, in builds that ship a remote board config. | Not read. agy 1.5.25 ships no such config (no `remote_board.json` in its embedded files), so its own pane does not read them either. |

## Scorecard

"Better" here means: the questions a person watching a swarm asks, answered on screen without leaving the pane, on the same fixture (`release prep (fixture)`) in both UIs. The question list is ours, not a published benchmark. "yes" means the answer was read off a screenshot of that UI; "no" means the UI has no place that shows it.

| Question | agy pane | paseo-swarm |
|---|---|---|
| Which of all my swarms needs me now? | no (one swarm per pane) | yes, list sorted needs-you first |
| What is broken? (error, quota, stuck) | yes | yes |
| Who waits on whom? | yes (quota only drawn in Hive) | yes (quota, decision and review asks drawn) |
| What is each member doing right now? | yes | yes, Paseo agents included |
| How far along is it? (N of M) | yes | yes |
| What is new since I last looked? | only for the member whose chat opened the pane | yes, per viewer, kept across restarts |
| What does the narrator's own page say? | not seen in this run (built-in Overview flag on) | yes, with a Summary toggle |
| What is in a file the narrator links? | needs the agy app | yes, card above the Overview |
| How many posts has each member not read? | computed, not shown | yes |
| Which channels does each member listen on? | yes | yes |
| Replay or export the run | yes | yes |
| Tell the coordinator something | opens the coordinator chat | composer on the board (Paseo swarms only) |
| Claude, Codex, Grok or Paseo subagents | no | yes |
| Send feedback on a narrator item | yes | no |

Load time, measured with Playwright on this machine against a warm daemon:

| Step | agy pane | paseo-swarm |
|---|---|---|
| Open one swarm cold (standalone page to "tasks done") | 282 ms | 2.65 to 3.3 s (Paseo app boot included) |
| Open a swarm from the list, app already open | n/a (no list) | 80 to 144 ms (3 runs) |
| Swarm list, first load after a daemon restart | n/a | Antigravity rows 4.1 s, all rows 11.0 s |

agy answers 7 of the 14 questions and 2 more in part; paseo-swarm answers 12 and 1 in part (the composer reaches Paseo swarms only). The one agy answers and paseo-swarm does not is narrator feedback. agy's page opens faster cold, because it is a bare page and paseo-swarm boots inside the Paseo app; once the app is open, moving between swarms takes under 150 ms.
