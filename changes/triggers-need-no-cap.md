---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: feature
---
A trigger no longer needs a spend cap. A `start_run` target with no `max_cost_usd` of its own, of an agent with no default cap, is taken (it was `422 missing` at `target.max_cost_usd`), and each run it starts has no cap of the trigger's, as a run a caller starts with none does: a hosted install may apply its own default, which the run read names in `cost.cap_usd`. A firing that finds neither cap no longer fails. A package's triggers need no budget or cap of their own either: `validate` refuses only a trigger cap that is named and is not a number above 0, and an export keeps a trigger with no cap instead of blocking it. The console's trigger forms take an empty cost cap, and a trigger's page reads "None" when neither it nor its agent has one. The docs and the `createTrigger` example name no cap. A connected agent's trigger still takes none, and a `message_run` target still needs a run with a cap.
