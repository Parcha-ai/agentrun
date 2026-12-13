---
packages: @parcha/agentrun-serve
kind: docs
---
`GET /v2/runs` and `GET /v2/agents/{agent_id}/runs` now say that `created_at` within a page need not be in order. A host that queues runs before launching them may show a run's `created_at` as the time it was asked for, at its place in the list. Dedupe by `run_id`, and don't sort a page by `created_at`.
