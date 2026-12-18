---
packages: @parcha/agentrun-serve
kind: fix
---
Runs with `turn_budget_v1` now round each sampled compute line up to the next whole microdollar when it has a fractional cost. Measurements on the same line are added before rounding. Browser time and runs without turn budgets keep their existing rounding.
