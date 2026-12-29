---
packages: @parcha/agentrun-serve
kind: fix
---
Run, agent, revision and file lists now return HTTP 400 when a nonempty cursor fails to decode to decimal digits representing a safe integer. An empty cursor still requests the first page.
