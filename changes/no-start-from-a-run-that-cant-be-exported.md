---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun
kind: fix
---
A run that can't be exported can't be started from: a start whose `files_from_run` names one is refused with 409 `agent_not_runnable` and `details.reason` `earlier_run_not_exportable`.
