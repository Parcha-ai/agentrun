---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
A run started with `raises: "never"` now says which paid tool calls it went on without. When the run's cap has no room for a paid call of the agent's own (a monid search, a fal job, a paid MCP tool, a browser call), the agent is told so and nothing is sent or charged. That part is unchanged, but before, the run read said nothing about it: it ended `completed` like any other, and a caller could only find out by reading each tool result's words. `GET /runs/{id}` now serves `paid_calls_refused`: one item per provider and what its allowance lacked (`none`, `short`, or null when only the run's budget had too little left), with how many of its calls were refused, each call once. These calls are no wind-down for the cap, so `stopped_for` and `budget_refused_calls` stay as they were. Empty for every other run. A run that may be raised still pauses at its cap instead, and workflow runs and panes keep none.
