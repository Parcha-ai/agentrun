---
packages: @parcha/agentrun-serve, @parcha/agentrun, @parcha/agentrun-client
kind: docs
---
The docs, the setup skill, the CLI skill and the `/v2` OpenAPI run examples no longer put a spend cap on every run. Coding agents copied those caps onto ordinary runs, and a cap too small for the task pauses the run partway. Each skill now says once: don't set `max_cost_usd` or `--max-cost-usd` unless the person explicitly asks for a spending cap. The `createRun` and `createInlineRun` examples have no `max_cost_usd`; the trigger example keeps its $1, since every run a trigger starts needs a cap (the target's or the agent's default). The CLI skill's cap recipe now applies to a cap the person set. Nothing about how caps work changed.
