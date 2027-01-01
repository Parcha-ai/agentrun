---
packages: @parcha/agentrun-harness-acp, @parcha/agentrun-kernel, @parcha/agentrun-harness-codex
kind: fix
---
ACP runs send prompts and tool replies with U+FFFD (�) in place of each lone UTF-16 surrogate. Whole emoji, accented text and literal escape sequences stay intact.
