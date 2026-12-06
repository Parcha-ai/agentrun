---
packages: @parcha/agentrun-serve
kind: fix
---
`GET /v2/runs/{id}/graph` never serves `run.paused: true` for a run whose status reads finished (completed, failed, cancelled, stopped, escalated), even in the moment before its end is written and when its last command was a pause that raced the end.
