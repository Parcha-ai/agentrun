---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: feature
---
A keyed message that names `after_message_id` (null included) can be looked up with `resolve_only`: it returns the receipt of the message the server took, or refuses the key so that a delayed send cannot go through. A hosted server says so in `capabilities.features.messages.durable_after_message`.
On a hosted server every message with an `Idempotency-Key` keeps its receipt for seven days, not one, so the same key with another body is refused as `idempotency_mismatch` from day 1 to day 7, and the same request again gets its first receipt. The message of the 400 for a `resolve_only` that does not apply now names `after_message_id` too. A server that is not hosted keeps a receipt for one day, as before.
