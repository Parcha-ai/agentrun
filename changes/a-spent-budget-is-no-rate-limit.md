---
packages: @parcha/agentrun, @parcha/agentrun-serve
kind: fix
---
When a model gateway says at status 429 that the budget of a run's key is spent, the run ends in the gateway's words on every harness and isn't asked again. It no longer reads as a rate limit.
