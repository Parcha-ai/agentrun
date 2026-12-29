---
packages: @parcha/agentrun-harness-codex
kind: fix
---
A terminal attached to a Codex session is told at once that the turn was stopped, where what it asked after its stop (its thread, a list, a reattach) waited two minutes and was then refused. The next message goes on as before.
