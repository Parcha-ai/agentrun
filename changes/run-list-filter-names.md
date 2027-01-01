---
packages: @parcha/agentrun-serve
kind: fix
---
Run lists return 400 `bad_request` for `agent_id` and `revision_id`. Use `agent` and `revision` on `GET /v2/runs`, including with `scope`. On `GET /v2/agents/{id}/runs` the path selects the agent and there is no revision filter.
