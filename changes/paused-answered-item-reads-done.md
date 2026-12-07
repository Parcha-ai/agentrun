---
packages: @parcha/agentrun-serve
kind: fix
---
While a workflow run is paused, `GET /v2/runs/{id}/graph` reads a map item as `done` once every step of it is committed or its decision answered. Before, an item whose decision was answered just as the pause landed, and not yet committed, read `working` for as long as the run stayed paused, though nothing of it was in flight and the resume asks it nothing again.
