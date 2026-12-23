---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: feature
---
A message that continues a stopped run, or one waiting on a spent key, can lower its cap: send `max_cost_usd` with it, and the new turn is held to that figure from its first request. After that, a `PATCH` of the run's cap names the message that opened its newest turn as `after_message_id` (409 `raise_superseded` otherwise), so an older raise cannot undo the lower cap. A run's read gives `after_message_id` (null while no message has been sent), a message may send it back too, and the console sends it with a raise. A keyed message that names `after_message_id` can be looked up with `resolve_only` (`features.messages.durable_after_message`).
