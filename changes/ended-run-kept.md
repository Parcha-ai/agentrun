---
packages: @parcha/agentrun-serve
kind: fix
---
A client that keeps polling a run long over costs the server little. `GET /v2/runs/{id}`, its `/timeline` and its `/usage`, read again with nothing changed since, answer from memory: the server no longer reads the run's journal, renders its timeline or builds its view again for them. The answers are the same bytes. The first read after a change (a message that continues the run, a late cost, an archive, a saved or rotated secret, its agent's learning) builds the answer again, and every request is still checked for its workspace and for a purge first. The kept answers take at most half of `AGENTRUN_CUT_CACHE_MB` (64 MiB by default) on top of it. A run still at work and a timeline read as a stream are as before.
