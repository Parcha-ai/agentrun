---
packages: @parcha/agentrun-serve
kind: fix
---
serve: `GET /v2/runs/{id}/computer` no longer answers `live` with a viewer link for a parked run whose desktop or phone view had not yet closed. A parked run takes no take-over, but its state is written before its runner lets the view go, and a read in that gap was handed a link to a screen it could not drive. It now reads `none` with `session: "closed"`, as it does once the view closes.
