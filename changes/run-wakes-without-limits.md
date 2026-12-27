---
packages: @parcha/agentrun-serve
kind: feature
---
With `AGENTRUN_RUN_WAKES=1` (off by default), what limits a run's wakes is what a person set:

- A run with no spend cap can wake itself. A cap a person set still holds over all of its turns, and pauses the run when it is reached.
- A wake can come at any time from 60 seconds on, no longer 30 days at most. One that repeats goes on until the `until` it names, or until the run or a person removes it; `target.wake.until` is absent when it names none.
- A run has at most 10 wakes at once instead of 5, because those due together are one message.
- A run keeps its five newest ended wakes, those the server put to rest included. One a person removed or turned off always stays.
