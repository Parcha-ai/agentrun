---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-claude
kind: fix
---
When a Claude Code run summarises its conversation close to its cap, the note to finish now goes to the turn's next answer, not into the summary request.
