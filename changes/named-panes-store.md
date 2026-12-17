---
packages: @parcha/agentrun-serve
kind: feature
---
EXPERIMENTAL: an agent's panes have names. A pane start (`POST /agents/{agent_id}/runs` with `pane`) takes `pane_name` (1 to 32 lowercase letters, digits and dashes): it joins the agent's live pane of that name (200, `existing`) or makes it. A start with no name joins the agent's newest live pane, else makes `main`, as before. `GET /agents/{agent_id}/panes` lists the agent's live panes, each with its name, run, CLI, state, whether it is stopping and the folder it mounts, and `max_panes`. `AGENTRUN_PANES_PER_AGENT` sets how many of an agent's panes may be live at once (unset, 1; 0 or `unlimited`, no maximum; any other value stops the server's start). A start of a new name past it is `409 pane_limit`, `details.panes` naming each live pane, nothing made. This build still mounts every pane on the agent's one workspace folder, so it holds the maximum at 1 whatever the variable says; the build that gives each pane its own folder lifts that.
Migration `0050_agent_named_panes.sql` (expand).
Migration `0051_agent_named_panes_by_run.sql` (expand).
