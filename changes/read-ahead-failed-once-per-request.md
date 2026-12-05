---
packages: @parcha/agentrun-serve
kind: fix
---
A view or timeline read whose read-ahead fails twice (a store deadline, then the retry's) now counts once in `GET /v2/health`'s `read_ahead.failed` and the server's gauge, and writes one `read_ahead_failed` line naming each error's kind (`StoreDeadline+57P01`). It counted and logged each attempt before, so one request read as two on the alert that watches the count. A read-ahead that fails once and holds on its retry still counts once.
