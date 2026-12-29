---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-claude, @parcha/agentrun-kernel
kind: feature
---
A run on a model login its host supplies (`model_access`) says when the login's plan refused it, and takes a follow-up after a reached limit. Before, a reached plan limit, a 403 and a missing model all failed the run on the CLI's own words.
- A reached limit of the plan ends the turn at the first refusal and leaves the run waiting for a message (`input_required`, `idle`), as a person's stop does. `pending` is `{kind: "stopped", reason: "model_login_plan_limit", message, plan_limit}`, with the limit's name and when it resets; the `run.needs_input` webhook has `pending.reason` too. A person's stop has no `reason`. An ordinary 429 is still tried again.
- `model_login_token_refused` stops the turn the same way. It failed the run before.
- Two new codes fail the run, with `details.reason` `harness_signin` (`model_error` before): `model_login_forbidden` (HTTP 403: the login may not make the request or its plan does not include the model, and the answer does not say which) and `model_login_model_unavailable` (HTTP 404 for the model).
- A turn the login stopped has a `completed_turn`, and `follow_up_after` takes it, so a run with per-turn budgets goes on too.
- `GET /runs/{id}` has `plan_limit`: `limit`, `status`, `used_percent` (0 to 100) and `resets_at`, as Anthropic last said them in the run's newest turn that heard. Only `status` is always there; no `used_percent` means unknown.
- For adapter hosts: `ClaudeLoginToken` takes an optional `planRefused(refusal)`, and with it a session's `turn_end` event can carry `planLimit`. A login without it behaves as before.
