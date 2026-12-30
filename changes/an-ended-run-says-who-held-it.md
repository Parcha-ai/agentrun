---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
`GET /v2/runs/{run_id}?claims=whole` says which runners held an ended or stopped run: `claim_history` gives each claim's runner, epoch and start, and `until` for the claim that ended or stopped the run (null for the others, whose end is not given). Without `claims`, the read is as it was.
