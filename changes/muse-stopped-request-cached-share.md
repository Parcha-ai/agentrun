---
packages: @parcha/agentrun-harness-acp
kind: fix
---
A model request that is stopped part way in a Muse Code run now counts part of its input at the cache-read rate, as Claude Code, Codex, Grok Build and OpenCode runs do. The part is what the answer before it reported read from and written to its provider's cache, when that answer is of the same conversation and model, came less than 4 minutes earlier, and the stopped request carries its whole request. Otherwise nothing is counted as cached. On a run whose cap prices the expected cost of a request, such a request is also held at the lower figure.
