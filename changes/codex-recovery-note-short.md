---
packages: @parcha/agentrun-harness-codex, @parcha/agentrun-kernel
kind: fix
---
When Codex goes on with a turn after its process stopped, the note about that turn no longer grows with the calls the turn had made. Completed calls whose output is in the conversation are counted in a sentence; a call that failed, was cut off, or whose output is not in the conversation still has a line of its own.
