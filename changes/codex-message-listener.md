---
packages: @parcha/agentrun
kind: fix
---
The Codex terminal now removes each message’s abort listener when the send finishes, so listeners no longer accumulate during long sessions.
