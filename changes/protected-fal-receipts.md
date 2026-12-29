---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel
kind: fix
---
Runs with a protected turn budget now wait for an outstanding fal job’s cost before taking more paid work when the report could exceed the reservation. If a handoff permanently lost the receipt needed to confirm the cost, start a new run to continue.
