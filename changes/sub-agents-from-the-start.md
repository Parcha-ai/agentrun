---
packages: @parcha/agentrun-serve
kind: fix
---
A headless Codex or Claude Code run has sub-agents of its own only when the server's `AGENTRUN_SUBAGENTS_HARNESSES` named its harness as the run started. A run started before that has none for its life. After an upgrade, this holds for every run started on an earlier version too.

A lead whose start turned sub-agents off (`subagents: {"enabled": false}`) can start a worker whose agent has them: that worker's run has none either. A lead whose agent turns them off still can't.
