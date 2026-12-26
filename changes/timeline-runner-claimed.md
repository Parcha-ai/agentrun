---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
A run's timeline row that names the runner which took the run up ("Run by runner … (agentrun …)") now also carries `phase: "runner_claimed"`, at the run's start and each time another runner goes on with it. A client can place the row or leave it out without reading its words. The field never says which runner, no other row has it, and runs recorded before this release show it too. The row's words, its place and what is stored are unchanged.
