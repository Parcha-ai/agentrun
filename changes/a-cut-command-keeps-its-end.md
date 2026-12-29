---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: fix
---
When a command's output is too long for a model, the model reads its last lines and where the whole output is saved, not only its start.
