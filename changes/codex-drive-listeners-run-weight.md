---
packages: @parcha/agentrun-harness-codex, @parcha/agentrun-serve
kind: fix
---
A codex session no longer keeps a copy of its history for every turn it took. Each drive left a listener on the session's signal, which lives as long as the session, and the listener held the drive's whole frame: its model proxy with the request it last sent, and the rollout's lines. A run's memory grew with the square of its turns, about 380 MB of heap after 60 short turns, and now grows with its history (100 MB, most of it the test's own store). A codex run now reserves 256 MiB, not 192: Codex's app-server grows with the thread until Codex compacts it, from 37 MB of anon at the first turn to 114 MB with a 2.5 MB request, so a host holds fewer codex runs at once (an 8 GB one 31, not 42).
