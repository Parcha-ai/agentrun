---
packages: @parcha/agentrun
kind: fix
---
`agentrun runs start --wait` now waits out a hosted server's refusals before it gives up. A 409 `idempotency_in_progress` (the first start under the key is still being made) is sent again under the same key after 2 s; it used to exit 1 while the server went on starting the run. A retryable refusal that names no `retry_after_ms` waits its `Retry-After`, else 2 s, instead of 0.5 s. With no `--timeout`, the start keeps trying for 120 s (it was 70 s), long enough to outlast a server restart. A 409 `idempotency_mismatch`, or any other refusal not marked retryable, still exits 1 at once. When the start gives up, it exits 1 and names the key, plus the run when the server named one, so starting again under that key gets the same run, not a second one.
