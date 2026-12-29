---
packages: @parcha/agentrun-serve
kind: fix
---
Runs in separate processes can use fal again. The runner lets each process read the workspace for its own run when preparing a tool call.
