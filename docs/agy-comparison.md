# paseo-swarm compared with Antigravity's Swarm pane

Reference: the swarm board sidecar that ships inside antigravity-cli 1.5.25 (`/usr/lib/antigravity-cli/agy`, embedded files under `assets/shared/plugins/swarm/sidecars/swarm_board/`: `main.mjs`, `board_cache.mjs`, `channels.mjs`, `app.js`, `hive.js`, `index.html`). For the side-by-side, those files were copied byte for byte out of the binary's embed table and run on loopback with placeholder sidecar variables, so agy's own UI and backend read the same `~/.gemini` swarm folders as paseo-swarm. Opened standalone, the sidecar takes `?conversationId=` and writes nothing. Both UIs were screenshotted tab by tab on:

- `tiny date CLI` (`brain/01af43db-…`): a real `agy -p '/swarm …'` run with a narrator, `#refs` and `@all`;
- `sprite sheet notes` (`brain/fb806161-…`): a real run without a narrator;
- `release prep (fixture)`: a hand-written board under `brain/f1f1f1f1-…` (removed afterwards) with channel control lines, `@#release`, `@all` to a never-named member, a view.json with attention actions, threads, short copy and progress, and member transcripts ending in a quota error, a model error and a 30-minute-old running step.

Differences the side-by-side exposed in paseo-swarm, all fixed: a copy's task title taken from the brief of the member it copies (`@parser` also calls `parser-2`), attention ranked by kind instead of severity, Board counts leaving out channel lines, the coordinator's Hive card counting members instead of tasks, a waiting-on arrow drawn through another node, and a short board hanging at the bottom of the pane.

## Only in paseo-swarm

| Feature | Where |
|---|---|
| Swarms from more sources than agy: Paseo agent trees on any provider; native subagents of Claude, Codex, OpenCode, Pi and Oh My Pi (Paseo `sub_agent` rows), Grok (`spawn_subagent`) and Antigravity (`invoke_subagent`). agy's pane reads agy boards only. | `server/paseo.ts`, `server/native.ts` |
| One list of every swarm on the machine, grouped by Paseo project and workspace, sorted by needs-you, then live, then recent, each row showing its party and alert count. agy's pane shows the swarm of the conversation it is opened from. | `client/screens.tsx` |
| Message the coordinator of a Paseo swarm from the board (agy CLI swarms: see "added since" below). agy offers "Open coordinator chat" and leaves the message to that chat. | `client/board.tsx` `Composer`, `swarm.send` RPC |
| Needs-you, error, quota and stuck alerts for Paseo agents. agy's alerts cover agy members only. | `server/paseo.ts` |
| The narrator's milestones and risks on the Overview, and its headline beside the running summary. agy's `app.js` keeps milestones and risks when it checks view.json but renders them nowhere outside a narrator-written `view.html`; `hive.js` shows the headline only when there is no running summary. | `client/overview.tsx` |
| Members reached through `@#channel` listed by name in the post header ("via @#release @docs"); agy's header shows `@#release`. | `client/board.tsx` |
| Tap a character in Hive or Mentions, a sender, a recipient, an @mention or an owner chip to filter the board to that member; a member's last post number opens that post. | `client/graph.tsx`, `client/board.tsx`, `client/overview.tsx`, `client/members.tsx` |
| Members drawn as pixel-art characters, cast by role, animated idle, working or done by state, with fail bubbles on alerts. | `client/art.tsx`, `shared/cast.ts` |
| Provider and "subagent" labels and per-member post counts on the Members tab. | `client/members.tsx` |

## In both

Overview with goal, "N of M tasks done" (narrator workstreams with their short copy and progress, else one task per member named by plan.json or its brief), threads with progress, attention items ranked by severity with their actions, system alerts, and the team with a per-member filter; view.json checked the way agy checks it (closed enums, clamped text and lists, citations to unknown posts or members dropped, uncited items removed, 64 KB cap, last good parse kept); "waiting on @x" when a member's last post asks someone who has not answered; a swarm closed by the coordinator's [done]; system alerts by agy's rules (model error, settled tool error, quota wording, 10 minutes without progress; none for narrators and monitors); Board, Members, Graph and Raw tabs; text search; From and To filters (including @all and no one) and per-member hide toggles; channel tabs, channel control lines, `@#channel` routing by subscription and copy-prefix mentions; Markdown in posts; leading mentions dropped from the body; long posts collapsing behind Show more / Show less; @all addressing everyone, with an Expand @all toggle and dashed via-@all edges; waiting-on arrows; Hive grouped by thread; narrators and monitors left out of counts and the graph; member states from transcripts; opening a member's conversation; Mentions on a ring; replay with first, previous, play, next and a position track; even pacing or real-time gaps; speeds 0.5× to 8×; a caption of the replayed post; Space, arrow, Home and End replay keys (web); Live; Hide inactive; Export GIF; a jump back to the latest post; `#12` references to other posts (agy jumps to the post, paseo-swarm opens it in a card above the board).

