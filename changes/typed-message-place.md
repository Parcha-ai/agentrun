---
packages: @parcha/agentrun, @parcha/agentrun-harness-claude
kind: fix
---
In `agentrun claude`, a message typed while a turn works is drawn above the answer that takes it, not under the turn's finished answer, also when the line was cut meanwhile. So is a message another client sent while it was cut.
