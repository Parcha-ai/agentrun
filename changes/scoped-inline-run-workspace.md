---
packages: @parcha/agentrun-serve
kind: feature
---
On an API-only server, a request with `AgentRun-Workspace` can now start an inline run (`POST /v2/runs` with `external`); it was refused with 403 before. The run and the agent its first start makes belong to that workspace, so the run's claim can use the workspace's launch disk. A scoped start naming an `external` reference held by another workspace, or by an agent in no workspace, gets `404 not_found` and writes nothing: a backend serving several workspaces gives each its own reference. A scoped `POST /v2/runs` without `external` is still refused with 403, and a start without the header is unchanged.
