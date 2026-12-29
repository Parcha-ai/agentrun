---
packages: @parcha/agentrun-serve
kind: feature
---

A run's timeline says why the turn it failed in failed: the `error` row of a coding agent's run carries `reason`, the same class as the run's own error (`model_not_answering`, `harness_error`, ...), so a client can word the row without reading the agent's own words.
