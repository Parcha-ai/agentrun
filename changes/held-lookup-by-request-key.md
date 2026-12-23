---
packages: @parcha/agentrun-serve
kind: feature
---
A workspace backend can look up a held computer by its request key: `GET /v2/computers/held?lookup_only=<Idempotency-Key>` answers the `id` of the run made under it, 404 with `details.reason` `no_start_under_key` when there is none in the caller's workspace (`run_deleted` when it was deleted since), or 409 while the start is at work. The lookup starts nothing.
