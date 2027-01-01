---
packages: @parcha/agentrun-serve
kind: feature
---
A run can be started on a computer with no network: `egress: "none"` on `POST /runs` or `POST /agents/{id}/runs`, from anyone who may start the run.
The programs on the run's computer have no network, whatever `AGENTRUN_BOX_ALLOW` says; the run's folder is still saved. Where a run can't be held to it (a computer whose provider can't make one with no network, a computer kept between runs, a shell on Archil's serverless exec, a harness that runs programs of its own on the server), it is refused and never gets the list instead. The tools that work on the server (web search, web fetch, the browser tool, MCP servers) are the agent's own setting. In the console, "Run again" and "Run all again" start a run that had it with it. `capabilities.features.egress_none` says a server takes it.
