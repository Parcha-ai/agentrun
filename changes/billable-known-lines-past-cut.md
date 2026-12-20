---
packages: @parcha/agentrun-serve
kind: fix
---
When every unknown part of an ended run is a paid call absorbed with no figure (`absorbed: "cut_unpriced"` on its usage line: cut by a stop or a lost claim, never booked, or settled with none), the run read's `cost.billable_usd` now reports the run's known billable lines, those calls left out, where it read null. The run's `usd` and `unpriced` are unchanged and still say its cost is unknown. `cost.learning_spend` reads its `room_usd` and `bill_usd` against the same lines. A run with any other unknown part (a model request with no price, one cut at its hold, a charge on the run's model key with no figure) keeps `billable_usd` null, and a run with no such call reads exactly as before. The contract tag is now `billable/2`.
