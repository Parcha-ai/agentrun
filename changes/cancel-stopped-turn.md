---
packages: @parcha/agentrun-serve
kind: fix
---
`POST /runs/{id}/cancel` now cancels a run a person stopped. A stopped agentic run reads `input_required` (pending kind `stopped`), stays in `GET /runs?scope=active`, and a message continues it. Its cancel answered `202` with `already_terminal: true` and left it exactly as it was, still continuable and still active. Now the cancel is taken (`cancel_requested: true`): the run reads `cancelled` in its read and in the list, leaves the active list, refuses a message, and its end is told as a cancelled run's (`run.ended`). A second cancel answers `already_terminal: true`. The run ends at the cancel's time, so a stop cancelled long after it is still told; its cost and journal stay those of its stop.
