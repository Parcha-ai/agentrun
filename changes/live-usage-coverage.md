---
packages: @parcha/agentrun-serve
kind: feature
---
A server token without a delegated caller can read a negotiated run's cumulative usage at `GET /v2/runs/{run_id}/usage/live`. The response names missing sources and withholds covered IDs when coverage is incomplete. Authenticated tool and gateway adapters report independent checkpoints. Notifications prompt a fresh read and can repeat after restart. A retained snapshot can receive receipt corrections after deletion. New launches still need the live usage capability, which remains off.
