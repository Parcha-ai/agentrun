---
packages: @parcha/agentrun, @parcha/agentrun-serve, @parcha/agentrun-harness-claude, @parcha/agentrun-kernel
kind: fix
---
In `agentrun claude`, an edit shows how many lines it added and removed, and the changed lines with their numbers, as Claude Code does on your own machine. A patch over 4,000 characters is drawn as before, without them. What the model reads is unchanged.
