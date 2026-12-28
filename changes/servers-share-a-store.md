---
packages: @parcha/agentrun-serve
kind: feature
---
Several API-only servers can serve one Postgres store at once: set `AGENTRUN_SHARED_STORE=1` on each. One that stops or dies leaves the others serving. The switch is off by default, and a store then has one server at a time, as before.
- Each needs `AGENTRUN_API_ONLY=1`, `--no-runner`, a token and `AGENTRUN_SEAL_KEY` given in its environment, the runs' folders on Archil and `AGENTRUN_MIGRATE=off`. A start that lacks one is refused, and says which.
- A server with the switch off, or a build from before it, never serves beside those that share: it waits for them all to stop, and they wait for it. Go down to one server before you turn the switch off or roll back to an earlier build.
- A script (`POST /v2/scripts`) runs on the server that took it. Another server that gets its answer or its stop passes the request on to that one, over plain HTTP, so the servers must reach each other on their port.
- A server that reserves paired computers (`AGENTRUN_EMBEDDED_GRANT`, `AGENTRUN_EMBEDDED_GRANTS`) cannot share its store yet: its start is refused.
