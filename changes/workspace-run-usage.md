---
packages: @parcha/agentrun-serve
kind: fix
---
On an API-only server, a request in a workspace (the `AgentRun-Workspace` header) reads its own run's usage lines (`GET /v2/runs/{id}/usage`), the same body the operator's unscoped read gives. Another workspace's run answers the same `404` as `GET /v2/runs/{id}` does for it. Before, every scoped usage read was refused `403 not_scoped`.
