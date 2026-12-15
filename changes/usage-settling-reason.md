---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
`GET /runs/{run_id}/usage`'s `reason` takes `settling` (`runusage/10`), for a host whose booking settles after the run ends: the run has ended (`ended_at` set) and its booking isn't final yet, so `lines` is null and `total.usd` is null beside what is known so far, until it settles. Additive only: this server's booking is final at the run's end, so it never answers `settling`, and every answer it gives reads as before. The console's Dev tools say the run has ended and its cost by line appears once its charges settle.
