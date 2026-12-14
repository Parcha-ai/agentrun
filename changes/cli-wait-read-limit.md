---
packages: @parcha/agentrun
kind: fix
---
`agentrun runs wait` and `runs start --wait` no longer stop at a read the server refuses for now. A 429 marked retryable, such as a plan's limit on reads of one run a minute, prints its message and the wait on stderr, then the run is read again after its `retry_after_ms` (else Retry-After), and the wait goes on to the run's end. A refusal not marked retryable still ends the wait. A retryable 5xx is tried again a few times, never sooner than its `retry_after_ms`.
- A wait reads one run at most 11 times a minute: up to 6 reads at once, then one every 12 s. That keeps it under a 12-a-minute read limit while spreading the reads through the minute. A wait with `--timeout` reads on to its deadline and never past it. It also waits the page's `poll_after_ms` after a page with no new rows, not only after one marked `unchanged`. A queued run's timeline can answer at once with nothing new, and the wait used to read again straight away.
