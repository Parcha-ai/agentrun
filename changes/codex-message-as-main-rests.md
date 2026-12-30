---
packages: @parcha/agentrun-harness-codex
kind: fix
---
A message sent to a Codex run as its main thread ends a turn is read while its sub-agents still work, not only once they are done.
