---
packages: @parcha/agentrun-serve
kind: fix
---
Postgres startup refuses a pending runner-breaking migration without the required marker before applying any pending SQL. An upgrade that hits a lock or statement limit can also refuse startup. Its error names the limit and setting to raise before restarting. Set these positive whole numbers in the server's environment to override the defaults.

- `AGENTRUN_STORE_MIGRATION_LOCK_MS` defaults to 5000 milliseconds per lock.
- `AGENTRUN_STORE_MIGRATION_STATEMENT_MS` defaults to 30000 milliseconds per migration statement.
- `AGENTRUN_STORE_MIGRATION_VALIDATION_MS` defaults to 30000 milliseconds per post-commit validation statement.
- `AGENTRUN_STORE_MIGRATION_ATTEMPTS` defaults to 2 total attempts for a recognized transient failure after a confirmed rollback.
- `AGENTRUN_STORE_MIGRATION_BACKOFF_MS` defaults to 250 milliseconds between attempts.
