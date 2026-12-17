---
packages: @parcha/agentrun-serve
kind: fix
---
On the model gateway, the built-in fal tool no longer leaves a run's hold unsettled when a job is unpriced and neither its submit nor its completed result states a cost. The job stays unknown until it is collected. When its completed result states no price evidence (no cost and no billed units), it is booked once at $0, since the gateway bills the run's key for it. A result read that is still pending (a 202, or an `IN_QUEUE` or `IN_PROGRESS` status) is not a result: the job stays collectible and nothing is booked.

A cost above $0 the submit states still wins, and a $0 there still means no price, as before. A cost or billed units the result states are booked once, as before. fal's own queue, MCP, priced jobs, estimated-length jobs and a durable step recovered at an unknown cost are unchanged.
