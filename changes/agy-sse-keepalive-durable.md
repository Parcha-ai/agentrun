---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-acp
kind: fix
---
Model proxy policies can now set `keepAlive: false` to omit `: keepalive` SSE comments for strict SSE clients, and the Gemini proxy for `agy` disables proxy keepalives, strips upstream SSE comment and non-`data:` control lines, and counts consecutive premature stream aborts in `watchTurnFailures` so repeated client-side stream failures fail the run instead of completing with an error banner.
