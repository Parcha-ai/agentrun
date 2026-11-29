---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
The `/v2` contract can describe a run billed in credits (`credits/1`), for a host that bills that way. Additive only: no field is required and none is removed or changed, and this server never sets them, so every answer it gives reads as before. `Cost` lists `credits_charged` (the credits the run's own charges count: a held charge at its hold, a settled one at what it settled, a released one at 0) and `credits_held` (the part still held). `GET /runs/{run_id}/usage` lists the same two with `charge_state`, and its `reason` takes `credits`: the run has no dollar figure, so `lines` and `total` are null. A client that reads either answer keeps working as it is; one that bills a credit host reads the new fields where they are present.
