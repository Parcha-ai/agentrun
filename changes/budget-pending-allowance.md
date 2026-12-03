---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel, @parcha/agentrun-client
kind: feature
---
A run with allowances that pauses at its cap now says, in `pending.allowance`, what the refused step could draw: `{provider, allowance_left_usd, pool_left_usd}`, to a millionth. A host can tell from the numbers, without reading `said`, whether raising the cap continues the run. A step whose provider has no allowance and whose pool has nothing left was not stopped by the cap. Runs without allowances, and pauses written before this change, carry no `allowance`.
