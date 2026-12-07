---
packages: @parcha/agentrun
kind: fix
---
A pane command's refused start is now said on the command's own line, as its other lines are: `agentrun agy: the run was not started: agent_not_runnable: …` (and `agentrun codex:`, `agentrun pi:`, `agentrun claude:`), where it read `The run was not started: …` with no command named. The server's words after it, and the exit code (1), are unchanged.
