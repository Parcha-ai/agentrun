---
packages: @parcha/agentrun-computer, @parcha/agentrun
kind: fix
---
On a hosted computer that hands files out through its provider, a file that a command is still writing is now copied into the run's folder by the fast road, at the size it has when the copy begins.
