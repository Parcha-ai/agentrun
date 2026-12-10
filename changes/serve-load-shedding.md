---
packages: @parcha/agentrun-serve
kind: feature
---
A server that falls behind refuses reads before it starts them, so a run's start, message, stop and cancel, and the health, liveness and capabilities checks, still answer while clients poll more than it can serve. A refused read is `503 unavailable` with `retryable: true`, `retry_after_ms`, `details.reason` (`loop_behind`, `server_busy` or `caller_busy`) and a `Retry-After` header; the served OpenAPI document lists the 503 on every read that can be refused. A client that retries a 503 should wait the time it names.
- A read is refused while, over the last 5 s, the event loop's 99th-percentile lag is `AGENTRUN_SHED_LAG_MS` (default 500) or more and the loop was held for `AGENTRUN_SHED_HELD_PCT` (default 50) percent of the time, while `AGENTRUN_SHED_READS` (default 64) reads are in flight, or while its caller has as many in flight as it may: `AGENTRUN_SHED_CALLER_READS` (default 4) for each workspace, person or API key, `AGENTRUN_SHED_HOST_READS` (default 32) for a server token sent for no one or the console's session.
- A server token's light list of working runs (a host's sweep) has its own lane, `AGENTRUN_SHED_SWEEP_READS` (default 2), and is never refused for the loop's lag or the server's total.
- `AGENTRUN_SHED=0` turns it off. The `server_gauge` line adds `reads_in_flight`, `shed_loop_behind`, `shed_server_busy` and `shed_caller_busy`.
