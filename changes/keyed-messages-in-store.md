---
packages: @parcha/agentrun-serve
kind: fix
---
`POST /runs/{run_id}/messages` with an `Idempotency-Key` and no `expect_mode` keeps its receipt with the command it writes, as a message that names its mode already did. A retry after the server went down between the write and its answer replays the first answer (`Idempotent-Replayed: true`, the same `message_id`) and writes nothing. Before, on such a retry the message was sent a second time: as another steer, another answer, another follow-up turn, or a message after the tool call it had declined. The replayed answer gives the run as it was just before the message, and a run the message opened again as queued. The key is kept for `limits.idempotency_ttl_s`.
