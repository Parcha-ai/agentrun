---
packages: @parcha/agentrun-serve
kind: feature
---
On a Postgres store, a run's journal commit that writes journal rows alone no longer waits for the database's fsync (`synchronous_commit = off` for that transaction); the store's flush, which comes before every tool call that must not run twice and every model request, stays durable and makes every earlier commit durable with it. This is what SQLite's store already did (WAL at `synchronous=NORMAL`). A tool step makes ~11 journal commits; it now waits for the disk only at its flushes (2 per tool result, down from 13), which took a tool step's overhead (p50) from 0.9-1.7 s to 0.18-0.35 s on a disk with a slow fsync. A runner or run process that dies keeps every commit that returned, as before; only a crash of Postgres itself can lose the journal commits made since the last flush, in order, as a crash of SQLite's host could. A commit that lands a run patch (an end, a park) or takes a command stays durable.
