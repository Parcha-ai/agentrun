---
packages: @parcha/agentrun-serve
kind: feature
---
A runner on a Postgres store now claims a run when it is queued, not at its next poll: the store sends a `NOTIFY` on the schema's channel (`agentrun_queued_<schema>`) once a run is committed queued, and each runner listens on one connection of its own (opened again 2 s after it is lost). A run created through a server whose runners are in other processes (a runner pod) no longer waits up to a second (half a second on average) for its claim. The poll stays: a missed notice is found there, as before.
