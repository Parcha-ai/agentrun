---
packages: @parcha/agentrun-serve
kind: fix
---
A working CLI run's `last_progress_at` no longer falls back to its claim while its turn keeps working. The run's record dates each call and message (`at`), but a tool call on the run's computer also keeps its computer calls beside it, in an entry that says no time. Such an entry took the read's time, which for a CLI run is its live tick, and that tick moves only with the tool the runner holds. One computer-backed call after the others put a long turn's `last_progress_at` back at its claim, so a caller that ends quiet runs ended working runs. Progress now only moves forward: an entry with no time of its own leaves it at the newest time written before it.
