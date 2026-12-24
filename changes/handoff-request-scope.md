---
packages: @parcha/agentrun-serve
kind: fix
---
A request held while one server hands over to another (`AGENTRUN_HANDOFF=1`) is served as its own request. One that named no workspace, answered after a held request that named one, was served in that workspace: what it made was kept and listed there, it saw only that workspace's rows, and the same `Idempotency-Key` sent again did the work a second time. A request that names its workspace was always served in it, and a server without `AGENTRUN_HANDOFF` holds no request.
