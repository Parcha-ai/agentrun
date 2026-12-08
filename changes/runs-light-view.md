---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
`GET /runs?status=working&view=light` (`runslight/1`) tells a host that polls the server which runs still work, from the runs' rows alone. `GET /runs?status=working` builds the view of every working run that moved since it was last listed, which is nearly every one while they work, so polling it holds the event loop for longer the longer the runs are. The light view builds none. Each entry of `working` has the run's id, agent, status, state, cost and cap as last listed, whether the run moved since (`behind`) and whether a runner holds it now (`held`). An ended run is never in it. A server of an earlier build ignores `view` and answers the full list.
