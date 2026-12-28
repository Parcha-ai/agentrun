---
packages: @parcha/agentrun-serve
kind: fix
---
A run that pauses in the middle of a turn no longer shows an API error in a joined Claude Code or Codex terminal: the request that was not sent now reads "The run paused before this request was sent."