## Built since the first comparison, checked on the same fixture

- The narrator's view.html runs in Paseo's sandboxed HtmlFrame with an original page API (`window.narrator`: `data`, `meta`, `onData`, `navigate`, `feedback`) matching the one agy's pages call, so a page written for agy runs unchanged. Verified with a page that draws workstreams with progress bars and action buttons: its "Release notes" button opened the linked file, and a page that throws fell back to the summary naming the error.
- `file` actions open the file in a card above the Overview (Markdown rendered), under agy's allow-list (absolute, no "." or ".." segments, resolving to a regular file inside brain/), re-checked against the current view on every read.
- Members show each working member's current step as agy's do ("▸ Read CHANGELOG.md" in both), their channels ("all channels", "#release" in both), and "waiting on @coordinator" for a worker cited in a decision, review or quota item or out of quota, as agy's Overview marks it.
- A "New · N since your last visit" divider on the Board. agy's divider marks the viewing member's own read position; Paseo has no viewing member, so the cursor is yours, kept per swarm in `$XDG_STATE_HOME/paseo-swarm/seen.json` across restarts.
- Members in agy's Active and Standing by sections, under a Needs attention section for members that need you or have an alert; narrators and monitors, which agy hides, get a section of their own.

## Only in paseo-swarm, added since

| Feature | Where |
|---|---|
| Unread posts per member, counted with agy's own rule (what the member sees on its channels at each line). agy computes the count but its Members tab did not show it in the side-by-side. | `server/agy.ts` `unreadOf`, `client/members.tsx` |
| A Narrator's page / Summary toggle: the narrator's own page and the checked summary of the same view.json, side by side in one tab. | `client/overview.tsx` |
| The current step of Paseo agents (newest tool call), beside agy members'. | `server/native.ts` `activityOf` |
| Message an agy CLI swarm's coordinator from the board and read its chat reply there; agy keeps both in the coordinator's chat. | `server/agysend.ts`, `client/board.tsx` `ExchangeCard` |
| 💬 Feedback under each attention item of the Summary, beside the page's own. | `client/overview.tsx` |

## Where the two still differ

| agy | paseo-swarm |
|---|---|
| Narrator page clicks act only with a fresh user activation in the frame. | Paseo's HtmlFrame does not report activation; page clicks (navigate and feedback) are limited to one per second and to targets the swarm has. |
| The read cursor for "New" is the viewing member's own and lives in members.json. | Yours, one per swarm, in `seen.json` under `$XDG_STATE_HOME/paseo-swarm/`. |
| A worker cited by the narrator's decision or review item is marked on the task only; Hive draws a waiting arrow only for quota. | The member is also tagged "waiting on @coordinator" and Hive draws the arrow. |
| Messages to the coordinator are typed in its own chat, in the agy app. | Typed on the board: `agy -r <coordinator> --input-format stream-json --output-format stream-json -p=` resumes the conversation in the workspace agy recorded, refused while it is mid-turn; the chat reply shows above the composer. Swarms of the Antigravity app (not the CLI) stay read only. |
| Multi-machine boards through `agy swarm --json`, in builds that ship a remote board config. | Not read. Neither agy 1.5.25 nor agy 1.6.3 ships `remote_board.json` in its embedded files, so its own pane does not read them either. |

## Rechecked against agy 1.6.3

Code-only comparison against the embedded swarm board files in `/usr/lib/antigravity-cli/agy` 1.6.3 (`assets/shared/plugins/swarm/sidecars/swarm_board/`: `main.mjs`, `board_cache.mjs`, `channels.mjs`, `app.js`, `hive.js`, `index.html`, `narrator_bootstrap.js`). The 1.5.25 side-by-side screenshots and timings below were not re-run.

