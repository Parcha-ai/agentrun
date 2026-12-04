---
packages: @parcha/agentrun-harness-acp
kind: fix
---
An agy run whose model request fails now ends failed (`model_request_failed`), not completed with the error as its answer. agy 1.5.14 writes a gateway's error on its turn's request up as its answer (`⚠ agent executor error: ... Error 500, ...`) and ends the turn as if it had answered. The harness now counts the failures of the turn's own requests and fails the run where agy gives up. That is at once on a status agy does not ask again (400, 401, 403, 404, 409, 422, 500, 501, 524, 529). On a status it does ask again (408, 429, 502, 503, 504), it is the 9th failure in a row, agy's last try (measured on the binary). A gateway that can't be reached counts as a 502. Every answer still reaches agy and is booked as it came, so a gateway timeout keeps its unknown cost. A side call with no tools neither counts nor starts the count again; a turn answer does. The run's words name the status, never the gateway's own. An error a gateway sends inside a stream that began 200 is not seen and still completes the run.
- `AGY_RETRIED_STATUSES`, `AGY_TRIES`, `agyGivesUp` and `watchTurnFailures` are exported.
