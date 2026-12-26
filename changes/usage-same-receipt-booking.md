---
packages: @parcha/agentrun-serve
kind: fix
---

`GET /runs/{run_id}/usage` now bills a tool charge at the amount its receipt acknowledged when the runner reported a different amount on the same receipt, as the run read and the bill already do. Before, its total and tools line used the runner's amount, so they could read above or below the bill.
The runner's amounts still apply when a paid call has no other price: one of the job's calls, or any of the run's once its cost is stored as an upper bound. In that case `/usage` can still differ from the run's tools figure. The live usage feed a host meters from is unchanged and keeps the runner's amount. The runner ledger keeps its record of the disagreement.
