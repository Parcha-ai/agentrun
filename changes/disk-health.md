---
packages: @parcha/agentrun-serve
kind: fix
---
The warming listener and the ready server now share the disk-space check for `GET /v2/health`, with no change in behaviour.
