---
packages: @parcha/agentrun-serve
kind: fix
---
A run whose cap is so low that it is told its budget before anything is priced no longer reads as stopped for its budget when it finishes under that cap. That first note tells the model the budget, not to finish, but the run's wind-down counted it like a finish note, so `stopped_for` read `"budget"` on a run that answered under its cap with no call refused. The note's `agentrun.cap_wrapup` row now carries `nonePriced: true`, and the wind-down skips that row. A call refused under the same cap after it still counts, and a finish note told once priced requests came in is unchanged.
