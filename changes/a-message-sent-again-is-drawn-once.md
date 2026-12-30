---
packages: @parcha/agentrun-harness-codex
kind: fix
---
A message sent again after its turn failed is drawn once in an attached Codex terminal: its new submission keeps the id the terminal gave it, and attached clients are told that id.
