---
packages: @parcha/agentrun-serve
kind: fix
---
A server that stops with `AGENTRUN_HANDOFF=1` reads what its connections have already received before it closes the idle ones, so a request sent just before is answered.
