---
packages: @parcha/agentrun-serve
kind: fix
---
The agent’s `bash` tool now shows standard output and errors in the order the command writes them, including when the shell falls back to `sh`.
