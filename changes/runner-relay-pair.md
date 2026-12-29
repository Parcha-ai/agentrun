---
packages: @parcha/agentrun-serve
kind: fix
---
Postgres now rejects incomplete runner relay addresses. If the migration finds a runner with only a host or only a port, restore the missing field or clear both before retrying.

Migration `0046_runner_relay_pair.sql` (expand).
