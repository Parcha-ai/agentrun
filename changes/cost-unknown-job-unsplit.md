---
packages: @parcha/agentrun-serve
kind: fix
---
`GET /v2/runs/{id}` no longer reads a bare `cost.usd: null` for a run that learns whose end could not tell its job's cost from its compile turn's. That happens when one of the job's requests is booked only after the compile turn has read the job's cost: the run's whole cost is stored, but the job's part and the learning figures beside it are unknown. The read now says why with `cost.unknown: "job_unsplit"` (costunknown/2), as it says `booking_unread` for an end that could not read its booking. A reader that bills still holds the run, as on any null. Every other run reads as before.
