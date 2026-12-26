---
packages: @parcha/agentrun-serve
kind: fix
---
A run that paused because its usage could not be read, and that a person's message woke, now reads completed when that message is answered. On every program, the server's follow-up after a raised cap is not sent a second time once such a pause has closed it.
