---
packages: @parcha/agentrun-kernel
kind: fix
---
The session's model proxy keeps a stream its provider holds alive for the client: after `KEEPALIVE_MS` (60 s) with nothing written to the client of an event stream begun, it writes a keepalive comment (`: keepalive`), and again each 60 s on, only between two events. A comment is no event, so every SSE client reads past it. The stall bound still counts the provider's silence alone.

Before, Claude Code's own client dropped a stream that sent nothing for 5 minutes and asked again, even with a longer idle wait set. On a local model, whose bound is 30 minutes, each request was then new to the proxy, so the bound never ended one: claude-agent on a silent local model retried every 5 minutes with no row. Now it ends failed at the bound, in the stall's words, after one request.

`KEEPALIVE_MS` is exported from `@parcha/agentrun-kernel/host`.
