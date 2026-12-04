---
packages: @parcha/agentrun-serve
kind: fix
---
On a Postgres store, a transaction whose session the database ended (its idle-in-transaction timeout, SQLSTATE 25P03) answers `StoreDeadline` (409 `home_busy`, retryable) when the next statement meets the ended session, not an internal error that read `the store's Postgres: terminating connection due to idle-in-transaction timeout`. Before, only the commit and a session end the client had already heard were judged so. Nothing of such a transaction is written, as before.
