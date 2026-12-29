---
packages: @parcha/agentrun-serve
kind: feature
---
The server can wake a run by itself while the run's goal is still open. There is one such wake for a run at most: a person sees it on the run as `wake` and can take it away, and a stop or a cancel ends it. A run that ended a turn with such a wake to come says `goes_on: true`, on its read, in the lists and in its webhook notice. Only with `AGENTRUN_RUN_WAKES=1`.

A run's start, a message and `PATCH /runs/{run_id}` take `goal` from the server's host: `cap_by_person`, a person set the run's cap, and `host_key`, the `model_key` is one the host made for its own model gateway. `capabilities.features.run_goes_on` says that a server takes it.
