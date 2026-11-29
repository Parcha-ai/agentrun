---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun
kind: feature
---
A run create (`POST /agents/{agent_id}/runs` and `POST /runs`) takes an optional `run_id`, and the run is made under it, so a host that queues runs can reserve the id before the launch. It is a lowercase UUIDv7 whose time is any time in the past and at most 5 minutes ahead of the server's clock; anything else is `422 input_invalid` at `run_id`. Without it the server makes the id, as before.
- An id a run already has is `409 run_exists` (a new error code), unless the same `Idempotency-Key` and body ask again, which answers the first create; the same key with another `run_id` is `409 idempotency_mismatch`.
- Two servers on one store racing one `Idempotency-Key` with different bodies answer `409 idempotency_mismatch` to the loser instead of the winner's run.
- A create asking for a `run_id` another create is still making is refused before it prepares anything: `409 idempotency_in_progress` (retryable) under the first's key and body, `idempotency_mismatch` under its key with another body, `run_exists` otherwise. The second create never touches the first's held files or Mode 2 folder.
- A trigger firing's start refuses `run_id` (422 `not_allowed`): the server makes a firing's run id.
- `GET /capabilities` says so with `features.caller_run_id`, and `GET /v2/openapi.json` serves `RunCreate.run_id` and `run_exists` as server extensions.
- The client, the Python client and the CLI (`--run-id` on `agentrun runs start` and `agentrun runs create-inline-run`) carry the field.
- The runs lists' cursor (`GET /runs`, `GET /agents/{agent_id}/runs`, without `scope`) is documented as what it is, the base64url of a decimal offset into the newest-first list, so a host may compute one; a test pins it.
