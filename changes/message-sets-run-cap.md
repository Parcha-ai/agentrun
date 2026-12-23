---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: feature
---

A message's `max_cost_usd` may now set a run's cap higher as well as lower, in the same write that continues the run. A cap below what the run spent is still refused. `capabilities.features.message_sets_cap` says the server takes it.
