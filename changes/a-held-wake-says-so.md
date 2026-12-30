---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun
kind: feature
---
A run whose turn was interrupted while a wake it set on itself stands says so: `wake_held: true` on the run, in the
runs' list and on the wake's own row among the triggers. That wake opens nothing until a person writes to the run.
