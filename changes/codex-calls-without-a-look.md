---
packages: @parcha/agentrun-harness-codex
kind: fix
---
Codex's tool calls that may safely run again now also run in the order the model made them where the host sets no gate for calls.
