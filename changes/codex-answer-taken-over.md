---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-codex, @parcha/agentrun-serve
kind: fix
---
When Codex has answered a message and another runner takes the run over, the run keeps that answer and the message is not asked again.
