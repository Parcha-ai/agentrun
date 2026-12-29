---
packages: @parcha/agentrun-serve
kind: fix
---

A pi session's model proxy now checks which process calls it, as the other harnesses' proxies do: a request with the session's key is taken only from the run's own process.
