---
packages: @parcha/agentrun
kind: fix
---
`agentrun pi` now bounds dialing before the run's first frame (matching the startup wait) and cancels a run it started if dialing times out or the process receives `SIGTERM` or `SIGHUP` before anything is shown (`SIGHUP` writes nothing to the terminal). Paused runs, runs waiting on a person, `--run` attaches, and reconnections after the first frame are unchanged.
