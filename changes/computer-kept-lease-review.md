---
packages: @parcha/agentrun-computer
kind: fix
---
Network none's tripwire probe runs on create's connection, which the first connect shares. A probe that gets no answer there within its bound (`probeMs` plus 5 s), as when a big answer holds the stream behind it, is tried once more on a bridge of its own before the tripwire concludes anything. A healthy computer is no longer deleted for a backed-up stream. A reach on the second try still deletes it. A tripwire that fails for no answer now takes up to twice the bound, 70 s at the defaults. A probe the daemon answers is never tried again.
