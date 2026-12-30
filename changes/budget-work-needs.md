---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
A budget pause reports `pending.work_needs_usd` when the refused model request has known standalone bounds. It gives the room needed to send the request without a wrap-up note and let its first tool call through the wrap-up gate. The least cap and suggested raise stay the same.
