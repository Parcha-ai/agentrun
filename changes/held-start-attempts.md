---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: fix
---
Held computer starts are easier to follow. A provider with a slow boot gets its own start window, and a start that runs out of time names the phase it was in. GET /computers/held lists every provider attempt, including one that failed or timed out, with `ended_by` `start_failed` or `start_timeout`. Each attempt shows its `gpu`, `size` and `size_text`. A push keeps each file's modification time.
