---
packages: @parcha/agentrun-serve, @parcha/agentrun-web
kind: feature
---
Serve can send Jev decisions, ranking and guards through the model gateway on an operator account. Set `AGENTRUN_JEV_ROUTE=operator_gateway` and supply `AGENTRUN_JEV_OPERATOR_KEY`. Choose `run_gateway` to bill decisions and ranking to each run while keeping guards on the operator account.
