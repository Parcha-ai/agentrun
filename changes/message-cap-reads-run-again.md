---
packages: @parcha/agentrun-serve
kind: fix
---

A message with `max_cost_usd` sent as a run stops is written to the stopped run. It no longer answers 500 when the run was waiting on an approval as the message arrived.
