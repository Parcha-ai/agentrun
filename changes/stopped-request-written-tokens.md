---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve, @parcha/agentrun-harness-acp, @parcha/agentrun-harness-claude, @parcha/agentrun-harness-codex
kind: fix
---
A usage line's `stopped_usd` now prices a stopped request from the tokens it used, estimated from the text it wrote, not one token a byte and with no allowance for the stop.
`usd`, spend caps and budgets count the request as before, so `usd` can be higher than `stopped_usd`.
