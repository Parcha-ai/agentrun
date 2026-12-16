---
packages: @parcha/agentrun-serve
kind: feature
---
`GET /v2/runs/{run_id}/usage` now counts Archil exec and disk grep calls on an `archil` tools line. Its `unit` is `"call"` and its `basis` is `"unpriced"`. Like calls to a tool with no price set, its `usd` is 0 and `not_metered_calls` holds the same count, so a reader never takes it for a charge of unknown cost. The run's cap never holds funds for these calls or refuses them. Setup and cleanup calls count alongside tool calls, including when the run has its own process. Calls made after the final usage read, such as an exec during computer release, are absent from that usage.

Each answer counts once, even for a nonzero exit, unreadable output, an empty grep or a pattern ripgrep rejects. An Archil refusal does not count. If the runner cannot tell whether a call ran, it counts the call, logs the uncertainty and never resends it. If a count cannot be saved, the runner logs the failure and retries the write once before reading usage. A missing count does not fail the run.

The server-wide `GET /v2/usage` does not include these calls; each run's own usage does.
