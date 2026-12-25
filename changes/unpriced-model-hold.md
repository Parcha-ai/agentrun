---
packages: @parcha/agentrun-serve
kind: feature
---
`GET /runs/{run_id}/usage` says what a run's cap counts for model requests that ended with no figure (the provider broke the answer off, or reported no usage): `held_usd` on their `tokens` line, beside `so_far_usd` and `unpriced` (`runusage/13`). It is null when a request was held at none, and absent on a line whose cost is known. It is never a cost: `usd`, `total` and `billable_usd` read as before.
