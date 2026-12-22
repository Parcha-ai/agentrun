---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
A model request admitted against a provider the server absorbs (`AGENTRUN_ABSORBED_PROVIDERS`) stays that provider's when a fallback deployment of another provider answers it. The run's cap, its allowances, its model key and the live booking no longer count it as the other provider's, and its `/usage` line names the admitted provider in `charged_by`. A usage line follows the server's list at the time it is read. On a run with a turn budget, the budget's stored usage still counts these lines.
