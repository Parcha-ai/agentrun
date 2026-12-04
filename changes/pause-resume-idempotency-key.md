---
packages: @parcha/agentrun-serve, @parcha/agentrun, repo
kind: fix
---
`POST /runs/{run_id}/pause` and `POST /runs/{run_id}/resume` take an `Idempotency-Key`. A retry with the same key answers as the first request did (`Idempotent-Replayed: true`) and writes no second command. Before, a resume retried after a newer pause undid that pause, and a pause retried after a newer resume undid that resume. The CLI sends the key with `--idempotency-key`, and the Python client takes `idempotency_key=`.
