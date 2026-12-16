---
packages: @parcha/agentrun-serve
kind: fix
---
`GET /v2/stats`, the read behind the console's Mission Control, answers faster on a server with many runs. One request read the store's agents and runs four times (for the counts, the analytics, the usage and the learning counts); it now reads them once and shares the result within that request. To count the runs still in flight it built each such run's full view; it now takes the status from the run's listing when the listing is current, and builds the full view only for a run whose listing is behind. The response is unchanged. `node scripts/bench-stats.mjs` measures it against a local server seeded with 200 agents and 5,000 runs.
