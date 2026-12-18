---
packages: @parcha/agentrun-serve
kind: fix
---
The HTTP server now checks the caller, fetch group and browser send headers together before selecting a workspace, with no change in behaviour.
