---
packages: @parcha/agentrun-dsl
kind: feature
---
A call's retry honors the provider's Retry-After. A host that parsed one passes it as `retryAfterMs` on the `EffectFailure` (a finite number >= 0; anything else is dropped), and the next attempt waits the longer of it and the linear `retry.backoff_s` × attempt, still capped by the poll window. The attempt's `effect.failed` event carries it as `retry_after_ms`. A failure without it waits exactly as before.
