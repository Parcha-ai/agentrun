---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel, @parcha/agentrun-harness-codex, @parcha/agentrun-harness-claude, @parcha/agentrun-harness-acp
kind: fix
---
What the server tells the model about the run's computer stays in the conversation. That a computer was replaced, how far it reaches and where the run's files are used to be in one request and gone from the next; now each is said once, before the message it comes with, and every later request holds it at the same place, on every harness. The run's timeline shows each once, as the server's.
