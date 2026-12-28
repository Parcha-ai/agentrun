---
packages: @parcha/agentrun
kind: fix
---
In the Codex terminal, resending an unconfirmed message after a rate limit keeps the same key to prevent duplicates. If the server asks you to wait, the terminal shows how long and returns the message to the input box immediately.
