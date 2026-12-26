---
packages: @parcha/agentrun-harness-codex
kind: fix
---
A call that a Codex sub-agent had waiting when its caller interrupted it is no longer run by a restart. When the process was lost just after the interrupt, before the ends of the sub-agent's calls were in the session's log, the next process ran them. They are now answered as stopped. A sub-agent given new work after the interrupt goes on with its new calls as before.
