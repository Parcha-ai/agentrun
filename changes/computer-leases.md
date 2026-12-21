---
packages: @parcha/agentrun-serve
kind: feature
---
The server creates an empty table for computer leases on startup. PostgreSQL migration 0045 keeps the runner floor at 43. SQLite stays at version 20. Existing computer settings and cleanup continue to work as before.
