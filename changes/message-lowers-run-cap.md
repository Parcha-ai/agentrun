---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: feature
---
A message that continues a stopped run, or one waiting on a spent key, can lower its cap: send `max_cost_usd` with it, and the new turn is held to that figure from its first request. After that, a `PATCH` of the run's cap names the message that opened its newest turn as `after_message_id` (409 `raise_superseded` otherwise), so an older raise cannot undo the lower cap. `capabilities.features.message_lowers_cap` says a server takes it. A run's read gives that id as `raise_after_message_id`, and the console sends it.
