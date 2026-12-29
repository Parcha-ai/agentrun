---
packages: @parcha/agentrun-serve
kind: fix
---
The runner reads its container's memory every 250 ms. A run that is ended for memory has its processes stopped first, then killed as before.
