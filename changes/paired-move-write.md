---
packages: @parcha/agentrun-serve
kind: fix
---
On servers that share one store, a store write that fails while a paired computer moves between them no longer ends the run's claim on it or closes its new connection.
