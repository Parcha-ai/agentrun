---
packages: @parcha/agentrun-serve
kind: fix
---
`POST /v2/runs/{run_id}/pause` and `/resume` on a workflow run that ends while the request is in flight now answer 409 `not_continuable` in the end's words ("This run is finished. Start a new run of the agent.", or failed, or cancelled), not retryable, with nothing written. They used to answer 500 `internal`, retryable, with the store's `run ... is not running (it ended, or there is no such run): it takes no command`, when the run read as running and then ended before its pause or resume command was written. The same holds with an Idempotency-Key and without one.
