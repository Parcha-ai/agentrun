---
packages: @parcha/agentrun-serve
kind: fix
---
On Postgres, an answer that names `after_message_id` and lands as the run writes its journal no longer deadlocks with that write and fails with `StoreBusy`.
