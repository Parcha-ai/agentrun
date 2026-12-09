---
packages: @parcha/agentrun-serve
kind: fix
---
On Postgres, a runner's claim renew is now one statement on its lease connection instead of a four-round-trip transaction, so a renew sent before the runner's event loop is held (a run's long synchronous step) lands in the database, and its answer is read once the hold ends. Before, a hold longer than the renew's 8 s bound rolled back a renew the database had taken, and repeated holds lost the run's claim until the run failed. The claim's fences are unchanged: a stale epoch neither renews nor takes the run, and of a revive and a claim racing for a lapsed lease exactly one wins. A lease bound that fires late now reads an answer that already arrived before it gives up, on every lease transaction.
