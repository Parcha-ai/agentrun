---
packages: @parcha/agentrun-serve
kind: feature
---
A request in a workspace (the `AgentRun-Workspace` header on an API-only server) reads what its own agents learned: `GET /v2/agents/{id}/learning`, `/learning/log`, `/learning/files/{file}` and a run's `GET /v2/runs/{id}/learning`, each answered as a server that is not API-only answers them. Another workspace's agent or run answers the same `404` as an unknown id, and a file name reads inside its agent's own learning alone. Every other learning route stays `403 not_scoped` in a workspace: the writes (the reset among them), the cost, promotions, audits, loop and corrections reads, a workflow's revisions and replays, and a run's diff. `features.workspaces.routes` in `GET /v2/capabilities` lists the four.
