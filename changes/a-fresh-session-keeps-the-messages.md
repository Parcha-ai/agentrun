---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-acp, @parcha/agentrun-harness-codex
kind: fix
---
A session that starts fresh with the conversation so far, and a turn of an ACP agent resumed after its process stopped, are told the messages the session was given whole, up to 40,000 bytes: the first and the newest are kept before the others, and what is cut or left out is said. The note as a whole keeps its bound of 80,000 bytes. What a resumed turn is told of its calls is bounded too: the newest are told, older ones that ended are counted, and a call that never ended is always told.
