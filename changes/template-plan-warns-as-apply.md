---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: fix
---
`POST /templates/{id}/apply` with `dry_run: true` now answers in `plan.warnings` the warnings the apply itself gives about the agent it makes (`template-plan/3`), not only its grants'. These include a model with no price here under the package's `budget`, whose capped runs are refused 409; a key each run must bring; a tool the server denies; the model or computer picked in place of the package's; a pinned send left denied; and the rest of the save's warnings. Before, such a plan answered `warnings: []` and the apply made the agent, so the first a person heard of an unpriced model was a refused run. Each trigger's warning stays in `plan.triggers`, a twin's in `plan.twins`, and a GitHub tool's App permissions are read by the apply alone. `agentrun deploy` prints each of these warnings under its plan, before it asks to apply.
