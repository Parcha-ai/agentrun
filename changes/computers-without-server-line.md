---
packages: @parcha/agentrun-serve
kind: feature
---
A runner's log now says, at each sweep, how many computers a provider lists that name a run but no server, and how many of those are past their deadline: one `computers_without_server` line per provider, with no computer's or run's id, and none when there are no such computers.
