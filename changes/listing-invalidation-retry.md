---
packages: @parcha/agentrun-serve
kind: fix
---
Run listings retry invalidation after a failed store write, so a learning approval is reflected without a server restart. A list can still render while invalidation is waiting on the store.
