---
packages: @parcha/agentrun-serve
kind: fix
---
In an OpenCode run, a message written after a stop no longer starts a call the stopped turn left waiting: as in a Codex or Claude Code run, each call left open is answered once, as not run, or as stopped when it had begun and may have run.
