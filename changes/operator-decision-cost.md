---
packages: @parcha/agentrun-serve
kind: fix
---
Run-level cost includes operator decision usage so it matches the usage lines. Decisions the workflow already booked count once. Operator-absorbed charges stay out of the customer bill. Decisions still outstanding when a turn ends are recorded as operator spend if they answer later. They cannot change the bill or move to the next turn.
