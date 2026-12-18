---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
When a routed model request loses its answer and the serving provider is unknown, the next request checks the model key's remaining budget at the highest configured rate for the lost call. A recognized serving host still uses its provider's rate. The run's reported cost is unchanged.
