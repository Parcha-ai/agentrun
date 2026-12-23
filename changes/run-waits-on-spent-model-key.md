---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel, @parcha/agentrun-harness-acp, @parcha/agentrun
kind: feature
---
A run can wait instead of failing when the model gateway refuses its own `model_key` because the budget is spent or the key or team is blocked: start it with `on_model_key_spent: "wait"`. Its turn ends, it reads `input_required` with `pending.kind` `model_key_spent`, and the next message, with its new key, continues the same run. The default, `fail`, is unchanged. `capabilities.features.model_key_spent_wait` says a server takes it. A run started with `wait` spends only its caller's keys, so a message that starts a turn needs `model_key`, and such a start is 503 `unavailable` while a runner of an earlier release is there.
