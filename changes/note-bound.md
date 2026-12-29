---
packages: @parcha/agentrun-kernel
kind: fix
---
A host budget note no longer makes the next Messages or Responses request count previously billed input again. This can let a step with a large tool result fit under the spend cap.
