---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-codex
kind: fix
---
Limits a script's memory. A code-mode script can hold about 1 GB of data at once. One that passes it ends by itself, and the model is told so and goes on with the turn. A run has at most four scripts open at once; the next one waits for its turn.
