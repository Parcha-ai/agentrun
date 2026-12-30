---
packages: @parcha/agentrun-serve
kind: fix
---
In a team, the `team` tool's `read` of a worker says the worker's `state`, in the same words as `list`. A read of one of its files (`path`) says none.
