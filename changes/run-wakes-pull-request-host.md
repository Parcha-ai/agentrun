---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
With `AGENTRUN_RUN_WAKES=1` and a launch hook, a run of a workspace can wait for its own pull request. The server asks the hook's host whether the pull request is the run's (kind `pull_request`), and the host hands over its reviews, failed checks, merge or close with the new `POST /v2/runs/{run_id}/pull-request-events`. A server token that names no person is the only caller it takes.

`wake.pull_requests` on a run lists the pull requests it waits for, also while its next wake is one set for a time.
