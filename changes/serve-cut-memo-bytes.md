---
packages: @parcha/agentrun-serve
kind: fix
---
What the server keeps of a run's cut words (held values taken out) is bounded by bytes alone, so runs read in turn are each cut once. It kept the cuts of at most 16 runs and a whole answer of at most 32, so a server whose readers (requests, the run lister, a webhook's follower) read more runs than that in turn cut every text of every run again on every read. `AGENTRUN_CUT_CACHE_MB` (default 128, read at start) bounds it in MiB, clamped to 0 through 4096; a run of 60 web searches keeps about 300 KiB, so the default keeps about 440 such runs. The two memos of a run's whole answer are bounded by bytes too, at an eighth of it each, the least recently read going first. What a reader is served does not change.
- Measured with `scripts/cut-memo-bench.mjs` (50 runs of 60 web searches, read in turn 4 times): the reads after the first went from 0% to 100% kept, and a read from 120 ms to 23 ms at the median (135 to 26 ms at p95), serving the same bytes. Below the bound runs read in turn are kept; a bound smaller than what they need cuts again, as before.
- A purged or deleted run's cut words and answers are still dropped from every memo at once.
