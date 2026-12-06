---
packages: @parcha/agentrun-serve, @parcha/agentrun, @parcha/agentrun-client, repo
kind: fix
---
`POST /runs/{run_id}/pause` and `POST /runs/{run_id}/resume` take an `Idempotency-Key`. A retry with the same key answers as the first request did (`Idempotent-Replayed: true`) and writes no second command. Before, a resume retried after a newer pause undid that pause, and a pause retried after a newer resume undid that resume. The key is kept on the command, hashed, for the key's window (`limits.idempotency_ttl_s`), so a retry after a restart, or one sent to another server on the same store, still finds it. The CLI sends the key with `--idempotency-key`, and the Python client takes `idempotency_key=`. The TypeScript client takes `runs.pause(id, { "Idempotency-Key": key }, options)`. A call written as `runs.pause(id, options)` still passes its options.