What matches 1.6.3:
- `members.json` and `board.jsonl` paths and flat, `v1/<realm>/<actor>/<leaf>`, and `v2/<realm>/<actor>/<hint>/<leaf>` layouts (`@` allowed inside actor segments only, `..` rejected), `view.json` / `view.html` fallback to `<brain>/<narrator>/swarm_view/` capped at 64 KB, and `plan.json` read when there is no narrator view.
- `channels.mjs` mention word boundaries, copy-prefix matching, role defaults (`coordinator`, `narrator`, `monitor` see `*`), control-line replay, `@#channel` active-channel routing, and `memberView` / `visibleUnread` rules.
- `STUCK_MS` (10 min), `STEP_ERROR_SETTLE_MS` (60 s), model-error immediate alert vs settled tool-error alert, narrator/monitor excluded from system alerts, and `canonicalFile` / `brainFileResolved` allow-list (`4096` chars, absolute, no `%`/NUL/backslash/`.`/`..`, realpath under `brain/`, regular file, max 64 file actions).
- `remote_board.json` is still absent from agy 1.6.3's embedded files (`url_hosts.json` is also absent).
- Workstream states in `view.json` stay the same six (`queued`, `active`, `blocked`, `review`, `done`, `failed`), and `short` (`title` 60 / `line` 90) and `progress` object/percent/note parsing match.

Fixed to match 1.6.3:
- Without a narrator view, a killed non-native member before posting or after a failed step counts as `stopped` instead of `done`, and a live member with an error, quota or stuck alert counts as `blocked` instead of `active`/`review`/`done`/`queued` (`hive.js`: `const fallbackState = (x, lp) => x.killed ? (x.trouble || !lp ? 'stopped' : 'done') : (x.trouble || x.status==='waiting_on') ? 'blocked' : ...`). The Overview renders `stopped` with `■`, groups it with `done`, and appends ` · K stopped` to `N of M tasks done`.
- Killed agy member after a failed step: `server/agy.ts` reads killed members' transcripts lazily, cached by `(ino, size, mtimeMs)` stamp, never watches them, counts a failed last step at once instead of after 60 seconds, keeps `alert: null` (no alert or badge), and sets optional `stepFailed: true` so `shared/tasks.ts` marks the task `stopped` (`main.mjs:1161,1179`, `main.mjs:895`).
- Transcript turn-end and UI-only system messages: `server/agy.ts` ports `turnEnded` and `isUiOnlySystemMessage` (`main.mjs:512-519,700-721`) in `idleFromTranscript` and `lastStepOf`: UI-only `SYSTEM_SDK` cards do not reopen a turn or mask a preceding failure, torn final lines and non-`GENERIC`/non-`PLANNER_RESPONSE` steps return `false` (working), and `swarm_wait` requires all call results in with its own result `DONE`.
- Coordinator `needsYou`: `server/agy.ts` follows `finalReply` and `replyQuestion` (`main.mjs:782-817`) so `needsYou` comes from a question in the coordinator transcript's final chat reply, not from the last board post; it also exposes that `question` and clears both when the swarm is closed (`swarmClosed`).
- Waiting-on clearing: on Antigravity swarms, `shared/tasks.ts` clears `waiting_on` on any later post by the target (`hive.js:981` `maxSeqByAgent`), not only a reply addressed back to the asker; on Paseo swarms, only a post addressed to the asker clears it.
- Narrator ranking: `shared/narrator.ts` and `server/agy.ts` rank narrators by numeric suffix (`narrator-10` > `narrator-2`, `main.mjs:851-872`).
- Conversation folders: `server/agy.ts` and `server/agy-watch.ts` support `v2/<realm>/<actor>/<hint>/<leaf>` and `@` inside `v1`/`v2` actor segments (`main.mjs:35-48`) while rejecting `..` and keeping product, realm, hint and leaf restricted to `SAFE_SEGMENT`.

Deliberate differences from 1.6.3:
- `url` actions: paseo-swarm allows any `https:` URL without credentials; agy restricts `url` actions to `docs.google.com` and subdomains (plus optional `url_hosts.json`; `main.mjs:129`, `app.js:2722`).
- `QUOTA_RE`: paseo-swarm also matches `usage limit` and `exhausted.*capacity` beyond agy's `/RESOURCE_EXHAUSTED|quota|\b429\b|exhausted your capacity|rate.?limit/i` (`main.mjs:124`).
- `meta.members` status in `narrator`: paseo-swarm also sends `needs_you`; agy sends `working` / `waiting` / `killed`.
- Background commands: agy keeps a member `working` (and not stuck) while a non-daemon `run_command` has no stop notice in the transcript or `messages/undelivered/` (`main.mjs` `backgroundCommands`, `activeBackgroundCommands`).
- Uncited `view.json` items: paseo-swarm drops uncited items and refs past head or off roster; agy's `app.js` keeps them marked `uncited: true` / `unverified: true`.

