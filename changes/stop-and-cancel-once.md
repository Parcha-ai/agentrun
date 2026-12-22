---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
`POST /runs/{run_id}/stop` and `/cancel` take an `Idempotency-Key`: a retry whose first answer was lost answers as the first did, after a server restart too, and never ends a turn started since. `last_message_id` names the newest message you know the run holds (`none` when it has taken none since its start); when a newer one has arrived, nothing is sent to the run and the answer is `412 precondition_failed` with `details.reason` `newer_message`. The console sends a key with each, so a Stop pressed while the server restarts is sent again.
