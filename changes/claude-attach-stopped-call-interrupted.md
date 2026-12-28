---
packages: @parcha/agentrun-harness-claude
kind: fix
---
In a Claude Code terminal joined later (`agentrun claude`), a tool call stopped with Esc is drawn as interrupted rather than as an error. The transcript and what the model reads are unchanged.
