---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
The agent is told when a background command ends because its computer was lost, even if a later claim finds the loss. The command leaves the terminal’s running list and stops holding the run open.
