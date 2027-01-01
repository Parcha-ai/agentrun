---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel
kind: feature
---
A message that opens a turn may say what that turn may cost at most: `max_turn_cost_usd` on `POST /runs/{run_id}/messages`, beside the run's cap. A step goes out only if it fits both. At the figure the run waits (`pending.kind` budget, `limit` turn) until a message, a raise with a new figure or a firing delivered with a figure. A raise without one keeps the turn’s figure and spend, even when both limits meet. Check `features.messages.turn_cost` before sending the field.

An answer without a figure ends the previous limit even when the runner keeps the browser open. This includes a conversation event that answers the question. A message that joins a turn another message opened keeps that turn’s limit. A withdrawn message sets no limit.
