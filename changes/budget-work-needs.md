---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
A budget pause reports `pending.work_needs_usd` when the refused model request has known standalone bounds. At the request's standalone minimum, this leaves room to send it without a wrap-up note and pass the wrap-up gate on its first tool call, whether the answer is booked before or after the call. A more expensive answer can raise the typical cost further and leave too little room for the call. The least cap and suggested raise stay the same.
