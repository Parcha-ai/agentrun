---
packages: @parcha/agentrun-harness-acp
kind: fix
---
An `agentrun agy` run whose conversation had one long streamed reply no longer comes back blank after a redeploy or a park. Before, `--run` opened an empty conversation, `-c` found nothing and agy's `/resume` listed nothing else. agy writes its conversation store again at every streamed step. With SQLite's write-ahead log, one essay-length turn grew the log by about 9 MB while the store itself was 384 KiB. The state mirror recorded the store and its log as they were. The first take of that turn passed the run's 8 MiB state budget, so the mirror stopped and every later claim restored nothing.

The mirror now folds each SQLite store and its log into one store before it records it. It writes the log's committed pages over the store's, exactly as SQLite's own reader sees them, and leaves out a torn or stale tail. Nothing opens or writes the agent's files. The folded store is cut into 16 KiB pieces, so a take costs the pages that changed. A real agy replay (two essay turns, then a short one, over four claims) now keeps its conversation at 1.6 MiB of journal.

A pair that doesn't fold is recorded as before. A log beside its store is checked against a 64 MiB bound before it's read, and one past it is never read: its store is left as last recorded. A store too large to record is also left as last recorded, never written back without its log.
