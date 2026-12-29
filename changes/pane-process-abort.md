---
packages: @parcha/agentrun-serve
kind: fix
---
Interrupting a pane command releases the sandbox for idle cleanup even if the sandbox has yet to answer. If the process ID arrives later, the runner sends a single stop request. Check the command's effects before retrying.
