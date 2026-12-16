---
packages: @parcha/agentrun-serve
kind: feature
---
On an API-only server, a request with `AgentRun-Workspace` can now start an inline run (`POST /v2/runs` with `external`); it was refused with 403 before. The run and the agent its first start makes belong to that workspace, so the run's claim can use the workspace's launch disk. A scoped start naming an `external` reference held by another workspace, or by an agent in no workspace, gets `404 not_found` and writes nothing: a backend serving several workspaces gives each its own reference. A scoped start may not name `external.source` `"computers"`, which the server's held computers use: it gets `403 forbidden` with `details.reason` `"reserved"`. A held computer's start refuses a held agent that some workspace holds with `404 not_found` and starts no run on it. A scoped `POST /v2/runs` without `external` is still refused with 403, and a start without the header is unchanged.
