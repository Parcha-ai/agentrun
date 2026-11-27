---
packages: @parcha/agentrun-serve
kind: fix
---
Codex setup capture accepts a model-catalog freshness renewal during export when only its validated `fetched_at` timestamp advances within the capture window. Both reads must remain stable with the same file identity, size and permissions; every other catalog byte, account-policy check and source setting remains unchanged.
