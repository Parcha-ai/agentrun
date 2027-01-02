---
packages: @parcha/agentrun-serve
kind: fix
---
Runs lists carry `on_model_key_spent: "wait"` when the run does. After a stop or a missed wake, the console says when the next message needs a new model key.
