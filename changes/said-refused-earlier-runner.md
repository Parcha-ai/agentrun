---
packages: @parcha/agentrun-serve
kind: fix
---
`POST /v2/runs/{run_id}/messages` with `said` is now 503 `unavailable`, retryable with `retry_after_ms`, and writes nothing while a live runner whose build does not know `said` is there. That is any runner except a release of 0.1.0-beta.64 or later or a canary of the server's own build. `learn: false` already gets the same refusal. The runner that ends a run reads `said`, not the server, so during a deploy that rolls the server before its runners, an earlier runner took the message and kept its whole `content` (the host's text around the person's words) as the owner's correction. Send the message again once every runner has rolled. A message without `said` is not affected.
