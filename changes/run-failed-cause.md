---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, repo
kind: feature
---
A failed run says which part of it failed. Its `run_ended` log line adds `cause` (`model_error`, `harness_error`, `harness_install`, `harness_signin`, `child_exit`, `refused`, `setup`, `protocol`, `platform`, `limit`, `workflow_failed` or `internal`) and `said`, the first line of the failure's own words, cut of every secret the runner holds and clipped to 200 characters. A `run_failed` error with no more specific reason carries the same class as `details.reason` (`failurecause/1`); the class is kept on the run's end, so a run that failed before this has none. A run whose own process exited now says its exit code or signal, where it said its channel's socket closed.
