---
packages: @parcha/agentrun-serve
kind: feature
---
On Postgres, the server keeps `Idempotency-Key` answers in the store instead of only in `DATA/.idempotency.json`. Every server on the schema replays a key's answer, and so does a server started on an empty data directory. The rows use the existing `idempotency` table, so this release adds no migration.
A request under a key that is already at work on another server gets `409 idempotency_in_progress`; before, each server did the work. If a server goes down mid-request, its key is held for at most 30 seconds after its last renewal.
Each start imports the file's answers that are still within `limits.idempotency_ttl_s`. A live answer or a request at work in the store wins, the file's answer replaces a request whose server stopped before its answer reached the store, and an answer naming a forgotten run or agent is skipped. An import cut short is finished by the next start.
The server still writes `DATA/.idempotency.json`, so a rollback to the previous release replays the same answers while the data directory is kept. After that rollback, the next start of this release imports the answers the previous release kept, and forgets stored answers that name runs or agents it purged. A rollback after the data directory is removed loses the replay of keyed requests made since the upgrade, except for the routes that keep their own receipt: run creates, pauses and resumes, SDK run starts and guarded messages.
SQLite installs are unchanged.
