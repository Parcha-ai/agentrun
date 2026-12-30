---
packages: @parcha/agentrun-serve
kind: fix
---
A run started with `files_from_run` whose copy of the earlier run's files never came to its end can't be exported: `GET /runs/{run_id}/export` answers 409 `not_exportable` with `details.reason` `files_incomplete`.
