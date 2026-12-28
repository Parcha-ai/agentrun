---
packages: @parcha/agentrun-harness-codex
kind: fix
---
After a restart, a Codex run's main thread is told of every sub-agent whose last work the log holds no start of, whichever was reported first, the call that gave the work or the turn it started. The words no longer say that the sub-agent did not begin: they say that it is not running now and that its work may have run in part.
