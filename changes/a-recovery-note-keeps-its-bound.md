---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-acp
kind: fix
---
An ACP agent's recovery note stays within its bound when the turn cut off holds very many short messages: the first and the newest are told, and the note says how many are left out.
