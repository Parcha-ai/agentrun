---
packages: @parcha/agentrun-serve
kind: fix
---
A command that runs at the disk gets no 1Password key. In a run with no computer, bash is no longer handed `OP_SERVICE_ACCOUNT_TOKEN` from the run's `onepassword_token`, and the agent is told that 1Password needs a computer. A computer's commands get it as before, and the run's 1Password references (MCP headers, a pane's granted keys) are read with it as before.
