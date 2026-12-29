---
packages: @parcha/agentrun-harness-acp
kind: fix
---
Grok Build now runs in an image whose `/bin/sh` its user may execute and not read (mode 0711, as in AgentRun's server image). Before, every run there ended at its start with `ACP_OWN_TOOL_RAN`: Grok supervises its own agent host with a shell, and the watch on what an agent starts could not read which file that shell ran. A recipe's helper whose program is such a file is now matched by what started it and its exact arguments. A helper whose program can be read still has its file and its environment read.
