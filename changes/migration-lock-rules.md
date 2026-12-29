---
packages: @parcha/agentrun-serve
kind: feature
---
Postgres migration checks now refuse blocking index builds on any table, unique indexes and added columns with unsafe defaults. A reviewed `-- contract: <object> unused since <release>` header permits a single-object table or column drop or rename after both rollback targets have stopped using it. Published SQL keeps its existing behavior.
