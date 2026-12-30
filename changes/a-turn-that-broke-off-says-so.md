---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun
kind: feature
---
A run whose turn broke off by itself says so: its `pending`, kind `stopped`, carries `broke_off: true`, so it can be told from one that a person stopped. The word is absent once somebody stops the run, and where the server doesn't know.

A run that leads a team hears of it once: of a worker's turn that broke off as `stopped`, never first as a wait without a name, and of a worker whose last wake is over and none will open it again, because it was kept too long, or its host has no try left for it, refuses it, can't say it was heard or never answers.
