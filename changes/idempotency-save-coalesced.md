---
packages: @parcha/agentrun-serve
kind: fix
---
Keyed requests (any request with an `Idempotency-Key`, uploads among them) no longer wait in one line for the server to rewrite its whole kept-answers file (`.idempotency.json`) once per request. Requests that arrive while the file is being written share the one write queued behind it, so many keyed requests at once cost two writes instead of one each. On Postgres, where the store already keeps every answer and the file is kept only for a rollback, a request's answer no longer waits for the file at all; the server's stop waits for the last write, so the file still holds every answer after a clean stop. On SQLite, where the file is the only record, a request still answers only after a write that holds its answer.
