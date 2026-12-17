---
packages: @parcha/agentrun-serve
kind: fix
---
On the model gateway, the built-in fal tool no longer leaves a run's hold unsettled when a job is unpriced and neither its submit nor its completed result states a cost. The job stays unknown until it is collected. When its result states no price evidence (no cost and no billed units), it is booked once at $0, since the gateway bills the run's key for it.

A cost the submit states still wins, and an explicit $0 there is now final; before, it was treated as unknown. A cost the result states is booked once, as before. fal's own queue, MCP, priced jobs and estimated-length jobs are unchanged.
