---
packages: @parcha/agentrun-serve
kind: fix
---
The console's Report keeps the raw JSON open when a run completes: opening "Show raw JSON" while the run was still settling no longer snaps back to the fields once the run's end read adds its artifact.
