---
packages: @parcha/agentrun-serve
kind: fix
---
A pane command now waits up to 30 seconds for its sandbox process ID. If the wait expires, the shell exits with code 124 and the runner requests a stop if the ID arrives later. Check the command's effects before retrying.