Open points and larger new features in 1.6.3 (not built here):
- `file` actions: agy checks `VIEW_LISTS = ['attention', 'workstreams', 'milestones', 'risks']` (`main.mjs:1011`); paseo-swarm parses `actions` on `attention` only.
- Other `view.json` / chrome differences: agy defaults to built-in Overview rather than `view.html` (`prefs.plain`), treats whitespace-only `view.html` as empty (`main.mjs:983`), adds a `stale` badge (`STALE_LAG = 10`, `STALE_IDLE_MS = 60_000`), reads `progress.label` and `view.json`'s `now` map, and gives a narrator whose last step failed state `paused` (`main.mjs:923`).
- Larger new features: progress reel (`reel.frames` + `Screenshot:` worker posts + `/api/frame`), `@monitor` `[stall]` banner (`hive.js`), wakeup-post display before a woken worker's first planner step (`hive.js`), floating hover feedback button and `ResizeObserver` height reporting in `narrator_bootstrap.js`, `SWARM_OVERVIEW` / `SWARM_GRAPH_TAB` / `SWARM_RAW_TAB` flags, and `board_cache.mjs` incremental readers + `/api/swarm` delta/tail paging.

## Scorecard

Checked on 2026-12-11 against the final state, on the fixture (`release prep (fixture)`) in both UIs and, for messaging, on the real `tiny date CLI` swarm. agy's pane ran standalone from its own extracted files, so anything it hands to the agy app (opening a file or a chat) could not be exercised and is marked "not checked", not "no". A cell reads "yes" only when the answer was read off a screenshot of that UI.

What the user asked for:

| Request | agy pane | paseo-swarm |
|---|---|---|
| Works with agy swarms | yes | yes |
| Works with Claude, Codex, OpenCode, Pi, Oh My Pi, Grok, Antigravity and Paseo subagents | no | yes |
| Cute pixel-art visuals with animation | partly: small bee icons; animation not checked | yes: JRPG characters cast by role, idle, working and done loops, fail bubbles |
| Expand board messages and read them | yes | yes |
| Main overview grouped by workspace | no: no list of swarms | yes |

Questions someone watching a swarm asks (our list, not a published benchmark):

| Question | agy pane | paseo-swarm |
|---|---|---|
| Which of all my swarms needs me now? | no: one swarm per pane | yes: list sorted needs-you first, grouped by workspace |
| What is broken? (error, quota, stuck) | yes | yes |
| Who waits on whom? | yes: Hive draws quota waits only | yes: quota, decision and review asks drawn |
| What is each member doing right now? | yes | yes: Paseo agents included |
| How far along is it? (N of M) | yes | yes |
| What is new since I last looked? | partly: for the member whose chat opened the pane | yes: per viewer, kept across restarts |
| What does the narrator's own page say? | yes | yes: same page, same item order, plus a Summary toggle |
| What is in a file the narrator links? | not checked: opens through the agy app, absent standalone | yes: card above the Overview |
| How many posts has each member not read? | no: computed, not shown | yes |
| Which channels does each member listen on? | yes | yes |
| Replay or export the run | yes | yes |
| Tell the coordinator something | not checked: opens the coordinator chat in the agy app | partly: composer for Paseo and agy CLI swarms, with the chat reply shown; not agy app swarms |
| Send feedback on a narrator item | not checked: 💬 opens the coordinator chat in the agy app | partly: 💬 on the page and the Summary prefill the composer; same reach as above |
| Claude, Codex, OpenCode, Pi, Oh My Pi, Grok, Antigravity or Paseo subagents | no | yes |

Counted over both tables (19 rows): agy 9 yes, 2 partly, 5 no, 3 not checked; paseo-swarm 17 yes, 2 partly, 0 no, 0 not checked. Every row agy answers, paseo-swarm answers too; its two "partly" rows are messaging, which reaches Paseo and agy CLI swarms but not swarms of the Antigravity app.

