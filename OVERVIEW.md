Swarms shows multi-agent work as a live message board, roster and graph, for three kinds of swarms on the daemon's machine:

- Antigravity swarms started with /swarm in the Antigravity app or the agy CLI.
- Paseo agents that started Paseo subagents, on any provider.
- Claude, Codex and Antigravity agents that started their own native subagents.

Open it from the Swarms row in the sidebar or "Open swarms" in the Command Center. Each swarm has three tabs:

- Board: every post in order, with sender, recipients, number and time. Search filters posts; tap a post to expand it.
- Members: active members, then retired ones, with role, model, state (working, waiting, killed) and last post. Tapping a Paseo member opens that agent.
- Graph: Hive groups members by working, waiting and done around the coordinator. Mentions draws who addressed whom, with arrows weighted by post count; the newest message is highlighted. Replay controls step or play through the posts at 1×, 2×, 4× or 8×, and Live returns to the present.

How the data is read. Antigravity swarms come from the files Antigravity writes under ~/.gemini/<product>/brain/<conversation>/.system_generated/swarm/ (members.json and board.jsonl), read only. For Paseo swarms, a prompt an agent receives is a post from its parent ("you" for the top agent), each turn's last reply is a post back, and each native subagent call is a brief plus a completion post. Nothing leaves the daemon.

Limits. Antigravity member state comes from the roster's wake_mode, not the transcript, so a woken member can show as waiting. Remote Antigravity swarms (brain/v1 directories and multi-machine boards) are not read. Paseo swarms read the last 400 timeline rows per agent and only top agents active in the last 7 days. Native subagents report no result text, only their status and action count. Replay phases are inferred from posts ([done]-style tags), not recorded state.
