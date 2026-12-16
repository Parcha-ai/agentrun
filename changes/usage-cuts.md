---
packages: @parcha/agentrun-serve
kind: feature
---
A server token acting without a caller can read the original `host_scope` on a run. An invalid stored scope returns 503 with reason `invalid_host_scope`. Scoped runs keep cumulative usage snapshots through deletion. PostgreSQL migration 0048 adds an empty `usage_cuts` table. Older builds can continue using the upgraded store. The live usage capability remains off.

Migration `0048_usage_cuts.sql` (expand).
