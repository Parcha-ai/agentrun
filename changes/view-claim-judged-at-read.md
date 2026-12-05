---
packages: @parcha/agentrun-serve
kind: fix
---
A run's view (`GET /v2/runs/{id}`) serves its `claim` as of the moment its row was read, not the moment the view finished building. Runners renew a 30-second lease every 10 seconds, so the row a view reads has 20 to 30 seconds of lease left. A long run's view can take longer than that to build, and it then served `claim: null` for a run a runner was holding, on every read for the rest of the run. The lease is now judged at the instant the row was read, on both build paths.
