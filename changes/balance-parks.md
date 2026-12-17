---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
On runs pinned to per-turn budgets, a verified host stop interrupts work and shows `pending.kind` as `balance`. Cleanup retries until the provider confirms billing stopped. A funded resume clears only the current balance pause. During cleanup it returns a retryable 409 `release_pending`. A failed verifier returns 503 and a rejected control returns 409. Neither changes the run. The feature stays off by default.

Feedback and queued messages preserve an active balance pause when they reopen a stopped run. If the turn completed, the host must clear the pause before a follow-up can start. A funded resume then reports `resumed: false` and leaves the completed turn idle. Balance identifiers accept up to 512 Unicode characters.

Control revisions must increase within a turn. Numbering across turns is unconstrained. For ordinary workflow pause and resume, clients can omit the body or send `{}`. A computer that opens during a stop still requires confirmation that provider billing ended, even if deletion was requested before the runner parked.

After a runner crash, funding clears only the balance stop. A separate wait for input or budget remains in effect.

After provider release, a funded resume returns 503 with `Retry-After: 1` until usage covers the released resources. Retry with the same key. The TypeScript client preserves the idempotency key and request options when a workflow pause or resume includes an explicit empty body.

A model request interrupted by a funding stop and retried on the same turn has `absorbed: "funding_drain"` on the interrupted usage line. Its cost still counts toward the cap. Only the retry is billed.
