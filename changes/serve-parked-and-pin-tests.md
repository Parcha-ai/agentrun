---
packages: @parcha/agentrun-serve
kind: ci
---
Two skipped tests in `packages/serve/test` run again: a parked run's unanswered call reads waiting, and a run keeps the learning it started from when a message continues it on a restarted server.
