---
packages: @parcha/agentrun-harness-codex
kind: fix
---
Concurrent Codex script host checks in one process share a process list scan. Each check waits for a scan that starts after the check, so it can see a child that started during an earlier scan.