The page itself, side by side: both render the narrator's view.html with the same items in the same order (agy hands the page attention ranked by kind, then severity), the same 💬 Feedback buttons, a status line ("watching · read #11 of 12 · updated …") and a "Tell the coordinator" hint. Screens checked at a 390×844 viewport (web): Overview, Board, Members and Graph lay out in one column with nothing clipped. In the Paseo 0.20.2 Android app (the release APK, SHA-256 matching the GitHub release, on an API 37 arm64 emulator, connected to this daemon over an SSH tunnel), the swarm list, Overview, Board, Members, Graph and the narrator's page all render, the page's 💬 Feedback opens the composer, and the composer stays above the keyboard. That check found and fixed two bugs: `Array.prototype.toSorted` is missing in the app's JavaScript engine (the narrator page failed with "undefined is not a function"), and the app does not resize plugin screens for the keyboard (the composer sat under it). In the Paseo 0.20.2 iOS app (a Release simulator build from the v0.20.2 tag, on an iPhone 18 Pro simulator with iOS 27.2, reaching this daemon through the Mac's own daemon), the swarm list, Overview, Board, Members, Graph and Raw render with their sprites, and the list's Live marker and the Members row's current step update while an agent works. Rechecked after the sidebar popover change: it opens as a bottom sheet and a row opens its swarm; on the Antigravity swarm `tiny date CLI`, Overview shows the narrator's goal, tasks and threads, Board shows `#` references, channel tags and the coordinator's chat reply above the composer, Members has Standing by and Narrators and monitors sections, Graph has Hive with replay, pacing, speed, Live and Export GIF, and Raw lists members.json, board.jsonl and view.json.

Load time on the final state, measured with Playwright (web) on this machine against a warm daemon, same swarm (`tiny date CLI`) in both, until "tasks done" shows:

| Step | agy pane | paseo-swarm |
|---|---|---|
| Open the swarm's page from cold (5 runs) | 51 to 75 ms (bare page, 3 runs) | 1.11 to 1.21 s, of which the Paseo app itself takes 0.48 to 0.77 s |
| Open it from the swarm list (3 runs) | n/a (no list) | 197 to 385 ms |
| Swarm list, first load after a daemon restart | n/a | Antigravity rows 4.1 s, all rows 11.0 s (measured before the last two changes) |

After keeping the last reply in the browser and fetching on hover (same machine, same swarm, timed in the page from navigation start or from the click to the first DOM change showing "tasks done"):

| Step | before | after |
|---|---|---|
| Cold page load until "tasks done" (3 runs each) | 0.93 to 1.25 s | 0.72 to 0.82 s |
| Plugin screen's first paint until "tasks done" | 258 to 333 ms (waiting on the reply behind 1.2 MB of the app's own startup traffic) | 0 ms: the saved copy draws in the screen's first paint; the reply lands 285 to 328 ms later |
| Click in the list until "tasks done" (row hovered 300 to 400 ms first) | 99 to 135 ms | 30 to 48 ms (8 runs, one warm-up at 156 ms left out) |
| Drawing the swarm: first paint with the full Overview minus first paint with "Loading…", median of 8 alternating runs, two sessions | n/a | 8.6 and 10.8 ms |

The plugin's own share of opening a swarm is now drawing it, 9 to 11 ms; the rest of a cold load is the Paseo app starting, and of a list click the app's navigation (about 26 ms to a "Loading…" first paint). The swarm.get handler itself takes 1 to 4 ms for this 7.5 KB swarm; its 50 to 330 ms round trip is the app's socket. Swarms whose serialized reply is over 262144 characters (large Paseo trees) are not kept and still wait for the reply on a cold open; where the app exposes no localStorage (React Native does not by default; not checked in the phone apps), a cold open waits for the reply and later opens draw from memory.

