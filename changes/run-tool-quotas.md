---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
A run's start takes `tool_quotas` (POST /agents/{agent_id}/runs and POST /runs, `capabilities.features.tool_quotas`, toolquotas/1): an operator's limits on some of the run's tools, kept by the run's gate at every call. Each quota names its `tools` by their settings keys (`email_send`, `mcp:<server>/<tool>`, `mcp:<server>/*`, `monid:<provider>/*`) and gives `most`, `ask: true`, or both, with an optional `reason`.
- `most`: at most that many covered calls run in the run, its subagents and served workflows included. The next call is refused before it runs, never parked, in words naming the quota and its reason. A failed or refused call frees its slot, and a call run again after a crash is not counted twice.
- `ask: true`: every covered call is put to a person with the quota's reason on its card, whatever the tool's setting or the agent's `approvals: "never"` says. A server with no one to approve refuses the call at once, in words that give the quota's reason, the tool's own ask setting included.
- `writes: true`: an MCP tool the run's pin marks read-only is not covered.
- A deny still refuses first. A workflow run's node cannot count or wait, so its call of a covered tool is refused. A native job takes no quotas (422).
- The run read serves `tool_quotas` with `used` for each quota. A malformed quota is 422 under `tool_quotas[i].<field>`.
