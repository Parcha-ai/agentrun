---
packages: @parcha/agentrun-slack
kind: fix
---
When a Slack stream post fails, new work after a newer follow-up starts a fresh stream. The bridge keeps its timeline cursor and does not replay earlier chunks.
