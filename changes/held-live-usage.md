---
packages: @parcha/agentrun-serve
kind: feature
---
When `GET /v2/capabilities` advertises `live_usage_v1`, a server token without `AgentRun-Caller` can
request live usage on `POST /v2/computers/held`. The server also checks readiness, so setting
`AGENTRUN_LIVE_USAGE_V1` alone cannot enable this feature.
Send an `Idempotency-Key`, a `host_scope` of kind `held_computer` and
`features: {"live_usage_v1":true}`. Reuse the same body on retry. A different request under that key
returns 409. Read `/v2/runs/{id}/usage/live` with the returned id. Missing time evidence keeps usage
incomplete, including after release.
