---
packages: @parcha/agentrun-serve
kind: fix
---
A working CLI run's `last_progress_at` (claude-agent, codex) now moves with its harness's work: the model's messages and the calls of the harness's own tools, which it writes to its session's log. Before, the stamp held at the turn's start, or at the last takeover's claim, for as long as the turn ran, so a client that ends a run after a quiet window (Grep's ends one 30 minutes after `last_progress_at`) ended runs that were working.
