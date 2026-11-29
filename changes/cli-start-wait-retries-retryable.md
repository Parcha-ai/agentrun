---
packages: @parcha/agentrun
kind: fix
---
`agentrun runs start --wait` sends the start again when the server answers it with a retryable error (such as `503 unavailable` while the run is still starting), with the same body and the same Idempotency-Key, after the error's `retry_after_ms` (else a capped backoff), until `--timeout` (else 70 s). It used to exit 1 at once while the server went on starting the run, so a script that started again under a new key got a second run. The key is `--idempotency-key`'s, else one made once for the command. When it gives up, it exits non-zero and names the key, so a retry with `--idempotency-key` gets the run already started. A refusal the server does not mark retryable still fails at once.
