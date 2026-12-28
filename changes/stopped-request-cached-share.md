---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-acp, @parcha/agentrun-serve, @parcha/agentrun-client
kind: fix
---
A model request that is stopped part way in a Grok Build or OpenCode run now counts part of its input at the cache-read rate, as Claude Code and Codex runs do. Before, a stop whose answer had reported no usage counted all of its input as uncached. The part is what the answer before it reported read from and written to its provider's cache, when that answer is of the same conversation and model, came less than 4 minutes earlier, and the stopped request carries its whole request. Otherwise nothing is counted as cached. On a run whose cap prices the expected cost of a request, such a request is also held at the lower figure.
A `tokens` line of `GET /v2/runs/{run_id}/usage` now reports `stopped_cached_tokens`, the input tokens of its stopped requests that were counted as read from the cache. It is a count, not a price, for a host that bills from its own meter.
