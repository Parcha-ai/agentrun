---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel, @parcha/agentrun-client
kind: feature
---
A run with allowances that pauses at its cap now says, in `pending.allowance`, what the refused step could draw: `{provider, allowance_left_usd, pool_left_usd}`, to a millionth. A host can tell from the numbers, without reading `said`, what a raise must add to: the pool, or that provider's allowance (an allowance for it when it has none). A raise of another provider's allowance does not help the step. Runs without allowances, and pauses written before this change, carry no `allowance`.
