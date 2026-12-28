---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-codex, @parcha/agentrun-kernel
kind: fix
---
On Codex, the server's note that a background command ended no longer stops the answer the model is writing. It waits for that answer to end and goes in at the next tool call, or right after the turn. Before, it cut that answer off and the model began again. A person's message still goes in at once.
