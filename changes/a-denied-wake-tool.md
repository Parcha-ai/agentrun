---
packages: @parcha/agentrun-serve
kind: fix
---
A run whose `wake` tool is denied, by its start (`tool_settings`) or by its agent's own setting, sets no wake: it isn't given the tool, and a server that keeps runs going (`AGENTRUN_RUN_GOES_ON`) sets no wake of its own for it. A wake set before the deny still opens the run; a person can turn it off or remove it. A deny of any other tool is as before.
