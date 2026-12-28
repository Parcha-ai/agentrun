---
packages: @parcha/agentrun
kind: fix
---
`agentrun claude` and `agentrun codex` read their run less often, and wait when the server asks them to. While the terminal is not up yet the run is read at once, then every 10 seconds as long as its answer stays the same; once it is open, every 15 seconds. A `429` on such a read no longer ends the command: the next read waits as long as `Retry-After` says, five minutes at most. A read that never answers no longer holds up the attach. An end, a pause, a cap or a refused message that only the run's record tells may be said up to 15 seconds later.
