---
packages: @parcha/agentrun-serve
kind: feature
---
Postgres migrations can build an index while writes continue. Use `-- transaction: none` and a single `CREATE INDEX CONCURRENTLY IF NOT EXISTS` statement on simple columns. The runner checks the index before recording the migration. After an interrupted build, inspect the index before retrying. An invalid or different index stops the upgrade.
