---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
With `AGENTRUN_RUN_WAKES=1` and a launch hook, a run of a workspace can sleep until something happens at a connection, such as a calendar: `connection: { name, event, thread? }` in the `wake` tool, with `until`, its last day, 30 days ahead at most. The server asks the hook's host whether the run may wait for it (kind `connection`), and the host hands each event over with the new `POST /v2/runs/{run_id}/wake-events`. The run is told the event's name, time and id, and reads the rest itself. A server token that names no person is the only caller it takes.
