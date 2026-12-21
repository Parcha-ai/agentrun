---
packages: @parcha/agentrun-serve, @parcha/agentrun-dsl
kind: fix
---
With `AGENTRUN_JEV_ROUTE` set, workflow decisions run on `jev-1.16.0` only. A node naming any other model, including `jev-1.14.0`, `jev-latest` or `jev-preview`, shows as a run blocker and starts no run (`409 agent_not_runnable`); change it to `jev-1.16.0` or remove `model`. Capabilities list `jev-1.16.0` as the only model. A server without the variable is unchanged.
- The refusal of a model a provider does not take now says which models it does take.
- On any server, a node pinned outside a provider's closed model list (Parallel's modes) now starts no run, where it failed before its first node.
