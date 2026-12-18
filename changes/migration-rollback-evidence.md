---
packages: @parcha/agentrun-serve
kind: feature
---
On a newer Postgres store, `migrate --plan --json` can now report `rollback` evidence for application rollback across compatible additions. The field is absent if any intervening migration lacks verified evidence, the runner floor is too high or a required constraint is missing or unvalidated. Applying migrations records evidence in a nullable ledger column and leaves prior rows unchanged.
