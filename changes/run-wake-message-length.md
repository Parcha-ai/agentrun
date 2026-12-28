---
packages: @parcha/agentrun-serve
kind: fix
---
With `AGENTRUN_RUN_WAKES=1` (off by default), a run's wake message always fits in a message, with room for words a host adds: it is at most 18,000 characters. Every wake's note and id stays; a message too long names each wake's newest three times and the newest news that fits, and says how many more there are.
