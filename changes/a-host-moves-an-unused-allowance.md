---
packages: @parcha/agentrun-serve
kind: feature
---
A host can move a run's unused allowance to its shared budget, its cap unchanged: `PATCH /runs/{run_id}` with `{"move": {"id", "from", "usd"}}`, by a server token without `AgentRun-Caller`. The run's runner refuses a move that would leave the allowance below what it has spent and holds. The same `id` sent again reads what became of the move and has one effect. A run paused at its cap goes on once the move is taken. `capabilities.budgets.moves` says that a server takes it.
