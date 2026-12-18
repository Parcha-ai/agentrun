---
packages: @parcha/agentrun-serve
kind: fix
---
OpenCode recovers turns when its event stream reconnects before prompt acceptance, and preserves the transcript when a stopped turn needs its child process closed.
