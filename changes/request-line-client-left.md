---
packages: @parcha/agentrun-serve
kind: feature
---
A request whose client left while it waited for the answer, such as a client past its own timeout, has a log line: `event=request method=GET path=... closed=client ms=...`, where `ms` is how long the client waited. Before, only a client that left while it sent its body had one, with no `ms`.
