---
packages: @parcha/agentrun-serve
kind: feature
---
Set `AGENTRUN_JEV_ROUTE` to `operator_gateway` to use the operator account for Jev decisions, ranking and guard checks. Workflow nodes can select `jev-1.14.0` on the operator account. Other decisions default to `jev-1.16.0`, which ranking and guards always use. With `run_gateway`, the run pays for decisions and ranking with its own model key. Both routes use `AGENT_MODEL_BASE_URL` and keep the guard credential `AGENTRUN_JEV_OPERATOR_KEY` on the host. Leaving the selector unset preserves automatic routing.

The operator ceiling `AGENTRUN_JEV_OPERATOR_RUN_USD` defaults to USD 0.50 per run, including runs in the runner process. A malformed ceiling prevents startup. A missing operator credential makes operator calls unavailable. A successful decision reported at zero cost still appears once in usage.
