---
packages: @parcha/agentrun-serve
kind: fix
---

`GET /runs/{run_id}/usage` now bills a tool charge at the amount its receipt acknowledged when the runner reported a different amount on the same receipt, as the run read and the bill already do. Before, its total and tools line used the runner's amount, so they could read above or below the bill. The runner's amount still applies when it is the only price a paid call has, and the runner ledger keeps its record of the disagreement.
