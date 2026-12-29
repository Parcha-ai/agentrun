---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: feature
---
Archil can keep an agent's sandbox between runs. Give `spec.owner` without a run deadline or mount. Detach pauses the
sandbox with its files and processes, and a later claim resumes it. A stale claim cannot delete it. Share the provider's
`ledger` across instances so the current claim survives a restart. A run's own Archil sandbox is unchanged: it is
deleted at its deadline. The server does not keep a sandbox for an agent yet, because each run's folder is mounted on a
sandbox for that run alone: `computer.persistent` on a sandbox is refused with 422 `not_allowed`.
