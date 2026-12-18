---
packages: @parcha/agentrun-serve
kind: fix
---
Operators can now see why `store_schema` is missing from `GET /v2/capabilities`. The server and runner log a rate-limited `store_schema_unread` warning when they cannot read the schema.
