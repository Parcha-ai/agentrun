---
packages: @parcha/agentrun-serve
kind: breaking
---
A read refused because its caller already has as many reads in flight as its lane takes (`details.reason` `caller_busy`: a workspace, person or API key at its `AGENTRUN_SHED_CALLER_READS`, 4 by default) is now 429 `rate_limited` instead of 503 `unavailable`. It is still retryable, with the same `retry_after_ms`, `Retry-After` and `details.reason`, and nothing of it was read. A read refused while the server is behind or full (`loop_behind`, `server_busy`) stays 503 `unavailable`. A 503 now means the server is in trouble, and a 429 means the caller is reading too much at once. A client that retries only a 503 for a shed read should retry a retryable 429 too, after its `Retry-After`. `@parcha/agentrun-client` already does. Every shed read in the OpenAPI document now lists the 429 next to its 503.
