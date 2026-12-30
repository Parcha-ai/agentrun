---
packages: @parcha/agentrun-harness-claude, @parcha/agentrun-serve
kind: fix
---
Claude Code: a run that goes on in another process in the middle of a turn keeps its system prompt, so the provider's cache still holds the conversation. What the agent is told of the interruption goes with the message that resumes the turn, once for each interruption.
