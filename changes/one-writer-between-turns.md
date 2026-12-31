---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-claude, @parcha/agentrun-harness-codex
kind: fix
---
On Claude Code and Codex, a message that comes as a stopped turn is being settled waits for that, then has its turn. The two go one after the other on the session's records, in the order they were asked.
