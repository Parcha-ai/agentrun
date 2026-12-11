---
packages: @parcha/agentrun-serve
kind: fix
---
A Postgres migration after 0044 can add a CHECK or foreign key to an existing table again: named, `NOT VALID` and registered for validation after commit, with no `-- runners: breaking` header. The reviewer confirms that the previous release's writes already satisfy it. The migration policy now refuses that header, and every breaking statement, in a file after 0044 at startup, in `agentrun-serve migrate` and `migrate --plan`, as CI already did. It also reads an `ALTER TABLE` inside a `DO` body for the constraint rules, so the guarded form that adds a constraint again unharmed is checked too, and `VALIDATE CONSTRAINT` stays refused there.
