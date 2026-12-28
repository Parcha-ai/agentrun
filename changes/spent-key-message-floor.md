---
packages: @parcha/agentrun-serve
kind: fix
---
While a runner of an earlier build is there, a message that brings a new `model_key` to a run started with `on_model_key_spent: "wait"`, as it waits, stands stopped or has completed, is 503 `unavailable`, retryable: nothing is written and the run stays as it is. Stop and cancel check `last_message_id` against the same message the run read names as `after_message_id`.
