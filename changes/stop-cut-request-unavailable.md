---
packages: @parcha/agentrun-serve
kind: fix
---
A request still in flight when the server stops no longer answers a 500 or files a Sentry issue. The stop ends the request's connection, then closes the store, so the request's next store read met `StoreClosed`. That error now answers `unavailable` (503, retryable, `retry_after_ms` 1000) over HTTP and through an MCP tool call, and goes to neither the log nor Sentry. Send the request again, to the next server.
