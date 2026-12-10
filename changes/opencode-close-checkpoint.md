---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel
kind: fix
---
On managed close, OpenCode has up to three seconds to save its remaining session history before the child exits. A lost session owner cancels the checkpoint and stops the child immediately.
