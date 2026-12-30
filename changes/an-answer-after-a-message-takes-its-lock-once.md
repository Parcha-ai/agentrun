---
packages: @parcha/agentrun-serve
kind: fix
---
On Postgres, an answer that names `after_message_id` and lands as the run writes its journal is taken: the message waits for that write, and neither fails.
