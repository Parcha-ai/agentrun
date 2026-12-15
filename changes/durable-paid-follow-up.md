---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, repo
kind: fix
---
Send a keyed message with `expect_mode: "follow_up"` and `follow_up_after` set to the run's `completed_turn` to continue exactly that turn. Retries recover the original message ID even after another completion. Hosted servers advertise seven-day recovery in `features.messages.durable_follow_up`.
