---
packages: @parcha/agentrun-serve
kind: breaking
---
Postgres upgrades now commit each migration separately under one session advisory lock. If a later file fails, earlier files remain applied. Operators who relied on the entire upgrade rolling back should run `agentrun-serve migrate --plan` again, fix the first pending file's failure and resume with `agentrun-serve migrate`. Keep transaction control out of migration SQL and companion checks.
