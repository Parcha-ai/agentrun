---
packages: @parcha/agentrun-serve
kind: fix
---
A read of a run's files (`GET /v2/runs/{run_id}/files`, `GET /v2/runs/{run_id}/files/{path}`, its recordings and its export) while its agent's purge runs now answers 410 `purged`, not 500. `DELETE /v2/agents/{agent_id}` deletes the agent's Archil disk before it writes each run's tombstone. A read in between asked Archil for the run's folder on a disk Archil no longer had, answered 500 ("Try again, and a new one starts", which no retry makes true) and opened a Sentry issue. The read now answers what the run answers once purged: before its folder is opened when the agent's purge has begun, and when the disk fails under the read and a purge began since. The 410's details are the run's tombstone's, with `purged_at` null until it is written. An Archil failure with no purge begun is still a 5xx.
