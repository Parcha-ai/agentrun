---
packages: @parcha/agentrun-serve
kind: fix
---
A run stopped while its CLI model is speaking keeps the words said so far on its record, also when the store is slow to write them.
