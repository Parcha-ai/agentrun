---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-claude, @parcha/agentrun-kernel
kind: feature
---
A run on a model login its host supplies (`model_access`) says when the login's plan refused it. Before, a reached plan limit, a 403 and a missing model all ended the run on the CLI's own words.
- The run's error starts with one of three new codes, each with `details.reason` `harness_signin` (a 403 or 404 read `model_error` before): `model_login_plan_limit` (a limit of the plan is reached), `model_login_forbidden` (HTTP 403: the login may not make the request or its plan does not include the model, and the answer does not say which) and `model_login_model_unavailable` (HTTP 404 for the model).
- With `model_login_plan_limit`, `error.details.plan_limit` holds the limit's name and when it resets. The turn ends at the first refusal and is not tried again. An ordinary 429 still is. The run fails, so it takes no more messages; its record keeps the conversation and the CLI session.
- `GET /runs/{id}` has `plan_limit`: `limit`, `status`, `used_percent` (0 to 100) and `resets_at`, as Anthropic last said them in the run's newest turn that heard. Only `status` is always there; no `used_percent` means unknown.
- For adapter hosts: `ClaudeLoginToken` takes an optional `planRefused(refusal)`, and with it a session's `turn_end` event can carry `planLimit`. A login without it behaves as before.
