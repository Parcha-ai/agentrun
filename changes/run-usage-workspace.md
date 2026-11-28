---
packages: @parcha/agentrun-serve
kind: fix
---
A request in a workspace (the `AgentRun-Workspace` header with a workspace token, on an API-only server) is now served `GET /v2/runs/{run}/usage` for its own runs, as it is served the run's trace and graph. Before, the server refused it with 403 `not_scoped`, so a host that reads usage through a workspace never saw a run's lines. Another workspace's run still reads as a missing one, the same 404 to the byte, and a run whose output is withheld is still refused with 403 `forbidden`.
