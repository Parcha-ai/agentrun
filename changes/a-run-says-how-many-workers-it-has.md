---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
A run that leads a team says how many workers it started: `team: {workers}` on `GET /v2/runs/{run_id}` and on each run of `GET /v2/runs`. A worker's run says whose it is: `team: {lead, name}`, by the server's own record of the start, never by a label. `team` is absent on any other run, on a server without `AGENTRUN_RUN_TEAMS=1`, and in a shared run.
