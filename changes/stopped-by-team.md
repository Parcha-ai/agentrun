---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun
kind: feature
---
**A worker that its team stopped says so.** Where a run was stopped by the run that started it, or with that run, its `pending` of kind `stopped` carries `by_team: true`. It is absent when a person stopped the worker too, and when its turn ended by itself.
