---
packages: @parcha/agentrun-serve
kind: fix
---
A read the server refuses under load is a 503 with Retry-After even when the embedder's `log` throws on its `read_shed` line. Before this, a log sink that threw synchronously turned the refusal into a 500, so a client lost the 503 it backs off on exactly when the server was overloaded. What the sink throws is now dropped, and the refusal is still counted in the server's gauge.
