---
packages: @parcha/agentrun-serve
kind: fix
---
`POST /agents` and `POST /triggers` with an `Idempotency-Key` make one agent or trigger even when the server stops after making it and before keeping its answer. A retry under the key answers the one the first request made, as it reads now, marked `idempotent-replayed: true`; before, it made a second one, or was refused because the id or the name was taken. A webhook trigger's secret is not shown again: `POST /triggers/{id}/secret` makes a new one. A retry for a trigger deleted since is a 404 and makes no other.
