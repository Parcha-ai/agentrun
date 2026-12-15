---
packages: @parcha/agentrun-serve
kind: fix
---
Postgres startup now refuses pending migrations that add unchecked constraints, omit the required text collation, update runs or journal rows outside a marked batch, or build unsupported indexes. The error names the file, statement and remedy before any pending SQL runs. Applied migrations and the runner floor stay unchanged on refusal.
