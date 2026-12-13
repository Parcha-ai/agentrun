---
packages: @parcha/agentrun-serve
kind: fix
---
Postgres migrations after 0044 can add a named CHECK or foreign key to an existing table with `NOT VALID` and no runner marker. Register the table and constraint in `VALIDATED_AT_OPEN` for validation after commit. The reviewer confirms that the previous release's writes already satisfy it. Startup, `agentrun-serve migrate` and `migrate --plan` refuse the `-- runners: breaking` header and breaking statements such as `SET SCHEMA` in new files. The policy also checks constraint additions and refuses inline validation inside guarded `DO` blocks.
