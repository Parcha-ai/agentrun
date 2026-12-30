---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: fix
---
When a command ends and the run's folder cannot be saved after it, the agent reads what the command printed and its exit code beside the words about the save. The call still fails. Long output is shortened as it is for any command, and the words about the save stay whole.
