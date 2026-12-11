Swarm shows every agent and the subagents it started as a live tree: Paseo subagents, and the native subagents that Claude, Codex and Antigravity start on their own.

Each card shows the agent title, provider, model and status. Running agents pulse, agents waiting for a permission turn amber, failed ones turn red. Tap a card to open that agent. A summary line counts agents, running, waiting and failed.

Open it from the Swarm row in the sidebar for all workspaces, or run "Open workspace swarm" from the Command Center for a panel scoped to one workspace.

Paseo subagents come from each agent's parent link. Native subagents are read from the sub_agent tool calls in each agent's timeline (the last 300 rows), refreshed about a second after the agent shows activity. Nothing leaves the daemon. Closed root agents are hidden. A subagent placed in another workspace appears under its parent, not in its own workspace panel.
