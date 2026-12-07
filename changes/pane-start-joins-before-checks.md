---
packages: @parcha/agentrun-serve
kind: fix
---
A pane start (`pane` on `POST /v2/agents/{agent_id}/runs`) for an agent whose pane of the same CLI is still live now joins that pane (200, `existing: true`) before any check meant for a new run. Before, a start with a `max_cost_usd` too small for the harness's first request (agy's start check) was refused as if it were a new run, even though it would have joined the live run and left its cap alone. A join leaves the live run's cap, model and runner as they are. Who may start the agent's runs is checked as before: the caller's token, its workspace, and whether the agent is in it. A body with a field wrong is refused as before. A pane start of another CLI, or for an agent with no live pane, is checked and started as before.
