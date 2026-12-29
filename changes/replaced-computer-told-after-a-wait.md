---
packages: @parcha/agentrun-serve
kind: fix
---
When a run's computer was replaced and the run then waited, each of its conversations that worked on the earlier computer, a sub-agent's too, is still told so before its next command on the new one.
