---
packages: @parcha/agentrun-serve
kind: feature
---
Postgres migrations can build a non-unique index while writes continue. A file starting with `-- index: concurrent` contains one `CREATE INDEX CONCURRENTLY` on plain columns. Use a direct or session-pooled connection. Earlier batches stay committed if a build fails. Plan again before retrying. The runner verifies the definition before reusing a valid index or rebuilding an invalid one and refuses conflicting names.
