---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-codex
kind: fix
---
A Codex run, and a Pi run on the Responses API, now remembers an answer its harness left as soon as it had read the answer's last event, before the provider closed the stream. The next request that continues it is again held at what that answer billed and the bytes it adds, and, when it is stopped part way within 4 minutes, counts the part expected in the provider's cache at the cache-read rate. Before, such an answer was forgotten, so the next request was held at its local count and a stop of it counted no input as cached. An answer that is left before its last event is still never remembered.
