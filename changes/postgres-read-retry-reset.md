---
packages: @parcha/agentrun-serve
kind: fix
---
A read on the Postgres store (`GET /v2/runs`, `GET /v2/runs/{id}`, `GET /v2/agents/{id}` and every other single `SELECT` outside a transaction) whose pooled connection the database had dropped (a restart or failover: `ECONNRESET`, `EPIPE`, an admin shutdown) is sent once more on another connection instead of answering 5xx. A second failure answers as before. Writes, transactions and statements that may act are never sent twice.
