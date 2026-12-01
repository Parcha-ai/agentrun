---
packages: @parcha/agentrun-serve
kind: fix
---
`GET /v2/runs/{id}/usage` now answers `200` after the run is purged (`DELETE /v2/runs/{id}`, or `DELETE /v2/agents/{id}` of an archived agent, which purges its runs). Before this fix it answered `410 purged`, so a client that bills a run's tools and computer time after the purge lost the usage. The purge keeps the usage answer as it read at the purge on the run's tombstone, and the route serves it with `purged: true` and `purged_at` (`runusage/8`). Every other route of a purged run still answers `410 purged`.
- What is kept: figures, codes, the names on the usage lines (model, provider, charger), times, and a vendor's ids for a browser session or a computer. No prompt, input, tool arguments or results, or file name is kept.
- It lives as long as the run's tombstone. No sweep removes a tombstone.
- A run purged before this release, or a run whose usage was withheld (`403`) when it was purged, kept no usage: its usage route still answers `410 purged`.
- A live run's `DELETE` is still `409 run_not_final`, nothing purged.
