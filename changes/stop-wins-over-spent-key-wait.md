---
packages: @parcha/agentrun-serve
kind: fix
---
A stop that lands while the end of a turn refused for a spent model key is being written now reads as stopped, not as a run waiting for a key.
