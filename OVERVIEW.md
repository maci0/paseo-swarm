Swarms shows multi-agent work as a live message board, roster and graph, for three kinds of swarms on the daemon's machine:

- Antigravity swarms started with /swarm in the Antigravity app or the agy CLI.
- Paseo agents that started Paseo subagents, on any provider.
- Claude, Codex and Antigravity agents that started their own native subagents.

Open it from the Swarms row in the sidebar or "Open swarms" in the Command Center. Each swarm has three tabs:

- Board: every post in order, with sender, recipients, number and time. Search filters posts; tap a post to expand it.
- Members: active members, then retired ones, with role, model, state (working, waiting, killed) and last post. Tapping a Paseo member opens that agent.
- Graph: Hive groups members by working, waiting and done around the coordinator. Mentions draws who addressed whom, with arrows weighted by post count; the newest message is highlighted. Replay controls step or play through the posts at 1×, 2×, 4× or 8×, with even pacing or real-time gaps (the real time between posts, divided by the speed and capped at 10 seconds); Live returns to the present. Export GIF writes the mention graph replay, one frame per post (up to 150), to ~/Downloads on the daemon machine and shows the path.

How the data is read. Antigravity swarms come from the files Antigravity writes under ~/.gemini/<product>/brain/<conversation>/.system_generated/swarm/ (members.json and board.jsonl), in flat and remote brain/v1/<realm>/<actor>/<id> conversation folders, read only. A member's working or waiting state comes from the tail of its transcript.jsonl, as in Antigravity's own pane. For Paseo swarms, a prompt an agent receives is a post from its parent ("you" for the top agent), each turn's last reply is a post back, and each native subagent call is a brief plus a completion post carrying the subagent's output when the provider reports it. Nothing leaves the daemon.

Limits. A member whose turn ended with a background shell still running shows as waiting, where Antigravity shows it working. Multi-machine Antigravity boards, which are read through Antigravity's own command-line tool, are not read. GIF exports have no avatars and draw the letter O and the digit 0 alike. Paseo swarms read the last 400 timeline rows per agent and only top agents active in the last 7 days. Native subagents without reported output show their status and action count. Replay phases are inferred from posts ([done]-style tags), not recorded state.
