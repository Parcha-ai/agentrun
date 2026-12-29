---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun
kind: feature
---
A run whose turn broke off by itself says so: its `pending`, kind `stopped`, carries `broke_off: true`, so it can be told from one that a person stopped. The word is absent once somebody stops the run, and where the server doesn't know.
