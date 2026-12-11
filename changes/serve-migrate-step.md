---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: feature
---
Postgres migrations can run as a deploy step of their own, and a server opens a store a later release migrated, so rolling the app back across an additive migration needs no database restore.

- `agentrun-serve migrate --plan` reads only, in one READ ONLY transaction: it lists the pending files, runs each one's check and prints every refusal (exit 1 on any). `agentrun-serve migrate` applies them as the server did (one transaction under the migration lock, checksums, the lint and the checks), then validates the checks a migration added NOT VALID. Both take the server's `AGENTRUN_STORE_URL` and `AGENTRUN_STORE_SCHEMA`. The `agentrun` command passes `migrate` on to the server, as it does `store-schema`.
- `AGENTRUN_MIGRATE=auto|off` (default `auto`, as before). With `off` the server applies no migration and never writes `schema_migrations`; on a store behind its build, or an empty database, it refuses to start, naming the pending files and `agentrun-serve migrate`. Any other value stops the start. The SQLite store refuses `off`: its server upgrades the file at its start, after a snapshot of it.
- A server on a store ahead of its build logs the versions it does not know and runs, while the store's runner floor is at most its own version (as a runner does); past the floor it still refuses. A server and a runner still refuse a store whose applied file differs from their own copy of that version; a runner now checks this too, and exits 3. `agentrun-serve store-schema` reports `"server": "opens"` for such a store, and `"refuses"` for one behind the build when `AGENTRUN_MIGRATE=off`.
- From 0045 on every migration works with the release before it: no migration after 0044 may carry `-- runners: breaking`, and the pull request template asks the same of each new file.
