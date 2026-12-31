---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel, @parcha/agentrun-harness-claude
kind: feature
---
A message that opens a turn may say what that turn may cost at most: `max_turn_cost_usd` on `POST /runs/{run_id}/messages`, beside the run's cap. A step goes out only if it fits both. At the figure the run waits (`pending.kind` budget, `limit` turn) until a message, a raise of the cap, or a firing delivered with a figure. Check `features.messages.turn_cost` before sending it.

A message that joins a turn another message opened keeps that turn’s limit. A withdrawn message sets no limit. After a request that failed, Claude reads the messages that were waiting before the next one.
