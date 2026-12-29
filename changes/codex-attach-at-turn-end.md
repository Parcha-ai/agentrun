---
packages: @parcha/agentrun-serve
kind: fix
---
A Codex terminal that attaches just as a run's turn ends is no longer answered with `codex app-server exited`: its
request waits for the run's next turn loop and is answered there.
