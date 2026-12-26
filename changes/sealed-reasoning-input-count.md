---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-codex, @parcha/agentrun-serve
kind: fix
---
The local input count of a Codex or OpenCode request counts a carried-back reasoning item at the output tokens billed for the answer that made it, never past its bytes, so a capped run's long conversation is bounded nearer what it bills. An item whose answer the model proxy did not read with its usage counts at its bytes. The model proxy's input bound log line also says the local count, when one was taken.
