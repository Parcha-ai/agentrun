---
packages: @parcha/agentrun, @parcha/agentrun-serve, @parcha/agentrun-harness-claude, @parcha/agentrun-harness-codex, @parcha/agentrun-kernel
kind: fix
---
In a joined Claude Code terminal a turn shows as working from its start, whoever started it: another terminal, the console or a wake. Esc stops it from then on, before its first words too. A message sent just as another turn ends has a turn of its own, in Claude Code and in Codex, so a stop after it stops that message.
