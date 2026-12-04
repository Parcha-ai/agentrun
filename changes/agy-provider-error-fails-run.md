---
packages: @parcha/agentrun-harness-acp
kind: fix
---
An agy run whose model request fails now ends failed (`model_request_failed`), not completed with the error as its answer. agy 1.5.14 writes a gateway's error on its turn's request up as its answer (`⚠ agent executor error: ... Error 500, ...`) and ends the turn as if it had answered. Its model proxy now ends the run where agy gives up. That is at once on a status agy does not ask again (400, 401, 403, 404, 409, 422, 500, 501, 524, 529). On a status it does ask again (408, 429, 502, 503, 504), it is the 9th failure in a row, agy's last try (measured on the binary). The run's words name the status, never the gateway's own. A side call with no tools is not counted, and an answer starts the count again. An error a gateway sends inside a stream that began 200 is not seen and still completes the run.
- `geminiPolicy` now returns `answered(status)` beside the policy, and `AGY_RETRIED_STATUSES`, `AGY_TRIES` and `agyGivesUp` are exported.