Opening the Swarms screen from the sidebar of an already loaded app, on the build with change-driven subscriptions, timed in the page from the click to the first DOM change showing a swarm row (24 rows, saved copy in localStorage; 5 runs): 80 to 87 ms. Chrome's `Performance.getMetrics` over the same click: style recalculation 52 to 64 ms, script 27 to 53 ms, layout 2 ms, about 960 new DOM nodes; a sampled profile puts 2 to 3 ms of the script in the plugin's bundle. Paseo's own screens opened the same way, until the DOM stops changing for 150 ms (3 runs each): Schedules (158 new nodes) 70 to 73 ms with 88 ms of style recalculation, History (1142 new nodes) 267 to 284 ms with 245 ms. Setting `content-visibility: auto` on the list rows did not lower the style time (54 to 61 ms), so it was not kept. That floor is the Paseo app's screen change, which takes 70 ms for its smallest screen, so the sidebar row now opens the list in a popover, which changes no route: the same click reaches a swarm row in 13 to 17 ms and paints in 23 to 27 ms (6 runs; the popover's own 931 nodes cost 6 to 7 ms of style recalculation). The popover's computed opacity is 1 by the first check after the click (18 to 21 ms, 3 runs), so the host adds no visible fade. Opening one swarm (`BOSS`, 875 posts), row hovered 400 ms first, until "tasks done" is in the page (5 runs each): from the full list 27 to 42 ms (painted 83 to 106 ms); from the popover 74 to 78 ms (painted 86 to 89 ms), because leaving a Paseo screen pays the route-change restyle again. agy's 51 to 75 ms is the same "tasks done" mark on a bare page.

Most of that restyle came from another installed plugin, not from Paseo or this one: win2k-theme 0.2.4 kept its stylesheet in the page under every theme, and its `:has()` rules (such as `#root:has([data-testid^="sidebar-"]:focus-within)`) made Chrome restyle the whole document on each sidebar click (about 11,300 elements, 52 ms, twice, in a trace). win2k-theme 0.2.5 adds the stylesheet only while its theme is selected. With 0.2.5 installed and the System theme, 5 runs each, the row hovered with the pointer for 400 ms first (so the swarm is prefetched, as it is for a mouse user), until the text is in the page / painted:

| Path | `tiny date CLI` (agy's workload) | `BOSS` (875 posts) |
|---|---|---|
| Sidebar to swarm list (popover) | 12 to 18 / 19 to 27 ms | 13 to 19 / 21 to 31 ms |
| Popover to the swarm | 30 to 39 / 36 to 47 ms | 31 to 39 / 39 to 50 ms |
| Full list to the swarm | 26 to 42 / 38 to 64 ms | 29 to 34 / 43 to 54 ms |

An earlier run that sent synthetic `pointerover` events instead of moving the pointer did not trigger the prefetch, and `BOSS` then took 58 to 88 ms waiting on the daemon. A sampled profile of a hovered `BOSS` open puts 4 ms in this plugin's bundle. Every path is below agy's 51 to 75 ms on both swarms; agy cannot show `BOSS`, a Paseo swarm, at all. A cold page load is not: 750 to 818 ms until "tasks done" (5 runs), with the Paseo sidebar up at 190 to 233 ms. In a network trace the app asks for no plugin until 727 ms: its own agent list returns at 594 ms (sent at 406 ms) and the hosts it reaches through other daemons answer between 422 and 716 ms. A sampled profile of the whole cold load puts 1 ms in this plugin's bundle; once the bundle runs, the saved copy draws in its first paint.

The full list to the swarm row above ran as one task in the click handler: the app's route change, the list's unmount and the swarm's mount, all before the first paint. The Swarms screen now draws the pressed swarm in place from the client's cached copy, over the list (hidden, not unmounted), and changes the route after that frame; that stand-in opens no subscription and does not move the read cursor, so each open still sends one hover prefetch, one `swarm.seen` and one `swarm.get.watch`, and Back still returns to the list. Timed from the pointer press until a node holding "tasks done" is added (the marker reads only added nodes, since `innerText` forces a layout), 8 runs each, row hovered 400 ms first: before, `tiny date CLI` 41.5 to 87.3 ms and `BOSS` 42.6 to 57.3 ms; after, 10.5 to 18 ms and 10.8 to 16.2 ms, apart from a 36.8 ms first open after the page load. A Chrome trace (6 runs) puts the first paint after that text at 18.2 to 22.3 ms, with tracing on. The route change still runs, as a 70 to 98 ms task after the paint. Checked in the Paseo iOS app too (full list to `BOSS` and back).

What holds the plugin back, from the WebSocket frames of 3 cold loads (Paseo web app 0.20.2-bun.119): the app sends its socket hello at 232 to 278 ms, its subscription to plugin catalog events is answered at 250 to 309 ms, and the catalog request still leaves only at 684 to 806 ms. In between, the page logs long tasks of 130 to 160 ms (twice) and 55 to 70 ms: the app rendering its own sidebar, agent list and routed hosts. The app's catalog sync awaits the provider snapshot before asking for the catalog (`refresh()` in `packages/app/src/plugins/catalog-sync-model.ts`), but that snapshot returns 10 to 30 ms after the subscription. Serving a copy of the app bundle with both requests made together moved nothing: catalog request 38 to 217 ms after the subscription either way, "tasks done" 855 to 1343 ms unchanged against 941 to 1364 ms changed (4 runs each, both served through the same request interception, which skips the browser's code cache). The daemon is not the hold-up either: its event-loop delay over the same window is 10 ms at p50 and 25 ms at most, and it spends about 136 ms of CPU per cold load, against 4 ms in this plugin's process (10 loads). Even with plugins loaded the moment the socket opens, a cold load would start at the app's 230 to 300 ms to hello, so no change to this plugin or to the catalog order brings it near agy's bare page. The floor under that is the app's own bundle, which any plugin code runs after: 12.2 MB decoded, fetched by 50 to 126 ms and done evaluating (`domContentLoadedEventEnd`) at 65 to 172 ms (5 cold loads, Navigation and Resource Timing), before the app has drawn anything.

agy is faster at showing one swarm: it is a bare page, while paseo-swarm runs inside the Paseo app, which takes 0.48 to 0.77 s to show its own sidebar before any plugin runs. Two changes brought the cold open from 2.0 to 3.1 s down to 1.1 to 1.2 s: opening a swarm used to scan every conversation folder under ~/.gemini (about 3000 here) on each poll and now goes straight to the folder the swarm id names; and the 1 MB of sprite sheets, which share the daemon socket with the swarm data, are now requested after the data arrives, so text shows first and characters about 50 ms later.

## CPU

Browser, measured with Chrome's `Performance.getMetrics` and a count of RPC frames sent on the daemon WebSocket, over 10 s windows, in one Playwright flow: open the swarm list, open `tiny date CLI` from it, measure Overview, switch to Board and measure, then mark the tab hidden and measure. Baseline is commit e21ca6e, run in the same session and flow as the candidate; candidate figures are two runs.

| 10 s window | before | after |
|---|---|---|
| Overview: main-thread busy | 0.66 s | 0.28 to 0.51 s |
| Overview: layouts, style recalcs | 62, 105 | 0, 59 to 60 |
| Board: main-thread busy (99 sprites mounted) | 1.58 s | 0.10 to 0.13 s |
| Board: layouts, style recalcs | 59, 104 | 0, 2 to 4 |
| Polls while a swarm is open | 5 swarm.get + 4 swarm.list (the covered list kept polling) | 5 swarm.get |
| Hidden tab: main-thread busy | 1.15 s | 0.03 to 0.10 s |
| Hidden tab: polls, layouts, style recalcs | 0, 59, 104 | 0, 0, 0 to 6 |

Three earlier changes: a sprite frame moves the sheet with `transform` instead of `left`/`top`, so a tick is a composite and not a layout; the sprite clock and polling stop while the screen is covered (the host marks a covered plugin screen's action scope inactive) or the app is not active (AppState, which follows tab visibility on the web); and board rows hold one frame, so a long board does not re-render every avatar 6 times a second.

Follow-up client pass on `tiny date CLI` (same flow: open the swarm list, open `tiny date CLI`, measure each tab for 10 s idle via Chrome DevTools Protocol `Performance.getMetrics`, then switch to another tab so the swarm tab is hidden; isolated profile with only this plugin allowed; before = commit e79f073, after = two runs plus one run with `prefers-reduced-motion: reduce`):

| 10 s idle window | before (Task / Script / Layout / RecalcStyle) | after (Task / Script / Layout / RecalcStyle) | after, reduce motion | tab React commits (before -> after) |
|---|---|---|---|---|
| Overview (top, team below fold) | 0.542 s / 0.185 s / 0 / 58 | 0.104 to 0.113 s / 0.084 to 0.090 s / 0 / 4 to 16 | 0.032 s / 0.023 s / 0 / 0 | 64 -> 0 |
| Overview (scrolled to Team, 4 sprites) | 1.023 s / 0.290 s / 0 / 63 | 0.386 s / 0.105 s / 0 / 68 | n/a | 61 -> 0 |
| Board (13 posts) | 0.263 s / 0.129 s / 0 / 0 | 0.079 to 0.195 s / 0.015 to 0.071 s / 0 / 3 to 7 | 0.131 s / 0.027 s / 0 / 0 | 8 -> 0 |
| Members (5 sprites) | 1.154 s / 0.517 s / 0 / 64 | 0.265 to 0.382 s / 0.027 to 0.054 s / 0 / 60 to 64 | 0.109 s / 0.026 s / 0 / 0 | 64 -> 0 |
| Graph (Hive, 6 sprites) | 0.739 s / 0.308 s / 0 / 67 | 0.224 to 0.247 s / 0.033 to 0.045 s / 0 / 60 to 61 | 0.031 s / 0.017 s / 0 / 0 | 64 -> 0 |
| Graph (Mentions, 4 sprites) | 0.664 s / 0.198 s / 0 / 60 | 0.178 to 0.280 s / 0.021 to 0.055 s / 0 / 59 to 64 | 0.045 s / 0.031 s / 0 / 1 | 64 -> 0 |
| Hidden tab | 0.103 s / 0.092 s / 0 / 0 | 0.016 to 0.041 s / 0.007 to 0.019 s / 0 / 0 | 0.016 s / 0.007 s / 0 / 0 | 0 -> 0 |

What changed: sprite ticks moved off React (direct `translate3d` updates inside `contain: strict` boxes on web, native `Animated` driver on phones) and now stop when scrolled out of view (`IntersectionObserver`) or when Reduce Motion (`prefers-reduced-motion` / `AccessibilityInfo.isReduceMotionEnabled`) is enabled; `Overview`, `Board`, `Members`, `Graph`, `Raw`, `NarratorPage`, their rows, `Rich`, `LiveDot`, `Avatar`, `Tag`, `Sprite` and `Character` are memoized so unchanged polls commit 0 renders inside any tab; and `Graph` replay timers and keyboard listeners now pause when `OnScreen` is false. What remains on a visible tab with unchanged polls is: the 59 per-10s frame transforms of actually visible sprites (0 layouts, scoped by `contain: strict`), and the Paseo host app's own background WebSocket work (0.016 to 0.041 s in a hidden tab).

Daemon side, utime plus stime of the plugin process from `/proc/<pid>/stat` (100 ticks a second) and `syscr` from `/proc/<pid>/io`. Earlier 30 s polling numbers (before subscriptions) showed 4 ticks / 208 read syscalls on one open agy swarm and 23 ticks / 158 read syscalls on the swarm list after caching built Paseo roots.

After replacing client polling with change-driven daemon subscriptions (`swarm.list.watch` and `swarm.get.watch` via `defineSubscription` / `useSubscription`), measured over 60 s windows in the same Playwright flow against the real idle app (no screen open, swarm list open, `tiny date CLI` clicked from the list so the covered list is also exercised, then tab hidden via `visibilitychange`):

| Plugin process, 60 s | before: ticks (CPU) | before: read syscalls | after: ticks (CPU) | after: read syscalls |
|---|---|---|---|---|
| No screen open | 1 (10 ms) | 17 | 1 (10 ms) | 2 |
| Swarm list open | 62 (620 ms) | 355 | 19 (190 ms) | 15 |
| One agy swarm open (`tiny date CLI`) | 12 (120 ms) | 427 | 2 (20 ms) | 3 |
| Browser tab hidden on a swarm | 94 (940 ms) | 2 | 3 (30 ms) | 2 |

Before was measured on a freshly reloaded polling plugin process; the 17 read syscalls on "No screen open" are startup reads in the first 60 s after reload, and the 94 ticks (with only 2 read syscalls) on "Browser tab hidden" came from post-cold-load memory scavenging right after the initial 52-root timeline load. After was measured on the warmed plugin process in steady state (a fresh cold process still sees ~20-22 startup reads in its first 60 s before settling to 2 reads / 60 s).

How it works:

- Antigravity swarms (`server/agy-watch.ts`): `swarm.get.watch` watches only that swarm's folder (`members.json`, `board.jsonl`, `view.json`, `view.html`, `plan.json`), its live members' `logs/` folders (`transcript.jsonl`), the narrator's `swarm_view/` folder, and its send log and send claim with `fs.watch`, plus one `setTimeout` for the earliest stuck (10 min) or tool-error-settle (60 s) deadline (no timer at all on a finished swarm); while a send started before a plugin reload is still running, it also re-reads the swarm every 5 s, since that agy can die without a file change. `swarm.list.watch` scans `brain/` once on subscribe, attaches per-swarm watchers only to discovered swarms, and watches `brain/` for newly created conversations and up to 64 conversations without a swarm, the most recently used when it opens. Unsubscribing (covered list, hidden tab, or closed screen) closes every watcher and timer.
- Paseo swarms (`server/paseo-watch.ts`): uses the SDK's owned agent-list subscription (`paseo.agents.list({ includeBackground: true, page: { limit: 200 }, subscribe: {} })`) instead of polling, projects each agent to only the 11 displayed fields so unrelated `agent_update` frames (usage, metrics, metadata) do nothing, skips JSON serialization when every root reuses its cached swarm object, attaches `timeline.subscribe` only for running members of an open Paseo swarm, schedules one timer for the next stuck deadline, and calls `subscription.release()` on unsubscribe.

What remains above literal zero:

- On no screen, one agy swarm open, and hidden tab: 2 to 3 read syscalls and 1 to 3 ticks (10 to 30 ms) per 60 s, which is the Paseo plugin subprocess runtime baseline (matching the earlier 1 read / 30 s idle floor); diagnostic logging and unit tests confirm 0 plugin file reads and 0 timers on an unchanged agy swarm.
- On the swarm list: 15 read syscalls and 19 ticks over 60 s came from live `agent_update` events delivered by the daemon for active Paseo agents running on the host during the window; Antigravity did 0 scans and 0 reads after initial subscribe.

Not done: on the swarm list, an Antigravity swarm started while the list is open inside a conversation outside the 64 it watches appears on the next list open, because watching every existing conversation folder (~1690) is avoided; and sprites animate on a visible Overview, Members or Graph tab, which is the feature.
