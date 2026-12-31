---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun
kind: feature
---
The answer to `POST /runs/{run_id}/stop` has `wakes_ended` when the stop took away wakes the run had set on itself: how many, so a stop of a resting run, which answers `stopped: false`, says that its wake will not come. The field is absent when there were none.
