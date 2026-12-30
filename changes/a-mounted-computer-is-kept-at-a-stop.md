---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: fix
---
When a runner stops, a computer that mounts the run's folder is kept for the next runner also where the folder's modes and links could not be recorded just then.
