---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
A failed run whose error is `spend_cap_reached` now says which limit ended it, in the new optional `error.limit`: `usd` for its dollar cap, which a raise of `max_cost_usd` lifts, and `requests` for its limit of requests on free models (`limits.free_model_requests`, or the agent's `max_requests`), which no raise lifts. The code and the message are unchanged, and no other error carries the field, so a client that reads only `code` sees no change. The server works the field out from how the run ended, so a run that ended before this release reads it too, in its own read and in the run list (a list item saved before the upgrade is built again once). The TypeScript and Python clients and the console's types include it.
