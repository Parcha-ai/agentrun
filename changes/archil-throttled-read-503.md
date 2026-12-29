---
packages: @parcha/agentrun-serve
kind: fix
---
A request that meets an Archil disk which throttles it (429, or `503 SlowDown`), fails with another 5xx or never answers, such as `GET /v2/runs/{run_id}/files`, now answers `503 unavailable` with `retryable: true` and `retry_after_ms`, where it answered `500 internal`. It files no Sentry issue; Archil's own words stay on the server's log. A refused account key, a disk that is gone, a `501`, and an append that may have landed still answer `500`.
