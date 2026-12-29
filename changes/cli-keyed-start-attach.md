---
packages: @parcha/agentrun
kind: feature
---
`agentrun runs start` now always sends an Idempotency-Key: `--idempotency-key`'s, or one made for the command (none for a `trigger_firing` body, the firing being its key). A start that fails prints the key on stderr, so sending the same command again with `--idempotency-key KEY` gets the run it may have started rather than a second one. Before, only `--wait` made a key, so a plain start that timed out could not be retried safely.
- A 5xx with no AgentRun error, such as a gateway's or CDN's page (a Cloudflare 520), is printed as `{"error": {"code": "unavailable", "retryable": true, "details": {"reason": "gateway_error", "status": 520}, "request_id": ...}}`, its request id from `x-request-id`, else `cf-ray`. The page itself is never printed. A start, whose key makes it safe, sends it again: a plain start for up to two minutes, `--wait` until its bound.
- `runs start --wait` at the concurrency limit (a 429 whose `details.reason` is `concurrency_limit_exceeded`) waits for a free slot under the 429's Retry-After until `--timeout`, and with no `--timeout` for as long as it takes, sending the start again under the same key.
- `runs start --attach PATH` (repeat it) uploads each local file in one request (`POST /files?path=NAME&sha256=HASH`) and adds its `file_id` to the body's `file_ids`. The run finds the file at `inputs/NAME`. Each upload's key derives from the start's, so a retry with the same `--idempotency-key` uploads nothing twice.
- `files upload --body-type` now sends any type but JSON as given, as its help said: `--body-type text/markdown` was refused. A route that takes only JSON no longer claims to.
