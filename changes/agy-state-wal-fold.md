---
packages: @parcha/agentrun-harness-acp
kind: fix
---
An `agentrun agy` run whose conversation had one long streamed reply no longer comes back blank after a redeploy or a park. Before, `--run` opened an empty conversation, `-c` found nothing and agy's `/resume` listed nothing else. agy writes its conversation store again at every streamed step. With SQLite's write-ahead log, one essay-length turn grew the log by about 9 MB while the store itself was 384 KiB. The state mirror recorded the store and its log as they were. The first take of that turn passed the run's 8 MiB state budget, so the mirror stopped and every later claim restored nothing.

The mirror now folds each SQLite store and its log into one store before it records it: SQLite replays the log into a private copy, which is checkpointed and recorded alone. The store is cut into 16 KiB pieces, so a take costs the pages that changed. A real agy replay (two essay turns, then a short one, over four claims) now keeps its conversation at 1.7 MiB of journal. A pair SQLite can't fold is recorded as before. A log is measured against the 16 MiB per-file bound only after folding. A store still too large to record is left as last recorded, never written back without its log.
