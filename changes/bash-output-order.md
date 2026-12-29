---
packages: @parcha/agentrun-serve
kind: fix
---
The agent’s `bash` tool now shows standard output and errors in the order the command writes them, including when the shell falls back to `sh`.
If a command writes so fast that a computer drops some of its output, the agent is told how much was lost.
