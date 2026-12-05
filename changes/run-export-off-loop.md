---
packages: @parcha/agentrun-serve
kind: fix
---
`GET /v2/runs/{id}/export` makes a run's share bundle in a worker thread, so a large run's export no longer holds the server's event loop (one held every request for up to 58 s). A scrub past its time budget now answers 413 `export_too_large`, as a bundle over its size cap does, instead of a 500; an export that fails closed names what threw (its error class, never its text) in its `export_failed` log line.
