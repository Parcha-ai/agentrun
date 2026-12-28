---
packages: @parcha/agentrun-harness-claude
kind: fix
---
When Claude Code goes on with a turn after its process stopped, the account of that turn in its instructions no longer grows with the calls the turn had made. Calls whose outcome is in the conversation are counted in a sentence; a call that was cut off, or whose result is not in the conversation, still has a line of its own.
