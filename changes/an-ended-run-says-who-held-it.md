---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
An ended or stopped run's read says which runners held it: `claim_history` on `GET /v2/runs/{run_id}` gives each claim's runner, epoch and start, and `until` for the claim that ended or stopped the run (null for the others, whose end is not given).
