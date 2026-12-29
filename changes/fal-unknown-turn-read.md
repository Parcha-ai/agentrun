---
packages: @parcha/agentrun-serve
kind: fix
---
Hosts using turn budgets can read an ended run even when a fal call on its model key has no measured cost. The response explains why the budget is unavailable. A follow-up leaves the turn and its reservations intact and tells the caller how to proceed.
