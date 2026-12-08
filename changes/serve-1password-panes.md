---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
A pane's commands get 1Password values by name. The owner grants each value to an agent (or every agent) by environment variable name and reference: `PUT /v2/settings/secret-grants`, or Granted to panes in Settings → API Keys. None is granted by default.
- In a pi, Claude Code or agy pane, `agentrun-secret exec --keys NAME[,NAME] -- cmd` runs the command in the sandbox with the values in its own process's environment, never the CLI's. `agentrun-secret ls` lists the names granted.
- Each value is cut from the run's journal and timeline before the command starts, and each grant or refusal shows on the run's timeline by name.
- A name not granted, a value 1Password refuses (a revoked token among them), or a malformed use refuses the command by name, and nothing runs.
