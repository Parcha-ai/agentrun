---
packages: @parcha/agentrun-serve
kind: feature
---
A run's cap can now be split into budgets: `limits` on `POST /v2/agents/{agent_id}/runs`, `POST /v2/runs` and a trigger's `start_run` target, as `{ time_usd, other_usd, allowances?: [{ provider, usd }] }`. Before, a body with `limits` was refused with `422`. The server keeps them with the run, shows them on its `cost.limits`, and enforces only the cap they add up to: `capabilities.budgets.limits` is `false`, and turns `true` once each budget is enforced.
- The budgets add up to `max_cost_usd` (within 1e-9); with no `max_cost_usd`, the cap is their sum. A figure below 0 or not finite, an allowance of 0, an empty or repeated provider, an unknown key and a sum that is not the cap are each `422` at their field.
- An allowance's `provider` is one this server prices, spelled as its charges spell it: a provider `GET /v2/settings/prices` lists, or a model provider whose key the server takes. Another name, or another case (`Daytona` for `daytona`), is `422 not_an_option`, with the right spelling in its fix where only the case differs.
- `PATCH /v2/runs/{run_id}` takes `limits` to raise them: a figure given may rise and never fall, one left out keeps its own, a new provider's allowance is added, and the cap rises to their new sum (a `max_cost_usd` sent beside them must equal it). A run started with budgets takes no bare `max_cost_usd` raise, and a run started without them gains none (`422 not_allowed`). A run paused at its cap resumes on the raise, as before.
