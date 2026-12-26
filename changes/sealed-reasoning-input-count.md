---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-codex
kind: fix
---
The local input count of a Codex request counts a carried-back reasoning item at the output tokens billed for the answer that made it, never past its bytes, so a capped run's long conversation is bounded nearer what it bills. An item whose answer the model proxy did not read with its usage counts at its bytes.
