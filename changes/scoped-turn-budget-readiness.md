---
packages: @parcha/agentrun-serve
kind: feature
---
`turn_budget_v1` now works on a server that can actually hold a turn budget. Until now the turn and live-usage settings alone enabled nothing.

With `AGENTRUN_TURN_BUDGET_V1` on, the server reads readiness at each capabilities read and each start with `host_scope`. It is ready when all of these hold:

- live usage is on (`AGENTRUN_LIVE_USAGE_V1`);
- the operator's usage adapters are running;
- at least one runner claims runs;
- every live runner is 0.1.0-beta.1095 or later, or is the runner in the server's own process.

A ready host-scoped start, media included, pins `live_usage_v1` and `turn_budget_v1`. A pinned run with no `max_cost_usd` is checked and held like a capped run, with the turn's guard as its bound: a model or tool a capped start can't price is refused at the start, and a metered job with no price of its own is held against the guard. A monid call whose charge comes back unknown stops the run, as it stops a capped run, in a process of its own too. A host-scoped workflow start returns 422 at `host_scope` (a workflow can't run with a turn budget yet), before readiness is read. A protected pane start never joins a live pane of its host scope that isn't held to a turn budget: it returns 409 `agent_not_runnable`. A host-scoped start returns 422 at `model_key` when it has no run key, and 503 `unavailable` (`turn_budget_not_ready`) while the server isn't ready; in both cases nothing starts. `GET /v2/capabilities` reports both features only while the server is ready. With the setting off, nothing changes.
