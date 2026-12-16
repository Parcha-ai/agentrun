---
packages: @parcha/agentrun-serve
kind: fix
---
Run file requests skip rebuilding the run's timeline and spend. Individual Archil downloads look up the file by its full key and stop requesting ranges when the reader disconnects. File visibility and redaction are still checked on every read.
