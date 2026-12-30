---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun
kind: feature
---
With `AGENTRUN_RUN_WAKES` on, a wake that a run set on itself also opens a run paused idle under its open terminal, when the last turn completed: one turn, on the keys the run holds. The run's read says so as `takes_wakes: true` beside `idle_paused`. After a person's stop the wake waits for their next message, and comes at the pause that follows it.
