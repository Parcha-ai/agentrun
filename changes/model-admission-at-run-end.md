---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel
kind: fix
---

A run stops admitting model requests as it ends. A request that was recorded but never sent is withdrawn at no cost. If the withdrawal cannot be confirmed within the booking deadline, the end keeps the cost unknown.
