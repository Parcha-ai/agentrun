---
packages: @parcha/agentrun-harness-codex
kind: fix
---
A Codex conversation goes on after AgentRun moves to another Codex release, back to an earlier one included. The next message of a conversation on a code-mode model could fail with "empty array", and one on a model the earlier Codex does not know with "parallel tool calls are not allowed in code mode".
