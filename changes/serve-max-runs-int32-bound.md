---
packages: @parcha/agentrun-serve
kind: fix
---
`agentrun-serve` refuses `--loops`, `--max-runs` or `AGENTRUN_MAX_RUNS` above 2147483647 at startup, with an error naming the flag. Such a value was accepted before: on SQLite it was stored, and on Postgres the runner failed to register with a database out-of-range error.
