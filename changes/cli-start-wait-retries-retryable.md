---
packages: @parcha/agentrun
kind: fix
---
`agentrun runs start --wait` sends the start again when the server answers it with a retryable error (such as `503 unavailable` while the run is still starting) or the connection closes before its answer, with the same body and the same Idempotency-Key, after the error's `retry_after_ms` (else a capped backoff), until `--timeout` (else 70 s). It used to exit at once while the server went on starting the run, so a script that started again under a new key got a second run. The key is `--idempotency-key`'s, else one made once for the command; a start with `trigger_firing` gets none, since its firing is its key. When it gives up, it exits non-zero and names the key (or the firing), so starting again with it gets the run already started. A refusal the server does not mark retryable still fails at once, and a server never reached is still exit 3 at once.
