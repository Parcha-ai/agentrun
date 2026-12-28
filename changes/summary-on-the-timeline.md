---
packages: @parcha/agentrun-harness-claude, @parcha/agentrun-harness-codex
kind: fix
---
A Claude Code run and a Codex run whose conversation is summarised to make room say "Summarized older context" on their timeline for each finished summary, as a Pi run does, in place of showing only a pause. A host that reads the harness's events gets a `notice` with those words.
